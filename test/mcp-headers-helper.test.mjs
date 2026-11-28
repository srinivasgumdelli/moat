// Unit tests for headersHelper support in MCP forwarding
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync, rmSync, readFileSync, existsSync, realpathSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { extractHttpMcpServers, containerMcpEntry } from '../lib/mcp-servers.mjs';
import { runHeadersHelper, createHeadersHelperCache } from '../lib/mcp-headers-helper.mjs';

test('extractHttpMcpServers proxies a localhost server that uses headersHelper', () => {
  const result = extractHttpMcpServers({
    murmur: { type: 'http', url: 'http://localhost:4444/mcp', headersHelper: '/bin/helper --agent a' },
  });
  assert.deepEqual(result, {
    murmur: { url: 'http://localhost:4444/mcp', headersHelper: '/bin/helper --agent a' },
  });
});

test('extractHttpMcpServers proxies a localhost server with static headers', () => {
  const result = extractHttpMcpServers({
    local: { type: 'http', url: 'http://127.0.0.1:9000/mcp', headers: { 'X-Key': 'k' } },
  });
  assert.deepEqual(result, { local: { url: 'http://127.0.0.1:9000/mcp', headers: { 'X-Key': 'k' } } });
});

test('extractHttpMcpServers leaves an unauthenticated localhost server to the direct rewrite', () => {
  const result = extractHttpMcpServers({
    open: { type: 'http', url: 'http://localhost:7000/mcp' },
    empty: { type: 'http', url: 'http://localhost:7001/mcp', headers: {} },
  }, { oauthNames: new Set() });
  assert.deepEqual(result, {});
});

test('extractHttpMcpServers proxies a localhost server that has a host OAuth token', () => {
  const result = extractHttpMcpServers({
    murmur: { type: 'http', url: 'http://localhost:4444/mcp' },
    open: { type: 'http', url: 'http://127.0.0.1:7000/mcp' },
  }, { oauthNames: new Set(['murmur']) });
  assert.deepEqual(result, { murmur: { url: 'http://localhost:4444/mcp', oauth: true } });
});

test('extractHttpMcpServers keeps the direct rewrite for localhost when the keychain is unreadable', () => {
  const result = extractHttpMcpServers({
    murmur: { type: 'http', url: 'http://localhost:4444/mcp' },
  }, { oauthNames: null });
  assert.deepEqual(result, {});
});

test('extractHttpMcpServers prefers configured headers over a host OAuth token on localhost', () => {
  const result = extractHttpMcpServers({
    murmur: { type: 'http', url: 'http://localhost:4444/mcp', headersHelper: 'helper' },
  }, { oauthNames: new Set(['murmur']) });
  assert.deepEqual(result, { murmur: { url: 'http://localhost:4444/mcp', headersHelper: 'helper' } });
});

test('extractHttpMcpServers still proxies remote servers as OAuth when the keychain is unreadable', () => {
  const result = extractHttpMcpServers({
    remote: { type: 'http', url: 'https://mcp.example.com/mcp' },
  }, { oauthNames: null });
  assert.deepEqual(result, { remote: { url: 'https://mcp.example.com/mcp', oauth: true } });
});

test('extractHttpMcpServers still treats remote servers without a host token as skipped OAuth', () => {
  const result = extractHttpMcpServers({
    linked: { type: 'http', url: 'https://mcp.example.com/mcp' },
    stale: { type: 'http', url: 'https://stale.example.com/mcp' },
  }, { oauthNames: new Set(['linked']) });
  assert.deepEqual(result, { linked: { url: 'https://mcp.example.com/mcp', oauth: true } });
});

test('extractHttpMcpServers keeps static headers alongside a headersHelper', () => {
  const result = extractHttpMcpServers({
    remote: { type: 'http', url: 'https://api.example.com/mcp', headers: { 'X-Team': 't' }, headersHelper: 'helper' },
  });
  assert.deepEqual(result, {
    remote: { url: 'https://api.example.com/mcp', headers: { 'X-Team': 't' }, headersHelper: 'helper' },
  });
});

