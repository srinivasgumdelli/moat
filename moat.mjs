#!/usr/bin/env node
// Moat — sandboxed Claude Code launcher
// Usage: moat [workspace_path] [--add-dir <path>...] [claude args...]
// Subcommands: help | doctor | update [--version X.Y.Z] | down [--all] | stop | attach-dir <dir> | detach-dir <dir|--all> | init | audit [hash] | rewind [--list|--to <sha>] | uninstall | allow-domain <domain...>

import { existsSync, mkdirSync, readFileSync, writeFileSync, copyFileSync, lstatSync, unlinkSync } from 'node:fs';
import { dirname, join, basename } from 'node:path';
import { fileURLToPath } from 'node:url';
import { execSync, spawnSync } from 'node:child_process';

import { parseArgs } from './lib/cli.mjs';
import { log, err, DIM, RESET } from './lib/colors.mjs';
import { generateProjectConfig, generateExtraDirsYaml } from './lib/compose.mjs';
import { findSessionContainer, findMoatContainers, mountsMatch, teardownSession, startContainer, execRuntime, isContainerRunning } from './lib/container.mjs';
import { startProxy, stopProxy } from './lib/proxy.mjs';
import { doctor } from './lib/doctor.mjs';
import { update } from './lib/update.mjs';
import { down } from './lib/down.mjs';
import { attach, detach } from './lib/attach.mjs';
import { copyInstructions } from './lib/instructions.mjs';
import { refreshHooks } from './lib/hooks.mjs';
import { readHostMcpServers, extractMcpDomains, extractHttpMcpServers, copyMcpServers, writeContainerSettings, copySettingsLocal } from './lib/mcp-servers.mjs';
import { loadMcpAccess, applyMcpAccess } from './lib/mcp-access.mjs';
import { workspaceId, workspaceDataDir, sessionId, randomSessionSuffix, sanitizeSessionName } from './lib/workspace-id.mjs';
import { selectFromList } from './lib/select.mjs';
import { createAuditLogger } from './lib/audit.mjs';
import { getRuntime, resolveRuntimeName } from './lib/runtimes/index.mjs';
import { syncMemoryToHost } from './lib/memory.mjs';

const __dirname = dirname(fileURLToPath(import.meta.url));
const REPO_DIR = __dirname;
const DATA_DIR = join(process.env.HOME, '.moat', 'data');

// --- Node.js version check ---
const nodeMajor = parseInt(process.versions.node.split('.')[0], 10);
if (nodeMajor < 20) {
  process.stderr.write(
    `[moat] Node.js v${process.versions.node} is too old. @devcontainers/cli requires Node >= 20.\n` +
    `[moat] Upgrade with: brew upgrade node\n` +
    `[moat] Then reinstall the devcontainer CLI: npm install -g @devcontainers/cli\n`
  );
  process.exit(1);
}

// --- Parse arguments ---
let parsed;
try {
  parsed = parseArgs(process.argv);
} catch (e) {
  err(e.message);
  process.exit(1);
}

let { subcommand, subcommandArgs, workspace, extraDirs, claudeArgs, runtimeArg, mcpRw, sessionName } = parsed;
let dispatchOpts = null; // set when subcommand === 'dispatch'
let attachMode = false;  // set when subcommand === 'attach' or a running session is picked

// --- Handle uninstall early ---
if (subcommand === 'uninstall') {
  spawnSync('bash', [join(REPO_DIR, 'uninstall.sh'), ...subcommandArgs], { stdio: 'inherit' });
  process.exit(0);
}

// --- Ensure data directory ---
mkdirSync(DATA_DIR, { recursive: true });

// --- Auto-generate proxy token if missing ---
const tokenPath = join(DATA_DIR, '.proxy-token');
if (!existsSync(tokenPath)) {
  const oldTokenPath = join(process.env.HOME, '.devcontainers', 'moat', '.proxy-token');
  if (existsSync(oldTokenPath)) {
    try {
      // Check it's not a symlink pointing to our repo (avoid copying from symlinked dir)
      const parentStat = lstatSync(join(process.env.HOME, '.devcontainers', 'moat'));
      if (!parentStat.isSymbolicLink()) {
        copyFileSync(oldTokenPath, tokenPath);
        log(`Migrated proxy token to ${tokenPath}`);
      }
    } catch {}
  }
  if (!existsSync(tokenPath)) {
    const token = execSync('openssl rand -hex 32', { encoding: 'utf-8' }).trim();
    writeFileSync(tokenPath, token + '\n', { mode: 0o600 });
    log(`Generated new proxy token at ${tokenPath}`);
  }
}

