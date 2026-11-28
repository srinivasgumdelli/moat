// Unit tests for per-server MCP write access (~/.moat/config.yml + .moat.yml)
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { loadMcpAccess, applyMcpAccess, McpAccessError } from '../lib/mcp-access.mjs';

function setup({ global, project } = {}) {
  const root = mkdtempSync(join(tmpdir(), 'moat-access-'));
  const home = join(root, 'home');
  const workspace = join(root, 'ws');
  mkdirSync(join(home, '.moat'), { recursive: true });
  mkdirSync(workspace);
  if (global !== undefined) writeFileSync(join(home, '.moat', 'config.yml'), global);
  if (project !== undefined) writeFileSync(join(workspace, '.moat.yml'), project);
  return { root, home, workspace };
}

test('loadMcpAccess returns no overrides without config files', () => {
  const { root, home, workspace } = setup();
  try {
    assert.deepEqual(loadMcpAccess(workspace, home), {});
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('loadMcpAccess reads the user-level writable list', () => {
  const { root, home, workspace } = setup({ global: 'mcp:\n  writable:\n    - murmur\n' });
  try {
    assert.deepEqual(loadMcpAccess(workspace, home), { murmur: 'writable' });
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('.moat.yml adds writable servers and overrides the user level with read_only', () => {
  const { root, home, workspace } = setup({
    global: 'mcp:\n  writable:\n    - murmur\n    - notion\n',
    project: 'mcp:\n  writable:\n    - linear\n  read_only:\n    - notion\n',
  });
  try {
    assert.deepEqual(loadMcpAccess(workspace, home), { murmur: 'writable', notion: 'read_only', linear: 'writable' });
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('.moat.yml can make a user-level read_only server writable', () => {
  const { root, home, workspace } = setup({
    global: 'mcp:\n  read_only:\n    - murmur\n',
    project: 'mcp:\n  writable:\n    - murmur\n',
  });
  try {
    assert.deepEqual(loadMcpAccess(workspace, home), { murmur: 'writable' });
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('loadMcpAccess ignores trailing comments on list items', () => {
  const { root, home, workspace } = setup({ global: 'mcp:\n  writable:\n    - murmur      # shared memory\n' });
  try {
    assert.deepEqual(loadMcpAccess(workspace, home), { murmur: 'writable' });
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('loadMcpAccess accepts inline lists', () => {
  const { root, home, workspace } = setup({ global: 'mcp:\n  writable: [murmur, "linear"]\n  read_only: []\n' });
  try {
    assert.deepEqual(loadMcpAccess(workspace, home), { murmur: 'writable', linear: 'writable' });
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('loadMcpAccess rejects a server listed as both writable and read_only in one file', () => {
  const { root, home, workspace } = setup({ project: 'mcp:\n  writable:\n    - murmur\n  read_only:\n    - murmur\n' });
  try {
    assert.throws(() => loadMcpAccess(workspace, home), McpAccessError);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('loadMcpAccess rejects malformed mcp sections', () => {
  for (const body of ['mcp: yes\n', 'mcp:\n  writable: murmur\n', 'mcp:\n  writeable:\n    - murmur\n']) {
    const { root, home, workspace } = setup({ global: body });
    try {
      assert.throws(() => loadMcpAccess(workspace, home), McpAccessError, body);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  }
});

test('applyMcpAccess sets readOnly on proxied servers and reports unknown names', () => {
  const servers = { murmur: { url: 'http://localhost:4444/mcp' }, notion: { url: 'https://n/mcp', oauth: true } };
  const { servers: out, unknown } = applyMcpAccess(servers, { murmur: 'writable', notion: 'read_only', ghost: 'writable' });
  assert.deepEqual(out, {
    murmur: { url: 'http://localhost:4444/mcp', readOnly: false },
    notion: { url: 'https://n/mcp', oauth: true, readOnly: true },
  });
  assert.deepEqual(unknown, ['ghost']);
  assert.equal(servers.murmur.readOnly, undefined);
});