test('containerMcpEntry points a proxied server at tool-proxy without host credentials', () => {
  const entry = containerMcpEntry('murmur',
    { type: 'http', url: 'http://localhost:4444/mcp', headersHelper: 'helper', headers: { A: 'b' } },
    { proxied: true, proxyToken: 'tok', proxyPort: 9876 });
  assert.equal(entry.url, 'http://host.docker.internal:9876/mcp/murmur');
  assert.deepEqual(entry.headers, { Authorization: 'Bearer tok' });
  assert.equal(entry.headersHelper, undefined);
});

test('containerMcpEntry strips headers and headersHelper from an unproxied server', () => {
  const entry = containerMcpEntry('murmur',
    { type: 'http', url: 'http://localhost:4444/mcp', headersHelper: 'helper', headers: { A: 'b' } },
    { proxied: false });
  assert.deepEqual(entry, { type: 'http', url: 'http://host.docker.internal:4444/mcp' });
});

function helperScript(body) {
  const dir = mkdtempSync(join(tmpdir(), 'moat-helper-'));
  const path = join(dir, 'helper.sh');
  writeFileSync(path, `#!/bin/sh\n${body}\n`, { mode: 0o755 });
  return { dir, path };
}

test('runHeadersHelper returns headers and passes the server name and URL', async () => {
  const { dir, path } = helperScript(
    'printf \'{"Authorization":"Bearer x","X-Name":"%s","X-Url":"%s"}\' "$CLAUDE_CODE_MCP_SERVER_NAME" "$CLAUDE_CODE_MCP_SERVER_URL"');
  try {
    const headers = await runHeadersHelper(path, { name: 'murmur', url: 'http://localhost:4444/mcp' });
    assert.deepEqual(headers, { Authorization: 'Bearer x', 'X-Name': 'murmur', 'X-Url': 'http://localhost:4444/mcp' });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('runHeadersHelper rejects a failing helper', async () => {
  const { dir, path } = helperScript('echo nope >&2; exit 3');
  try {
    await assert.rejects(runHeadersHelper(path, { name: 's', url: 'http://x/mcp' }), /exited with code 3/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('runHeadersHelper rejects output that is not an object of strings', async () => {
  for (const out of ['[]', '{"A":1}', 'not json', '{"Bad Name":"v"}', '{"A":"line\\nbreak"}']) {
    const { dir, path } = helperScript(`printf '%s' '${out}'`);
    try {
      await assert.rejects(runHeadersHelper(path, { name: 's', url: 'http://x/mcp' }), /headersHelper/);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }
});

test('runHeadersHelper times out a hung helper', async () => {
  const { dir, path } = helperScript('sleep 5');
  try {
    await assert.rejects(runHeadersHelper(path, { name: 's', url: 'http://x/mcp', timeoutMs: 200 }), /timed out/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('createHeadersHelperCache reuses results within the TTL and reruns on force', async () => {
  const counter = mkdtempSync(join(tmpdir(), 'moat-count-'));
  const file = join(counter, 'n');
  const { dir, path } = helperScript(`echo x >> ${file}; printf '{"A":"%s"}' "$(wc -l < ${file} | tr -d ' ')"`);
  try {
    const cache = createHeadersHelperCache({ ttlMs: 60_000 });
    const config = { url: 'http://x/mcp', headersHelper: path };
    assert.deepEqual(await cache.get('s', config), { A: '1' });
    assert.deepEqual(await cache.get('s', config), { A: '1' });
    assert.deepEqual(await cache.get('s', config, { force: true }), { A: '2' });
    assert.ok(existsSync(file));
    assert.equal(readFileSync(file, 'utf-8').trim().split('\n').length, 2);
  } finally {
    rmSync(dir, { recursive: true, force: true });
    rmSync(counter, { recursive: true, force: true });
  }
});

test('runHeadersHelper runs in the given working directory', async () => {
  const { dir, path } = helperScript('printf \'{"X-Cwd":"%s"}\' "$(pwd -P)"');
  try {
    const headers = await runHeadersHelper(path, { name: 's', url: 'http://x/mcp', cwd: dir });
    assert.equal(headers['X-Cwd'], realpathSync(dir));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