function ensureTokenInRepo() {
  if (existsSync(tokenPath)) {
    copyFileSync(tokenPath, join(REPO_DIR, '.proxy-token'));
  }
}

// --- Route subcommands ---

if (subcommand === 'help') {
  const { BOLD, DIM, CYAN, RESET } = await import('./lib/colors.mjs');
  const { listRuntimes } = await import('./lib/runtimes/index.mjs');
  const runtimes = listRuntimes().join(', ');
  console.log(`
${BOLD}moat${RESET} — sandboxed coding agent launcher

${BOLD}USAGE${RESET}
  moat [workspace] [options] [-- claude args...]
  moat <command> [args]

${BOLD}OPTIONS${RESET}
  --runtime <name>    Runtime to use (${runtimes}) ${DIM}[default: claude]${RESET}
  --name <label>      Stable session name (reuse/reconnect the same container)
  --add-dir <path>    Mount additional directory into the container (repeatable)
  --help, -h          Show this help message

${BOLD}SESSIONS${RESET}
  Every launch starts its own container. If sessions are already running for
  the workspace, moat shows a picker to reattach or start a new one.

${BOLD}COMMANDS${RESET}
  ${CYAN}dispatch${RESET} [workspace] ["task"]  Run a task autonomously (interactive if no task given)
    --headless        Skip the Claude reasoning layer; send prompt directly to agent (task required)
    --model <name>    Model override (e.g. claude-haiku-4-5-20251001)
    --runtime <name>  Runtime to use ${DIM}[default: claude]${RESET}
  ${CYAN}init${RESET}                Auto-detect dependencies and generate .moat.yml
  ${CYAN}doctor${RESET}              Check system prerequisites and configuration
  ${CYAN}update${RESET}              Update moat to the latest version
    --version X.Y.Z   Pin to a specific version
  ${CYAN}attach${RESET} --name <label> [workspace]  Reconnect to a running named session
  ${CYAN}ps${RESET}                  List running moat sessions (name, uptime, cpu/mem)
  ${CYAN}down${RESET} [pattern]      Stop sessions for this workspace (picker if several)
    --name <label>    Stop a specific named session
    --all             Stop all sessions for the workspace
  ${CYAN}stop${RESET}                Stop the tool proxy
  ${CYAN}attach-dir${RESET} <dir>    Mount an additional directory to a running container
  ${CYAN}detach-dir${RESET} <dir|--all>  Unmount a previously attached directory
  ${CYAN}sync-skills${RESET}            Re-copy skills and commands from host into running container
  ${CYAN}log${RESET} [lines]         Show tool proxy logs ${DIM}[default: 50 lines]${RESET}
    --follow, -f      Follow log output
  ${CYAN}audit${RESET} [hash]        View audit log for a workspace
    --tail            Follow audit events live
  ${CYAN}rewind${RESET}              Browse and restore workspace snapshots
    --list            List available snapshots
    --to <sha>        Restore to a specific snapshot
  ${CYAN}allow-domain${RESET} <domain...>  Whitelist domains for outbound network access
  ${CYAN}uninstall${RESET}           Remove moat and all its data

${BOLD}EXAMPLES${RESET}
  moat                                      ${DIM}# New session in current directory${RESET}
  moat ~/projects/myapp --name app0         ${DIM}# Named session (reusable)${RESET}
  moat attach --name app0 ~/projects/myapp  ${DIM}# Reconnect to it${RESET}
  moat dispatch ~/app "add a README"        ${DIM}# Dispatch task to Claude Code${RESET}
  moat dispatch ~/app "fix bug" --headless  ${DIM}# Headless agent, no reasoning layer${RESET}
  moat --runtime codex                      ${DIM}# Use Codex runtime${RESET}
  moat --add-dir ~/shared-libs              ${DIM}# Mount extra directory${RESET}
  moat doctor                               ${DIM}# Check prerequisites${RESET}
  moat down --all                           ${DIM}# Stop all sessions for this workspace${RESET}
`);
  process.exit(0);
}

if (subcommand === 'doctor') {
  await doctor(REPO_DIR, DATA_DIR);
  process.exit(0);
}

if (subcommand === 'ps') {
  const { ps } = await import('./lib/ps.mjs');
  await ps();
  process.exit(0);
}

