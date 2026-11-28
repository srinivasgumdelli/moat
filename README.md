# Moat

A sandboxed environment for running [Claude Code](https://github.com/anthropics/claude-code) with network isolation, credential isolation, and infrastructure-as-code safety controls.

Claude Code runs inside a Docker container with `--dangerously-skip-permissions`. Moat makes that safe by ensuring the container can only reach whitelisted domains, never touches cloud credentials directly, and cannot mutate infrastructure.

### Why "Moat"?

A [moat](https://en.wikipedia.org/wiki/Moat) is a defensive ditch surrounding a castle — it doesn't make the castle invincible, but it controls what can cross the boundary. Moat does the same for AI coding agents: the container is the castle, and the network/credential isolation is the moat around it. Everything that enters or leaves goes through controlled checkpoints (squid proxy, tool proxy), not over the wall.

## How it works

```
                    Internet
                       |
              External Network (extnet)
                       |
                 +-----------+
                 |   squid   |  Domain whitelist
                 |   :3128   |  (fail-closed)
                 +-----------+
                       |
          Internal Network (sandbox)
              |                  |
    +---------------+   +-----------------+         +-----------+
    |  devcontainer |   | moat-agent-<id> | (0..N)  | tool proxy|  (host)
    |  Claude Code  |   | claude -p "..." |         | cred iso  |
    |               |   | workspace :ro   |         | agent mgmt|
    +---------------+   +-----------------+         +-----------+
              |                  |                         |
              +------ HTTP :9876 -------------------------+
```

**Network isolation**: The container sits on an `internal: true` Docker network with zero direct egress. All traffic goes through a squid forward proxy that whitelists specific domains.

**Credential isolation**: Cloud credentials (AWS, GCP, Azure, GitHub) never enter the container. A host-side tool proxy executes commands on behalf of the container, returning only stdout/stderr/exitCode.

**IaC safety**: Terraform is plan-only. kubectl is read-only. AWS CLI blocks mutating verbs. All enforced server-side on the host.

## Quick start

**Option A — curl installer**:

```bash
curl -fsSL https://raw.githubusercontent.com/srinivasgumdelli/moat/main/install.sh | bash
```

**Option B — clone first**:

```bash
git clone git@github.com:srinivasgumdelli/moat.git
cd moat
./install.sh
```

Both run the same installer. If Homebrew is available, missing prerequisites (Docker, Node, git) are installed automatically. Without Homebrew, the installer checks and tells you what to install.

Then:

```bash
moat                                        # full access (workspace = cwd)
moat ~/Projects/myapp                       # target a specific directory
moat --add-dir ~/Projects/shared-lib        # mount extra directories
moat ~/Projects/myapp --add-dir ~/lib-a --add-dir ~/lib-b
moat init                                   # scan deps, create .moat.yml interactively
moat attach-dir ~/Projects/shared-lib       # live-sync a dir into a running session
moat detach-dir shared-lib                  # stop syncing
```

**Sessions** — every `moat` launch gets its own container, so several agents can
work on the same workspace concurrently, each with its own CPU/memory limits.
The workspace directory is mounted in all of them (use worktrees for file-level
isolation). If sessions are already running, `moat` shows a picker to reattach
or start a new one.

```bash
moat ~/Projects/myapp                     # new session (random ID, e.g. a3f2)
moat ~/Projects/myapp --name session1     # named session — reuses the same container
moat attach --name session1               # reconnect to a running named session
moat ps                                   # list sessions (name, uptime, cpu/mem)
moat down                                 # stop a session for this workspace (picker)
moat down --name session1                 # stop a named session
moat down --all                           # stop all sessions for this workspace
```

Conversation history is stored per workspace, so `moat --resume` / `--continue`
work from any session, including after a session's container is gone.

**Dispatch mode** — hand off a task to a sandboxed agent without staying in an interactive session:

```bash
moat dispatch ~/Projects/myapp "add a README with setup instructions"
moat dispatch ~/Projects/myapp "fix all type errors" --model claude-opus-4-6
moat dispatch ~/Projects/myapp "run tests and fix failures" --headless
```

See [docs/usage.md#dispatch-mode](docs/usage.md#dispatch-mode) for details.

On first run in a workspace without `.moat.yml`, Moat scans dependency files (`package.json`, `requirements.txt`, `go.mod`, `.env.example`) and offers to create a `.moat.yml` with detected services.

If `~/.claude/CLAUDE.md` exists on the host, it is automatically copied into the container so Claude Code has your global instructions.

**Diagnose** setup issues:

```bash
moat doctor
```

**Update** (pulls latest code + rebuilds the Docker image):

```bash
moat update
```

Extra directories are mounted at `/extra/<dirname>` inside the container and automatically registered with Claude Code via `--add-dir`.

See [docs/usage.md](docs/usage.md) for the full usage guide.

## Prerequisites

| Tool | Required | Install |
|------|----------|---------|
| Docker Desktop | Yes | https://docker.com/products/docker-desktop |
| Node.js | Yes | `brew install node` |
| gh CLI | Optional | `brew install gh && gh auth login` |
| terraform | Optional | `brew install terraform` (on host, for proxy) |
| kubectl | Optional | `brew install kubectl` (on host, for proxy) |
| aws CLI | Optional | `brew install awscli` (on host, for proxy) |
| mutagen | Optional | `brew install mutagen-io/mutagen/mutagen` (for `moat attach-dir` live-sync) |

## Security layers

| Layer | What it prevents |
|-------|-----------------|
| Docker internal network | Direct outbound connections |
| Squid domain whitelist | Access to non-whitelisted domains |
| CONNECT restriction | Tunneling to arbitrary ports |
| No external DNS | DNS-based exfiltration |
| Tool proxy allowlists | Destructive terraform/kubectl/aws commands |
| Credential isolation | Cloud creds entering the container |
| MCP credential isolation | MCP auth tokens (static headers, OAuth access tokens) entering the container |
| Bearer token auth | Unauthorized proxy access |
| Proxy binds 127.0.0.1 | Network-level proxy access |
| Non-root user | Privilege escalation |
| Resource limits | CPU/memory exhaustion |
| Container rebuild on change | Stale state from previous workspace |
| Agent container isolation | Background agents run in separate containers with workspace mounted read-only; dispatch agents use isolated git worktrees with write access |
| Podman (rootless, daemonless) | No host socket, containers inherit squid, no host filesystem access |
| Secrets scanning | Detects leaked credentials in tool-proxy request/response flow (11 built-in patterns) |
| Audit logging | Structured event trail for every tool execution, block, and secret detection |

### Security considerations

Moat is designed to be **fail-closed** — if a process ignores proxy settings or tries to connect directly, the Docker internal network blocks it. But it's not a perfect sandbox. Here's what to be aware of:

**What Moat prevents:**
- Exfiltrating data to unauthorized domains
- Using cloud credentials to mutate infrastructure (terraform apply, kubectl delete, aws create-*)
- Accessing cloud credentials directly (they never enter the container)
- Reaching arbitrary internet endpoints
- MCP auth tokens entering the container (static headers stay on host disk, OAuth access tokens stay in the host Keychain)

**What Moat does NOT prevent:**
- Reading and writing files in your mounted workspace (`~/Repos` or whatever you mount)
- Running arbitrary code inside the container (that's the point — Claude needs bash)
- Installing packages from whitelisted registries (npm, pip, etc.)
- Making requests to whitelisted domains (GitHub, npm, Anthropic, etc.)

**Accepted trade-offs:**
- **Workspace is read-write**: Claude needs to edit code. Limit the mount to what's needed, not your entire home directory.
- **ANTHROPIC_API_KEY enters the container**: This is the one credential that must be inside. It's protected by network isolation (can only reach `anthropic.com` through squid).
- **`seccomp=unconfined` when `docker: true`**: Disables kernel syscall filtering so Podman can create user namespaces. Mitigated by capability restrictions and network isolation.
- **Whitelisted domains are trusted**: If a whitelisted domain is compromised, the container can reach it. Keep the whitelist minimal.

**Recommendations:**
- Review `.moat.yml` domains — only whitelist what your project needs
- Run `moat doctor` to verify your setup is correctly configured
- Keep Docker Desktop and your host kernel updated (relevant when `docker: true`)

## Dispatch mode

Run tasks autonomously — no interactive session needed:

```bash
# Mode 2: Claude Code reasons about the task, plans, spawns agents, exits
moat dispatch ~/Projects/myapp "add comprehensive test coverage for the auth module"

# Mode 3: headless — send prompt directly to an agent, no reasoning layer
moat dispatch ~/Projects/myapp "run all tests and output failures" --headless

# Model and runtime flags
moat dispatch ~/Projects/myapp "refactor the API layer" --model claude-opus-4-6
moat dispatch ~/Projects/myapp "task" --model claude-haiku-4-5-20251001 --runtime claude
```

All Moat security applies — squid sandbox, tool-proxy allowlists, secrets scanning. Each dispatch creates an isolated git worktree so agents work on a dedicated branch without touching the live workspace. Worktrees are cleaned up automatically on completion.

See [docs/usage.md#dispatch-mode](docs/usage.md#dispatch-mode) for full details.

## Background agents

Spawn read-only Claude Code agents that run in isolated Docker containers — research code, run tests, analyze patterns — without blocking your main session:

```bash
agent run "run all tests and summarize failures"
agent run --name research "explain the auth flow"
agent list                    # see all agents
agent log <id>                # view output
agent kill <id>               # terminate
agent results                 # get all completed output
agent wait <id>               # block until done
```

Each agent runs in its own `moat-agent` container on the same sandbox network, with the workspace mounted read-only. Agents are managed by the host-side tool proxy and cleaned up automatically on `moat down`. The status line shows running agent count alongside task, context usage, and cost.

## IDE features

The container includes IDE-level tooling for TypeScript, Python, and Go:

**Auto-diagnostics** (PostToolUse hook): After every file edit, fast linters run automatically and inject diagnostics into Claude's context:
- TypeScript/JavaScript: project-local `eslint`
- Python: `ruff`
- Go: `go vet`

**Deep analysis tools** (`ide-tools` MCP server): Claude can explicitly call:
- `run_diagnostics` — full type-check/lint (`tsc --noEmit`, `pyright`, `golangci-lint`)
- `run_tests` — structured test output (`vitest`/`jest`, `pytest`, `go test`)
- `list_tests` — list available tests without running them
- `get_project_info` — detect language, framework, test runner, build system

**Code intelligence** (`ide-lsp` MCP server): Persistent language server connections give Claude:
- `lsp_hover` — type info and docs at a position
- `lsp_definition` — go to definition
- `lsp_references` — find all references
- `lsp_diagnostics` — errors/warnings for a file
- `lsp_symbols` — list symbols in a file
- `lsp_workspace_symbols` — search symbols across workspace

Language servers (`typescript-language-server`, `pyright`, `gopls`) start lazily on first use and persist for the session.

## IaC safety controls

**Terraform** (plan-only): `init`, `plan`, `validate`, `fmt`, `show`, `output`, `graph`, `providers`, `version` are allowed. `apply`, `destroy`, `import`, `taint` are blocked.

**kubectl** (read-only): `get`, `describe`, `logs`, `top`, `diff`, `explain` are allowed. `apply`, `delete`, `create`, `exec`, `patch` are blocked.

**AWS CLI** (read-only): Actions starting with `describe`, `list`, `get` are allowed. Actions starting with `create`, `delete`, `terminate`, `put`, `update`, `run` are blocked.

## MCP servers

Moat forwards host-configured MCP servers into the container, but MCP auth credentials never enter the container. There are five handling paths:

**Static-header MCPs** (HTTP servers configured with explicit `headers:` in `~/.claude.json`): the URL is rewritten to `http://host.docker.internal:<proxy-port>/mcp/<name>` and the container authenticates to tool-proxy with the moat shared-secret bearer token. Tool-proxy reads the real `headers:` from `~/.moat/data/mcp-servers.json` on each request and injects them into the upstream call.

**headersHelper MCPs** (HTTP servers configured with a Claude Code `headersHelper` command): same proxy path. Tool-proxy runs the helper on the host, in the workspace directory, with `CLAUDE_CODE_MCP_SERVER_NAME` and `CLAUDE_CODE_MCP_SERVER_URL` set, and injects the headers it prints. Results are cached for 60 seconds, and a 401 from the upstream reruns the helper once. The helper command itself never enters the container. Localhost servers with `headers:`, `headersHelper`, or a host OAuth token (an entry in the `Claude Code-credentials` Keychain item) are proxied too, because the container can't log in to them itself: `host.docker.internal` is plain HTTP and not loopback, so MCP clients refuse OAuth there. Unauthenticated localhost servers are reached directly through `host.docker.internal`.

**OAuth MCPs** (HTTP servers without `headers:`, e.g. `datadog-mcp`): same proxy path, but tool-proxy reads the access token from the host macOS Keychain at request time (exactly one Keychain item: `Claude Code-credentials`, the same one Claude Code itself uses). Tokens are refreshed on the host via OAuth 2.1 `refresh_token` grant, single-flighted per server, and written back to the Keychain. A 401 from the upstream triggers one force-refresh and retry.

**Claude AI cloud connectors** (Atlassian, Google Drive, Google Calendar, Supermetrics, etc., registered on claude.ai): not in `mcpServers` config at all. Claude Code inside the container authenticates via the forwarded `claudeAiOauth` session. These sit outside moat's MCP forwarding path.

**stdio MCPs**: forwarded into the container only if the `command` is in `KNOWN_CONTAINER_COMMANDS` (`node`, `npx`, `python3`, `uvx`, `bun`, etc.). stdio servers that rely on host-only binaries are skipped.

All proxied MCPs are subject to the read-only gate — `tools/call` requests for write-pattern tool names are blocked by tool-proxy. Controlled by `_readOnly` in `~/.moat/data/mcp-servers.json` (default true). Pass `--mcp-rw` to `moat` to opt out for every server.

To allow writes on individual servers, list them by their name in the host Claude Code config. `~/.moat/config.yml` applies to every project, and `.moat.yml` overrides it per server for one project:

```yaml
mcp:
  writable:
    - murmur      # e.g. shared agent memory
  read_only:
    - notion      # stays read-only even with --mcp-rw
```

Because proxied MCPs always go through `host.docker.internal`, the upstream MCP host (e.g. `mcp.datadoghq.com`, `paxos-be.glean.com`) does not need to be in the squid allowlist. The container only reaches tool-proxy, and tool-proxy reaches the upstream from the host.

## Secrets scanning

The tool proxy scans all proxied commands for leaked credentials — both in arguments and output. 11 built-in patterns cover AWS keys, API key assignments, private keys, GitHub/Anthropic/Slack/OpenAI tokens, GCP service accounts, JWTs, and password assignments.

- **Warn mode** (default): logs a warning and records an audit event
- **Block mode** (`MOAT_SECRETS_BLOCK=1`): blocks the command entirely

Add custom patterns per-project via `.moat.yml`:

```yaml
secrets:
  patterns:
    - name: my-internal-token
      regex: "MYCO_[A-Za-z0-9]{32}"
```

## Audit logging

Every tool-proxy interaction is logged to `audit.jsonl` per workspace. View logs with:

```bash
moat audit                               # list workspaces with logs
moat audit <hash> --type tool            # filter events
moat audit <hash> --tail                 # live-follow mode (tail -f)
moat audit <hash> --json                 # machine-readable output
```

Logs rotate automatically at 5 MB (configurable via `MOAT_AUDIT_MAX_SIZE`). See [docs/usage.md](docs/usage.md#audit-logging) for full details.

## Per-project configuration

Create a `.moat.yml` in your workspace root to configure background services, environment variables, and extra allowed domains per project. You can create one manually or let Moat generate it:

```bash
moat init                    # interactive: scans deps, prompts for each service
```

Moat also auto-detects dependencies on first run if no `.moat.yml` exists. It scans `package.json`, `requirements.txt`, `pyproject.toml`, `go.mod`, and `.env.example` for common service dependencies (postgres, redis, mongo, mysql, rabbitmq).

Example `.moat.yml`:

```yaml
# .moat.yml
services:
  postgres:
    image: postgres:16
    env:
      POSTGRES_PASSWORD: moat
      POSTGRES_DB: dev
  redis:
    image: redis:7

env:
  DATABASE_URL: postgres://postgres:moat@postgres:5432/dev
  REDIS_URL: redis://redis:6379

domains:
  - .crates.io
  - .docker.io
```

All sections are optional. See `moat.example.yml` for a fully documented example.

### Docker access

Add `docker: true` to `.moat.yml` to enable Docker CLI and Compose inside the sandbox:

```yaml
docker: true
```

Then inside the container:

```bash
docker build -t myapp .              # Build images
docker run myapp                     # Run containers
docker run -d -p 8080:80 nginx       # Detached with port mapping
docker compose up                    # Start services from docker-compose.yml
docker compose down                  # Stop services
docker ps / docker images / docker logs
```

No host dependencies beyond Docker Desktop — Podman is installed inside the container image. Docker Hub and common OS package repos (debian, ubuntu, alpine) are auto-added to the squid whitelist. For other registries, add them to `domains:` in `.moat.yml`:

```yaml
docker: true
domains:
  - .ghcr.io        # GitHub Container Registry
  - .quay.io        # Red Hat Quay
```

Docker commands are provided by rootless [Podman](https://podman.io/) (`docker` is aliased to `podman`). Unlike a Docker socket proxy, Podman runs containers as **child processes of the devcontainer** — all traffic inherits the sandbox network and goes through squid. No host Docker socket is exposed.

| Property | How |
|----------|-----|
| Squid whitelist on builds and runs | Podman inherits sandbox network |
| No host socket exposure | Podman is daemonless |
| No host filesystem access | No connection to host daemon |
| No host container visibility | Podman sees only its own containers |
| Resource limits | Bounded by devcontainer limits |

See [docs/usage.md](docs/usage.md#docker-access) for full details, compose examples, and known limitations.

### Background services

Services defined in `.moat.yml` run as Docker containers on the sandbox network alongside the devcontainer. They're accessible by service name (e.g., `psql -h postgres`).

Smart defaults are applied for known images:

| Image | Healthcheck | CPU | Memory |
|-------|------------|-----|--------|
| `postgres:*` | `pg_isready` | 1 | 1G |
| `redis:*` | `redis-cli ping` | 0.5 | 512M |
| `mysql:*` | `mysqladmin ping` | 1 | 1G |
| `mariadb:*` | `mysqladmin ping` | 1 | 1G |
| `mongo:*` | `mongosh ping` | 1 | 1G |
| Other | none | 1 | 1G |

The devcontainer waits for services with healthchecks to be healthy before starting.

### Extra domains

Domains listed under `domains:` are added to the squid proxy whitelist for that project. Use a leading dot to match the domain and all subdomains.

### Claude Code settings overlay

Settings you hand-edit in `~/.claude/settings.json` inside a running container are lost when the container is rebuilt. Put them in `.moat.yml` instead and Moat deep-merges them into the container's settings on every start:

```yaml
claude_settings:
  autoCompactWindow: 400000
  bashOutputMaxChars: 60000
  env:
    MY_FEATURE_FLAG: "1"

# Optional: load settings from a JSON file (relative to the workspace, absolute, or ~/...).
# Handy for sharing one file across projects. Inline claude_settings wins over the file.
claude_settings_file: ~/.config/my-project/claude-settings.json
```

- Merge order: container defaults, then host `~/.claude/settings.json`, then `claude_settings_file`, then `claude_settings`. Objects merge recursively; arrays and scalars replace.
- Moat-managed keys always win and are ignored (with a notice) if set in the overlay: `hooks`, `mcpServers`, `$schema`, and `permissions.defaultMode`.
- `env` values are coerced to strings.
- Invalid JSON, a missing file, or a non-mapping value stops `moat` before the container starts with a message naming the problem.
- Host `~/.claude/settings.local.json` is still copied in and takes precedence over `settings.json` inside Claude Code.
- `moat sync-skills` re-applies the overlay after re-merging host settings.

### Resume note after compaction or /clear

Long-running sessions lose their working context when Claude Code compacts the conversation or you run `/clear`. Point `.moat.yml` at a note and Moat makes Claude Code read it back automatically, with no prompt needed:

```yaml
# Auto-compact at 400K tokens, then the note restores working context.
claude_settings:
  autoCompactWindow: 400000
claude_resume_note: notes/resume.md
```

Keep the note short and current: what you are working on, the branch, open decisions, the next step. Agents can update it themselves as they go.

- Moat adds a `SessionStart` hook with matcher `clear|compact` to the container's `~/.claude/settings.json`. The hook prints the note to stdout, which Claude Code injects as context in the fresh session. It does not run on a normal startup or resume.
- The path is relative to the workspace, absolute, or `~/...`. A missing file stops `moat` before the container starts.
- Notes inside the workspace (or a directory added with `--add-dir`) are read when the hook fires, so edits take effect without a restart. Notes elsewhere are copied into the container at start.
- Output is capped at 8 KB; longer notes are cut with a `[resume note truncated at 8192 bytes]` marker.
- Re-running `moat` does not duplicate the hook, and removing the option removes it. Other `SessionStart` hooks are left alone. This hook is managed by Moat, so `hooks` in `claude_settings` still has no effect. `moat sync-skills` re-applies it.

### Extra CLI tools

List extra tools in `.moat.yml` and Moat installs them into the devcontainer at start, as the `node` user, on `PATH`:

```yaml
extra_tools:
  uv:
    - ruff
    - "my-tool[extras]==1.2.0"
  npm:
    - prettier
  go:
    - github.com/golangci/golangci-lint/v2/cmd/golangci-lint@v2.15.0
```

`uv` entries run `uv tool install <spec>` (binaries land in `~/.local/bin`); `npm` entries run `npm install -g <spec>`; `go` entries run `go install <spec>` (binaries land in `~/go/bin`) and must include a version (`module/path@version`), which keeps the container on the same tool version as CI. Quote specs that contain brackets or version pins.

- Installs run inside the container, so they go through the squid proxy. PyPI (`.pypi.org`, `.pythonhosted.org`), npm (`.npmjs.org`) and the Go module proxy (`proxy.golang.org`, `sum.golang.org`) are already in the base allowlist; no extra domains are needed for normal packages. If a package pulls from somewhere else (a private index, a git host), add that host to `domains:`.
- `uv` is included in the image; older images bootstrap it from PyPI on first use.
- Moat records the installed list in the container. An unchanged list is not reinstalled on later starts of the same container; a rebuilt container or a changed list triggers a fresh install.
- Each entry must be a single package spec (no flags or spaces). Install failures are reported but do not stop the session.
- Tools are installed in the main devcontainer, not in background agent containers.

## Adding domains to the whitelist

For global domain changes, edit `squid.conf` and add:

```
acl allowed_domains dstdomain .example.com
```

For per-project domains, use the `domains:` section in `.moat.yml` instead.

Then re-run `moat` (the container rebuilds automatically).

## Project structure

```
moat/
├── moat.mjs                      # Entry point (executable): argument routing, main flow, cleanup
├── lib/
│   ├── colors.mjs                # Terminal colors (TTY detection), log(), err()
│   ├── exec.mjs                  # child_process wrappers: runCapture, runInherit, etc.
│   ├── yaml.mjs                  # Minimal YAML parser for .moat.yml
│   ├── cli.mjs                   # Argument parsing (workspace, --add-dir, subcommands)
│   ├── compose.mjs               # Compose + squid file generation
│   ├── container.mjs             # Container lifecycle: check, reuse, teardown, start, exec
│   ├── proxy.mjs                 # Tool proxy lifecycle: start, stop, health check
│   ├── doctor.mjs                # doctor subcommand
│   ├── update.mjs                # update subcommand
│   ├── down.mjs                  # down subcommand
│   ├── attach.mjs                # attach-dir/detach-dir subcommands
│   ├── audit.mjs                 # Audit logging: createAuditLogger, readAuditLog, rotation
│   ├── audit-view.mjs            # `moat audit` subcommand: list, view, --tail
│   ├── secrets.mjs               # Secrets scanning: patterns, scanForSecrets, loadCustomPatterns
│   ├── runtimes/                 # Pluggable runtime configs (claude, codex, opencode, amp)
│   │   └── index.mjs             # Runtime registry: getRuntime, listRuntimes, resolveRuntimeName
│   ├── detect.mjs                # Dependency scanner (package.json, go.mod, etc.)
│   ├── init-config.mjs           # Interactive .moat.yml creation from detected deps
│   ├── claude-md.mjs             # Copy global CLAUDE.md into container
│   ├── memory.mjs                # Sync project memories to/from container
│   ├── settings.mjs              # Merge host settings.json into container
│   └── dispatch.mjs              # Headless dispatch: worktree lifecycle + agent orchestration
├── install.sh                    # Unified installer (curl-pipeable, auto-detects context)
├── tool-proxy.mjs                # Host-side proxy server with allowlists + agent management
├── Dockerfile                    # Container image (devcontainer)
├── Dockerfile.agent              # Minimal agent container image
├── agent-entrypoint.sh           # Agent container entrypoint (reads MOAT_AGENT_PROMPT)
├── docker-compose.yml            # squid + devcontainer services
├── docker-compose.services.yml   # Per-project sidecar services (auto-generated)
├── docker-compose.extra-dirs.yml # Extra directory mounts (auto-generated)
├── devcontainer.json             # devcontainer CLI config
├── squid.conf                    # Domain whitelist (base)
├── squid-runtime.conf            # Domain whitelist + project domains (auto-generated)
├── moat.example.yml              # Example .moat.yml config
├── test.sh                       # End-to-end test suite
├── verify.sh                     # Post-start verification
├── agent.sh                      # In-container CLI for spawning/managing background agents
├── statusline.sh                 # Claude Code status line hook (task, agents, ctx, cost)
├── *-proxy-wrapper.sh            # Container-side tool wrappers (git, gh, terraform, etc.)
├── auto-diagnostics.sh           # PostToolUse hook for linting after edits
├── ide-tools.mjs                 # MCP server: diagnostics, tests, project info
├── ide-lsp.mjs                   # MCP server: LSP code intelligence
└── docs/
    ├── usage.md                  # Full usage guide
    ├── setup.md                  # Detailed setup / architecture
    ├── project-plan.md           # Roadmap and architecture decisions
    └── ideas.md                  # Future IDE features
```

