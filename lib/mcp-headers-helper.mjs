// Run Claude Code `headersHelper` commands on the host for proxied MCP servers.
// The helper's credentials stay on the host: tool-proxy injects the headers
// it returns into upstream requests, and the container never sees them.

import { spawn } from 'node:child_process';

const DEFAULT_TIMEOUT_MS = 10_000;
const DEFAULT_TTL_MS = 60_000;
const MAX_OUTPUT_BYTES = 64 * 1024;
const HEADER_NAME = /^[!#$%&'*+.^_`|~0-9A-Za-z-]+$/;

/**
 * Run a headersHelper command through the shell, as Claude Code does, and
 * return the header object it prints as JSON.
 *
 * @param {string} command - The headersHelper shell command
 * @param {object} context
 * @param {string} context.name - MCP server name (CLAUDE_CODE_MCP_SERVER_NAME)
 * @param {string} context.url - Original MCP server URL (CLAUDE_CODE_MCP_SERVER_URL)
 * @param {number} [context.timeoutMs]
 * @param {string} [context.cwd] - Working directory (the workspace, as in Claude Code)
 * @returns {Promise<Record<string, string>>}
 */
export function runHeadersHelper(command, { name, url, timeoutMs = DEFAULT_TIMEOUT_MS, cwd }) {
  return new Promise((resolve, reject) => {
    const child = spawn('/bin/sh', ['-c', command], {
      cwd,
      env: { ...process.env, CLAUDE_CODE_MCP_SERVER_NAME: name, CLAUDE_CODE_MCP_SERVER_URL: url },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    const chunks = [];
    let size = 0;
    let stderr = '';
    let settled = false;
    const finish = (err, value) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (err) reject(err); else resolve(value);
    };
    const timer = setTimeout(() => {
      child.kill('SIGKILL');
      finish(new Error(`headersHelper for ${name} timed out after ${timeoutMs}ms`));
    }, timeoutMs);

    child.stdout.on('data', (chunk) => {
      size += chunk.length;
      if (size > MAX_OUTPUT_BYTES) {
        child.kill('SIGKILL');
        finish(new Error(`headersHelper for ${name} printed more than ${MAX_OUTPUT_BYTES} bytes`));
        return;
      }
      chunks.push(chunk);
    });
    child.stderr.on('data', (chunk) => {
      if (stderr.length < 500) stderr += chunk.toString();
    });
    child.on('error', (e) => finish(new Error(`headersHelper for ${name} failed to start: ${e.message}`)));
    child.on('close', (code) => {
      if (code !== 0) {
        const detail = stderr.trim().slice(0, 200);
        finish(new Error(`headersHelper for ${name} exited with code ${code}${detail ? `: ${detail}` : ''}`));
        return;
      }
      try {
        finish(null, parseHeaders(Buffer.concat(chunks).toString('utf-8'), name));
      } catch (e) {
        finish(e);
      }
    });
  });
}

function parseHeaders(output, name) {
  let parsed;
  try {
    parsed = JSON.parse(output);
  } catch {
    throw new Error(`headersHelper for ${name} did not print JSON`);
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new Error(`headersHelper for ${name} must print a JSON object`);
  }
  for (const [key, value] of Object.entries(parsed)) {
    if (!HEADER_NAME.test(key) || typeof value !== 'string' || /[\r\n\0]/.test(value)) {
      throw new Error(`headersHelper for ${name} printed an invalid header: ${JSON.stringify(key)}`);
    }
  }
  return parsed;
}

/**
 * Cache helper results per server so every proxied request doesn't spawn a
 * process. Concurrent requests share one in-flight run. A changed command
 * or URL invalidates the entry; `force` reruns the helper (used after 401).
 */
export function createHeadersHelperCache({ ttlMs = DEFAULT_TTL_MS, run = runHeadersHelper, cwd } = {}) {
  const entries = new Map();
  return {
    async get(name, config, { force = false } = {}) {
      const key = `${config.headersHelper}\0${config.url}`;
      const cached = entries.get(name);
      if (!force && cached && cached.key === key && (cached.pending || cached.expiresAt > Date.now())) {
        return cached.pending ?? cached.headers;
      }
      const pending = run(config.headersHelper, { name, url: config.url, cwd });
      const entry = { key, pending };
      entries.set(name, entry);
      try {
        const headers = await pending;
        if (entries.get(name) === entry) {
          entries.set(name, { key, headers, expiresAt: Date.now() + ttlMs });
        }
        return headers;
      } catch (e) {
        if (entries.get(name) === entry) entries.delete(name);
        throw e;
      }
    },
  };
}