if (subcommand === 'log') {
  const { PROXY_LOG } = await import('./lib/proxy.mjs');
  const followFlag = subcommandArgs.includes('--follow') || subcommandArgs.includes('-f');
  if (!existsSync(PROXY_LOG)) {
    err(`No log file at ${PROXY_LOG}`);
    process.exit(1);
  }
  if (followFlag) {
    spawnSync('tail', ['-f', PROXY_LOG], { stdio: 'inherit' });
  } else {
    const lines = subcommandArgs.find(a => /^\d+$/.test(a)) || '50';
    spawnSync('tail', ['-n', lines, PROXY_LOG], { stdio: 'inherit' });
  }
  process.exit(0);
}

if (subcommand === 'down') {
  const allFlag = subcommandArgs.includes('--all');
  const nameIdx = subcommandArgs.indexOf('--name');
  const nameArg = nameIdx !== -1 ? subcommandArgs[nameIdx + 1] : null;
  // First non-flag arg that isn't the --name value is a pattern (e.g. moat down myapp)
  const pattern = subcommandArgs.find((a, i) => a !== '--all' && !a.startsWith('-') && i !== nameIdx + 1);
  await down(REPO_DIR, { all: allFlag, workspace, pattern, name: nameArg });
  process.exit(0);
}

if (subcommand === 'stop') {
  log('Stopping tool proxy...');
  await stopProxy();
  log('Done. Proxy will restart on next moat launch.');
  process.exit(0);
}

if (subcommand === 'attach-dir') {
  await attach(REPO_DIR, subcommandArgs, workspace);
  process.exit(0);
}

if (subcommand === 'detach-dir') {
  await detach(subcommandArgs);
  process.exit(0);
}

if (subcommand === 'sync-skills') {
  const { copySkills, copyCommands } = await import('./lib/skills.mjs');
  const { copyPlugins } = await import('./lib/plugins.mjs');
  const { copyStatusline } = await import('./lib/statusline.mjs');
  const { copySettings } = await import('./lib/settings.mjs');
  const { createInterface } = await import('node:readline');

  const all = await findMoatContainers();
  const forWorkspace = all.filter(c => c.workspace === workspace);
  let containerName = forWorkspace.length === 1 ? forWorkspace[0].name : null;
  let containerWorkspace = workspace;
  if (!containerName) {
    const running = forWorkspace.length > 0 ? forWorkspace : all;
    if (running.length === 0) {
      err("No running moat container. Start a session first with 'moat'.");
      process.exit(1);
    }
    if (running.length === 1) {
      containerName = running[0].name;
      containerWorkspace = running[0].workspace;
    } else {
      log('Multiple moat sessions running. Which one?');
      for (let i = 0; i < running.length; i++) {
        console.log(`  \x1b[1m${i + 1}\x1b[0m) ${running[i].workspace}${running[i].session ? `  (${running[i].session})` : ''}`);
      }
      const rl = createInterface({ input: process.stdin, output: process.stdout });
      const answer = await new Promise((res) => {
        rl.question(`\n  ? Select session [1-${running.length}] `, (a) => { rl.close(); res(a); });
      });
      const idx = parseInt(answer, 10) - 1;
      if (isNaN(idx) || idx < 0 || idx >= running.length) {
        err('Invalid selection.');
        process.exit(1);
      }
      containerName = running[idx].name;
      containerWorkspace = running[idx].workspace;
    }
  }

  await copySkills(containerName);
  await copyCommands(containerName);
  await copyPlugins(containerName, containerWorkspace);
  await copyStatusline(containerName);
  await copySettings(containerName);
  // Re-apply the project's settings overlay so the host merge doesn't clobber it
  try {
    const { loadSettingsOverlay, applySettingsOverlay } = await import('./lib/settings-overlay.mjs');
    await applySettingsOverlay(containerName, loadSettingsOverlay(containerWorkspace));
    const { loadResumeNote, applyResumeNote } = await import('./lib/resume-note.mjs');
    await applyResumeNote(containerName, loadResumeNote(containerWorkspace));
  } catch (e) {
    err(`Invalid .moat.yml: ${e.message}`);
  }
  process.exit(0);
}

if (subcommand === 'allow-domain') {
  const { allowDomain } = await import('./lib/allow-domain.mjs');
  await allowDomain(subcommandArgs, workspace);
  process.exit(0);
}

if (subcommand === 'update') {
  await update(REPO_DIR, DATA_DIR, subcommandArgs);
  process.exit(0);
}

if (subcommand === 'audit') {
  const { auditView } = await import('./lib/audit-view.mjs');
  await auditView(subcommandArgs);
  process.exit(0);
}

if (subcommand === 'rewind') {
  const { rewind } = await import('./lib/rewind.mjs');
  await rewind(subcommandArgs);
  process.exit(0);
}

