// Per-server write access for proxied MCP servers.
//
// tool-proxy blocks write tools on every proxied MCP server unless moat runs
// with --mcp-rw. These lists change that for individual servers, by name as
// it appears in the host Claude Code config:
//
//   ~/.moat/config.yml   (user level, applies to every project)
//   .moat.yml            (project level, overrides the user level per server)
//
//   mcp:
//     writable:
//       - murmur
//     read_only:
//       - notion
//
// A per-server setting wins over the --mcp-rw default, so a read_only server
// stays read-only even with --mcp-rw.

import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { parseYaml } from './yaml.mjs';

export class McpAccessError extends Error {}

const KEYS = { writable: 'writable', read_only: 'read_only' };

/**
 * Merge the user-level and project-level lists into { name: 'writable' | 'read_only' }.
 * Throws McpAccessError on a malformed section.
 */
export function loadMcpAccess(workspace, homeDir = process.env.HOME) {
  const access = {};
  for (const path of [join(homeDir, '.moat', 'config.yml'), join(workspace, '.moat.yml')]) {
    Object.assign(access, readSection(path));
  }
  return access;
}

function readSection(path) {
  if (!existsSync(path)) return {};
  const config = parseYaml(readFileSync(path, 'utf-8')) || {};
  const section = config.mcp;
  if (section === undefined || section === null || section === '') return {};
  if (typeof section !== 'object' || Array.isArray(section)) {
    throw new McpAccessError(`${path}: mcp must be a mapping with writable and/or read_only lists`);
  }
  const result = {};
  for (const [key, value] of Object.entries(section)) {
    const mode = KEYS[key];
    if (!mode) throw new McpAccessError(`${path}: unknown mcp key ${JSON.stringify(key)} (expected writable or read_only)`);
    for (const name of toList(value, `${path}: mcp.${key}`)) {
      if (result[name] && result[name] !== mode) {
        throw new McpAccessError(`${path}: MCP server ${JSON.stringify(name)} is listed as both writable and read_only`);
      }
      result[name] = mode;
    }
  }
  return result;
}

// The bundled YAML parser keeps inline lists ("[a, b]") as strings.
function toList(value, where) {
  let items = value;
  if (typeof value === 'string' && /^\[.*\]$/.test(value.trim())) {
    items = value.trim().slice(1, -1).split(',').map(s => s.trim().replace(/^(["'])(.*)\1$/, '$2')).filter(Boolean);
  }
  if (!Array.isArray(items) || items.some(n => typeof n !== 'string' || !n.trim())) {
    throw new McpAccessError(`${where} must be a list of MCP server names`);
  }
  // The parser also keeps trailing comments ("- murmur  # memory"); server names have no spaces.
  return items.map(n => n.replace(/\s+#.*$/, '').trim()).filter(Boolean);
}

/**
 * Return a copy of the proxied servers with readOnly set from the access map,
 * plus the names in the map that match no proxied server.
 */
export function applyMcpAccess(servers, access) {
  const out = {};
  for (const [name, config] of Object.entries(servers)) {
    out[name] = name in access ? { ...config, readOnly: access[name] === 'read_only' } : { ...config };
  }
  const unknown = Object.keys(access).filter(name => !(name in servers));
  return { servers: out, unknown };
}