if (subcommand === 'init') {
  const { initConfig } = await import('./lib/init-config.mjs');
  await initConfig(workspace);
  process.exit(0);
}

if (subcommand === 'dispatch') {
  // Parse: dispatch [workspace] ["task"] [--headless] [--model <name>] [--runtime <name>]
  const dispatchRawArgs = subcommandArgs;
  let dispatchWorkspace = process.cwd();
  let dispatchTask = null;
  let dispatchHeadless = false;
  let dispatchModel = null;
  let dispatchRuntime = null;
  const { statSync: _statSync } = await import('node:fs');
  const { resolve: _resolve } = await import('node:path');

  for (let i = 0; i < dispatchRawArgs.length; i++) {
    const a = dispatchRawArgs[i];
    if (a === '--headless') {
      dispatchHeadless = true;
    } else if (a === '--model') {
      i++;
      dispatchModel = dispatchRawArgs[i];
    } else if (a === '--runtime') {
      i++;
      dispatchRuntime = dispatchRawArgs[i];
    } else if (!a.startsWith('-')) {
      try {
        if (existsSync(a) && _statSync(a).isDirectory()) {
          dispatchWorkspace = _resolve(a);
        } else if (dispatchTask === null) {
          dispatchTask = a;
        }
      } catch {
        if (dispatchTask === null) dispatchTask = a;
      }
    }
  }

  if (!dispatchTask && dispatchHeadless) {
    err('dispatch --headless requires a task prompt\nUsage: moat dispatch [workspace] "task" --headless [--model <name>]');
    process.exit(1);
  }

  // Override main flow variables so container setup uses dispatch context
  workspace = dispatchWorkspace;
  if (dispatchRuntime) runtimeArg = dispatchRuntime;
  subcommand = null; // fall through to main flow

  if (dispatchHeadless) {
    // Mode 3: headless agent — main flow sets up container, then we spawn directly
    dispatchOpts = { headless: true, task: dispatchTask, model: dispatchModel };
  } else if (dispatchTask) {
    // Mode 2: Claude Code as intelligence layer, runs non-interactively with -p
    claudeArgs = ['-p', dispatchTask, ...(dispatchModel ? ['--model', dispatchModel] : [])];
    dispatchOpts = { headless: false };
  } else {
    // Mode 1: interactive — no task given, launch Claude interactively in the workspace
    dispatchOpts = { headless: false };
  }
}

if (subcommand === 'attach') {
  // moat attach --name <label> [workspace] [claude args...]
  const { statSync: _statSync } = await import('node:fs');
  const { resolve: _resolve } = await import('node:path');
  const passthrough = [];
  for (let i = 0; i < subcommandArgs.length; i++) {
    const a = subcommandArgs[i];
    if (a === '--name') {
      i++;
      sessionName = subcommandArgs[i] || null;
    } else if (!a.startsWith('-') && existsSync(a) && _statSync(a).isDirectory()) {
      workspace = _resolve(a);
    } else {
      passthrough.push(a);
    }
  }
  if (!sessionName) {
    err('Usage: moat attach --name <label> [workspace]');
    process.exit(1);
  }
  claudeArgs = passthrough;
  attachMode = true;
  subcommand = null; // fall through to main flow
}

// --- Main flow ---

// Compute moat version from git (short SHA + dirty flag)
let moatVersion = 'unknown';
try {
  const sha = execSync('git -C ' + JSON.stringify(REPO_DIR) + ' rev-parse --short HEAD', { encoding: 'utf-8' }).trim();
  const dirty = execSync('git -C ' + JSON.stringify(REPO_DIR) + ' status --porcelain', { encoding: 'utf-8' }).trim();
  moatVersion = sha + (dirty ? '-dirty' : '');
} catch {}

// Resolve runtime
const runtimeName = resolveRuntimeName(runtimeArg, workspace);
let runtime;
try {
  runtime = getRuntime(runtimeName);
} catch (e) {
  err(e.message);
  process.exit(1);
}

process.env.MOAT_WORKSPACE = workspace;

// Compute per-session identity: <wsHash8>-<suffix>
// The full session ID names the data dir and compose project, and is passed to
// the tool-proxy as MOAT_WORKSPACE_HASH so path mappings, audit logs, and
// agents are all scoped per session.
const wsHash = workspaceId(workspace);

// Interactive session picker: if sessions are already running for this
// workspace, offer to reattach instead of silently starting another container.
if (!sessionName && !attachMode && !dispatchOpts && process.stdin.isTTY) {
  const runningSessions = (await findMoatContainers())
    .filter(c => c.workspace === workspace && c.session);
  if (runningSessions.length > 0) {
    const labels = runningSessions.map(c => `${c.session}  ${DIM}${c.name}${RESET}`);
    const choice = await selectFromList(labels, {
      title: `Sessions running for ${workspace}:`,
      extraOption: '[ start a new session ]',
    });
    if (choice === null) process.exit(0); // user cancelled
    if (choice >= 0) {
      sessionName = runningSessions[choice].session;
      attachMode = true;
    }
  }
}

let sessionSuffix;
if (sessionName) {
  try {
    sessionSuffix = sanitizeSessionName(sessionName);
  } catch (e) {
    err(e.message);
    process.exit(1);
  }
} else {
  // Random suffix; retry on the unlikely collision with a running session
  do {
    sessionSuffix = randomSessionSuffix();
  } while (await findSessionContainer(`moat-${wsHash}-${sessionSuffix}`));
}
const hash = sessionId(workspace, sessionSuffix);
const wsDir = workspaceDataDir(hash);
mkdirSync(wsDir, { recursive: true });
// Config volume is per-workspace (shared across sessions) so --continue/--resume
// history survives session teardown and is visible from any session.
const configVolume = `moat-config-${wsHash}`;
log(`Session ${DIM}${sessionSuffix}${RESET}`);

// Create audit logger for this session
const audit = createAuditLogger(wsDir);
const sessionStartTime = Date.now();
let headSha = null;
try {
  headSha = execSync('git rev-parse HEAD', { cwd: workspace, encoding: 'utf-8', stdio: ['pipe', 'pipe', 'pipe'] }).trim();
} catch {}
audit.emit('session.start', { workspace, hash, workspace_hash: wsHash, session: sessionSuffix, moat_version: moatVersion, runtime: runtimeName, head_sha: headSha });

// Legacy migration: tear down old single-instance container
if (await isContainerRunning('moat-devcontainer-1')) {
  log('Removing legacy moat container...');
  try {
    execSync('docker rm -f moat-devcontainer-1 moat-squid-1 2>/dev/null', { stdio: 'pipe' });
  } catch {}
}

// Generate docker-compose override for extra directories into wsDir
writeFileSync(join(wsDir, 'docker-compose.extra-dirs.yml'), generateExtraDirsYaml(extraDirs));

if (extraDirs.length > 0) {
  log('Extra directories:');
  for (const dir of extraDirs) {
    console.log(`  ${DIM}${dir} -> /extra/${basename(dir)}${RESET}`);
  }
}

// Auto-detect dependencies if no .moat.yml exists
if (!existsSync(join(workspace, '.moat.yml'))) {
  const { initConfig } = await import('./lib/init-config.mjs');
  await initConfig(workspace, { auto: true });
}

// Read host MCP servers early — domains go into squid before container starts.
// Proxied HTTP MCPs (header-auth and OAuth) don't strictly need these domains
// in squid (the container only talks to host.docker.internal for those), but
// we still emit them for defense in depth and for any direct stdio/SSE cases.
const hostMcpServers = readHostMcpServers(runtime);
const mcpDomains = extractMcpDomains(hostMcpServers);

// Extract external HTTP MCP servers to proxy through tool-proxy.
// Auth never enters the container: static headers come from host config,
// OAuth access tokens are read from the host Keychain per request.
const httpMcpServers = extractHttpMcpServers(hostMcpServers);
// MCPs are read-only by default; pass --mcp-rw to allow write operations.
// mcp.writable / mcp.read_only in ~/.moat/config.yml and .moat.yml set it per server.
let mcpAccess = {};
try {
  mcpAccess = loadMcpAccess(workspace);
} catch (e) {
  err(`Invalid MCP access config: ${e.message}`);
  process.exit(1);
}
const { servers: proxiedMcpServers, unknown: unknownMcpAccess } = applyMcpAccess(httpMcpServers, mcpAccess);
if (unknownMcpAccess.length > 0) {
  log(`MCP access set for server${unknownMcpAccess.length === 1 ? '' : 's'} not proxied in this session ${DIM}(${unknownMcpAccess.join(', ')})${RESET}`);
}
const writableMcp = Object.keys(proxiedMcpServers).filter(name => proxiedMcpServers[name].readOnly === false);
if (writableMcp.length > 0 && !mcpRw) {
  log(`Writable MCP server${writableMcp.length === 1 ? '' : 's'} ${DIM}(${writableMcp.join(', ')})${RESET}`);
}
// Always write mcp-servers.json (even empty) to clear stale configs from previous runs.
writeFileSync(join(DATA_DIR, 'mcp-servers.json'), JSON.stringify({ _readOnly: !mcpRw, ...proxiedMcpServers }, null, 2) + '\n');
if (Object.keys(httpMcpServers).length > 0) {
  log(`Proxying ${Object.keys(httpMcpServers).length} HTTP MCP server${Object.keys(httpMcpServers).length === 1 ? '' : 's'} through tool-proxy ${DIM}(${Object.keys(httpMcpServers).join(', ')})${RESET}`);
}

// Generate per-project config from .moat.yml (writes to wsDir)
const meta = generateProjectConfig(workspace, REPO_DIR, wsDir, mcpDomains);
if (meta.has_services) {
  log(`Project services: ${DIM}${meta.service_names.join(', ')}${RESET}`);
}
if (meta.extra_domains.length > 0) {
  log(`Extra domains: ${DIM}${meta.extra_domains.join(', ')}${RESET}`);
}
if (mcpDomains.length > 0) {
  log(`MCP domains: ${DIM}${mcpDomains.join(', ')}${RESET}`);
}
if (meta.has_docker) {
  log('Docker access enabled via Podman (rootless)');
}

// Validate the Claude settings overlay and extra tools early, before any
// container work, so bad input fails fast with a clear message.
const { loadSettingsOverlay, applySettingsOverlay } = await import('./lib/settings-overlay.mjs');
const { loadExtraTools, installExtraTools } = await import('./lib/extra-tools.mjs');
const { loadResumeNote, applyResumeNote } = await import('./lib/resume-note.mjs');
let settingsOverlay;
let extraTools;
let resumeNote;
try {
  settingsOverlay = loadSettingsOverlay(workspace);
  extraTools = loadExtraTools(workspace);
  resumeNote = loadResumeNote(workspace, extraDirs);
} catch (e) {
  err(`Invalid .moat.yml: ${e.message}`);
  process.exit(1);
}

// Resolve Go version: .moat.yml languages.go > go.mod detection > default
{
  const { detectGoVersion } = await import('./lib/detect.mjs');
  const DEFAULT_GO_VERSION = '1.26.1';
  let goVersion = DEFAULT_GO_VERSION;
  let goSource = 'default';

  const moatCfgPath = join(workspace, '.moat.yml');
  if (existsSync(moatCfgPath)) {
    try {
      const { parseYaml } = await import('./lib/yaml.mjs');
      const cfg = parseYaml(readFileSync(moatCfgPath, 'utf-8'));
      if (cfg.languages?.go) {
        goVersion = String(cfg.languages.go);
        goSource = '.moat.yml';
      }
    } catch {}
  }

  if (goSource === 'default') {
    const detected = detectGoVersion(workspace);
    if (detected) {
      goVersion = detected;
      goSource = 'go.mod';
    }
  }

  process.env.GO_VERSION = goVersion;
  if (goSource !== 'default') {
    log(`Go ${DIM}${goVersion} (from ${goSource})${RESET}`);
  }
}

// Generate per-workspace volume override (config volume scoped per workspace)
const volumesOverride = [
  'volumes:',
  '  moat-config:',
  `    name: ${configVolume}`,
  '    external: true',
].join('\n') + '\n';
writeFileSync(join(wsDir, 'docker-compose.volumes.yml'), volumesOverride);

// Generate per-workspace devcontainer.json
const composeFiles = [
  `${REPO_DIR}/docker-compose.yml`,
  `${wsDir}/docker-compose.volumes.yml`,
  `${wsDir}/docker-compose.services.yml`,
  `${wsDir}/docker-compose.extra-dirs.yml`,
];
if (meta.has_docker) {
  composeFiles.push(`${wsDir}/docker-compose.docker.yml`);
}
const devcontainerConfig = {
  name: `moat-${hash}`,
  dockerComposeFile: composeFiles,
  service: 'devcontainer',
  workspaceFolder: '/workspace',
  customizations: {
    vscode: {
      extensions: [
        ...(runtime.vscodeExtension ? [runtime.vscodeExtension] : []),
        'dbaeumer.vscode-eslint',
        'esbenp.prettier-vscode',
        'eamodio.gitlens',
      ],
      settings: {
        'editor.formatOnSave': true,
        'editor.defaultFormatter': 'esbenp.prettier-vscode',
        'terminal.integrated.defaultProfile.linux': 'zsh',
      },
    },
  },
  containerEnv: {
    MOAT_WORKSPACE_HASH: hash,
    MOAT_VERSION: moatVersion,
  },
  remoteUser: 'node',
  remoteEnv: { ...runtime.envVars },
  postStartCommand: "echo '[moat] Container ready'",
};
writeFileSync(join(wsDir, 'devcontainer.json'), JSON.stringify(devcontainerConfig, null, 2) + '\n');

// Write path mappings for tool proxy (per-workspace, so multiple sessions don't clobber each other)
const pathMappings = { '/workspace': workspace };
for (const dir of extraDirs) {
  pathMappings[`/extra/${basename(dir)}`] = dir;
}
writeFileSync(join(wsDir, 'path-mappings.json'), JSON.stringify(pathMappings) + '\n');

// On exit: clean up per-workspace path mappings so the proxy doesn't serve stale data
process.on('exit', () => {
  try { unlinkSync(join(wsDir, 'path-mappings.json')); } catch {}
});
process.on('SIGTERM', () => process.exit(0));

// Build agent image if missing (cache by runtime+version to avoid redundant builds)
ensureTokenInRepo();
const runtimeVersion = process.env[runtime.versionEnvVar] || runtime.defaultVersion;
const agentImageTag = `moat-agent-${runtimeName}:${runtimeVersion}`;
const agentImageLatest = `moat-agent-${runtimeName}:latest`;
try {
  execSync(`docker image inspect ${agentImageTag}`, { stdio: 'pipe' });
  log(`Agent image cached (${agentImageTag})`);
} catch {
  log(`Building agent image (${runtime.displayName} ${runtimeVersion})...`);
  const buildResult = spawnSync('docker', [
    'build',
    '-t', agentImageTag,
    '-t', agentImageLatest,
    '--build-arg', `RUNTIME=${runtimeName}`,
    '--build-arg', `RUNTIME_VERSION=${runtimeVersion}`,
    // Keep backward compat with existing Dockerfile.agent
    '--build-arg', `CLAUDE_CODE_VERSION=${runtimeVersion}`,
    '-f', join(REPO_DIR, 'Dockerfile.agent'),
    REPO_DIR
  ], { stdio: 'inherit' });
  if (buildResult.status !== 0) {
    err('Failed to build agent image');
    process.exit(1);
  }
}

// Store agent image tag in wsDir for tool-proxy to use
writeFileSync(join(wsDir, 'agent-image-tag.txt'), agentImageTag + '\n');

// Start or reuse tool proxy
const proxyOk = await startProxy(REPO_DIR, DATA_DIR, { workspace });
if (!proxyOk) {
  process.exit(1);
}

// Pre-create shared volumes (external: true requires they exist before compose up)
// Config volume is per-workspace so --continue/--resume scopes to the correct session.
// The Go build cache is shared by all sessions: entries are content-addressed and
// Go's cache is safe for concurrent use, so parallel sandboxes reuse each other's builds.
for (const vol of ['moat-bashhistory', 'moat-gocache', configVolume]) {
  try { execSync(`docker volume inspect ${vol}`, { stdio: 'pipe' }); }
  catch { execSync(`docker volume create ${vol}`, { stdio: 'pipe' }); }
}

// Per-session compose project name — isolates concurrent sessions
const projectName = `moat-${hash}`;

// Start or reuse container (reuse only happens for named sessions / attach;
// unnamed sessions always get a fresh suffix, hence a fresh container)
const existing = await findSessionContainer(projectName);
if (attachMode && !existing) {
  err(`No running session named '${sessionSuffix}' for this workspace.`);
  err(`Start one with: moat ${workspace} --name ${sessionSuffix}`);
  process.exit(1);
}
if (existing) {
  if (await mountsMatch(extraDirs, existing, configVolume)) {
    log('Reusing running container');
  } else {
    log('Container config changed — recreating container...');
    await teardownSession(existing);
    await startContainer(workspace, REPO_DIR, wsDir, projectName);
  }
} else {
  await startContainer(workspace, REPO_DIR, wsDir, projectName);
}

// Find actual container name (devcontainer CLI chooses the name, not us)
const containerName = await findSessionContainer(projectName);
if (!containerName) {
  err('Container not found after startup');
  process.exit(1);
}

// Copy instruction files into container
await copyInstructions(containerName, REPO_DIR, runtime, workspace);

// Refresh hook scripts from repo (volume persistence shadows Dockerfile COPY)
if (runtime.configDir === '.claude') {
  await refreshHooks(containerName, REPO_DIR);
}

// Write quality gate config into container
{
  const moatYmlPath = join(workspace, '.moat.yml');
  let gateConfig = { diagnostics: true, tests: true, build: false, build_command: null };
  if (existsSync(moatYmlPath)) {
    try {
      const { parseYaml } = await import('./lib/yaml.mjs');
      const config = parseYaml(readFileSync(moatYmlPath, 'utf-8'));
      if (config.quality_gates?.pre_push) {
        const pp = config.quality_gates.pre_push;
        if (pp.diagnostics !== undefined) gateConfig.diagnostics = pp.diagnostics;
        if (pp.tests !== undefined) gateConfig.tests = pp.tests;
        if (pp.build !== undefined) gateConfig.build = pp.build;
        if (pp.build_command !== undefined) gateConfig.build_command = pp.build_command;
      }
    } catch {}
  }
  const tmpConfig = join(wsDir, 'quality-gate-config.json');
  writeFileSync(tmpConfig, JSON.stringify(gateConfig, null, 2) + '\n');
  try {
    execSync(`docker cp ${JSON.stringify(tmpConfig)} ${containerName}:/home/node/.claude/quality-gate-config.json`, { stdio: 'pipe' });
  } catch {}
}

// Forward host MCP server configs into container (Claude Code only — other runtimes don't use MCP)
if (runtime.configDir === '.claude') {
  const proxyToken = existsSync(tokenPath) ? readFileSync(tokenPath, 'utf-8').trim() : null;
  const proxiedServerNames = new Set(Object.keys(httpMcpServers));
  await copyMcpServers(containerName, hostMcpServers, { proxyToken, proxiedServers: proxiedServerNames });
  // Copy host settings.local.json (carries user-level hooks and other local overrides)
  await copySettingsLocal(containerName);
  // Apply the .moat.yml settings overlay on top of host settings, before
  // moat re-forces its own managed keys below.
  await applySettingsOverlay(containerName, settingsOverlay);
  // Force permissions.defaultMode in settings.json so it takes effect even if the CLI flag is ignored
  await writeContainerSettings(containerName, { permissions: { defaultMode: 'bypassPermissions' } });
  // Add (or remove) moat's SessionStart hook that restores the resume note
  // after compaction or /clear.
  await applyResumeNote(containerName, resumeNote);
}

// Install extra CLI tools listed in .moat.yml (skipped when already installed)
await installExtraTools(containerName, extraTools);

// Execute runtime or headless dispatch
let exitCode;
if (dispatchOpts?.headless) {
  const { runHeadlessDispatch } = await import('./lib/dispatch.mjs');
  const proxyToken = existsSync(tokenPath) ? readFileSync(tokenPath, 'utf-8').trim() : null;
  const result = await runHeadlessDispatch(hash, workspace, proxyToken, dispatchOpts.task, {
    model: dispatchOpts.model,
  });
  exitCode = result?.exit_code ?? 0;
} else {
  exitCode = await execRuntime(runtime, workspace, REPO_DIR, wsDir, claudeArgs, extraDirs, projectName);
}

// Sync memories created in the container back to host for persistence
if (runtime.configDir === '.claude') {
  await syncMemoryToHost(containerName, workspace);
}

// Session-end auto-commit: save uncommitted work with [moat-checkpoint] prefix
{
  let autoCommitEnabled = true;
  const moatYmlPath = join(workspace, '.moat.yml');
  if (existsSync(moatYmlPath)) {
    try {
      const { parseYaml } = await import('./lib/yaml.mjs');
      const config = parseYaml(readFileSync(moatYmlPath, 'utf-8'));
      if (config.recovery?.auto_commit_on_end === false) autoCommitEnabled = false;
    } catch {}
  }
  if (autoCommitEnabled) {
    try {
      const status = execSync('git status --porcelain', { cwd: workspace, encoding: 'utf-8', stdio: ['pipe', 'pipe', 'pipe'] }).trim();
      if (status) {
        execSync('git add -A', { cwd: workspace, stdio: ['pipe', 'pipe', 'pipe'] });
        execSync('git commit -m "[moat-checkpoint] session end auto-save" --no-verify', { cwd: workspace, stdio: ['pipe', 'pipe', 'pipe'] });
        process.stderr.write('[moat] Auto-saved uncommitted changes at session end\n');
      }
    } catch {}
  }
}

// Record HEAD SHA at session end
let endHeadSha = null;
try {
  endHeadSha = execSync('git rev-parse HEAD', { cwd: workspace, encoding: 'utf-8', stdio: ['pipe', 'pipe', 'pipe'] }).trim();
} catch {}
audit.emit('session.end', { exit_code: exitCode, duration_ms: Date.now() - sessionStartTime, head_sha: endHeadSha });
process.exit(exitCode);
