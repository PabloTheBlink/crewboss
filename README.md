# crewboss

![crewboss: orchestrate several AI coding agents, route each task to the cheapest available model, extend it with mods](docs/banner.webp)

[![CI](https://github.com/PabloTheBlink/crewboss/actions/workflows/ci.yml/badge.svg)](https://github.com/PabloTheBlink/crewboss/actions/workflows/ci.yml) [![npm version](https://img.shields.io/npm/v/crewboss)](https://www.npmjs.com/package/crewboss) [![License: MIT](https://img.shields.io/github/license/PabloTheBlink/crewboss)](#license)

crewboss is a self-hosted, zero-dependency orchestrator that turns the AI coding CLIs you already have (`claude`, `codex`, `opencode`, `agy`) into a personal assistant and a team of agents you can talk to from a built-in web panel or a chat channel, with persistent memory, recurring schedules, human approvals, and token/cost tracking.

## Requirements

- **Node.js >= 22.13** (uses built-in `node:sqlite`; zero runtime or dev dependencies).
- **At least one supported AI coding CLI**, installed and signed in on your machine:
  [Claude Code](https://docs.anthropic.com/en/docs/claude-code) (`claude`),
  [Codex](https://github.com/openai/codex) (`codex`),
  [opencode](https://opencode.ai/docs/) (`opencode`), or
  [agy](https://www.npmjs.com/package/agy) (`agy`).
- **Linux (`systemd`) or macOS (`launchd`)** if you want `crewboss install` to manage the background service. On other platforms, run `crewboss serve` under your own process supervisor.

## Quick start

```bash
npm install -g crewboss
mkdir my-assistant && cd my-assistant
crewboss init
crewboss install    # or run `crewboss serve` in the foreground
```

`crewboss init` bootstraps a working workspace in one command:

- detects installed CLIs and builds model `tiers` in `crewboss.json` (plus `server` defaults and `skills_dir: "skills"`);
- creates starter roles (`agents/assistant.md`, `agents/dev.md`), the starter skill (`skills/remember/SKILL.md`), `logs/crewboss/`, and `.gitignore` entries;
- creates the default `Assistant` team and lead member;
- creates your first `owner` user and prints its one-time API token and first-login URL (`http://127.0.0.1:4317/?token=...`).

Real flags for `crewboss init`:

```bash
crewboss init [--dir DIR] [--team NAME] [--goal TEXT] [--user NAME] \
              [--channel SOURCE] [--install] [--interactive|-i] [--force] [--json]
```

Open the printed URL in your browser and start talking to **Assistant** in **Conversation**. Check workspace health any time with `crewboss doctor` and `crewboss status`.

### Remote access behind an authenticating reverse proxy

`serve` binds to `127.0.0.1:4317` by default and validates `Host` and `Origin` headers. To expose the panel remotely through a reverse proxy on the same machine (for example Tailscale Serve, Caddy, or nginx with SSO):

1. Set `server.public_url` (and optionally `server.trusted_identity_header`) in `crewboss.json`:

   ```json
   {
     "server": {
       "host": "127.0.0.1",
       "port": 4317,
       "public_url": "https://crewboss.example.net",
       "trusted_identity_header": "X-Auth-User"
     }
   }
   ```

   `trusted_identity_header` is **only** honoured when the TCP peer is loopback (`127.0.0.0/8`, `::1`, or IPv4-mapped loopback). For Tailscale Serve, use `"Tailscale-User-Login"`.

2. Map the proxy header value to a crewboss user:

   ```bash
   crewboss user identity-add alice proxy:alice@example.net
   ```

3. Restart the service (`crewboss install` or restart `crewboss serve`). Requests from the loopback proxy with `X-Auth-User: alice@example.net` authenticate automatically as `alice`. Without a trusted header, users sign in with their per-user token (`/?token=...` or the login screen).

## Concepts

- **Teams** — departments with a `goal`, an optional headline metric, one lead member, teammates, and one conversation thread with you (`crewboss team add`).
- **Members** — persistent agents with a persona role, their own memory, inbox, and task queue (`crewboss member add`). Leads review progress daily (`brief_at`) and plan or reassign work; non-lead members escalate to their lead.
- **Tasks** — one-off tasks (`--project`, `--member`) and recurring tasks (`--schedule "<OnCalendar>"`, `--every N`, or `--adaptive`) stored in one SQLite table (`crewboss task add`).
- **Shifts** — a work round where a member reads its inbox, picks the highest-priority open or due task, runs the cheapest available model in its tier (with startup fallback), logs output, updates memory, and posts results.
- **Watches** — cheap read-only shell commands run on an interval (`crewboss watch add`); when output changes they wake the team lead with the diff. One watch per team can be marked `--metric` as the team's headline KPI.
- **Memory and durable rules** — scoped notes (`global`, `team:<id>`, `member:<id>`, `persona:<name>`, `project:<id>`, `task:<id>`) injected into prompts up to `memory_max_bytes`. Notes or user messages starting with `RULE:`, `PREFERENCE:`, `APPROVED:`, or `DENIED:` are durable rules and are always injected ahead of ordinary notes.

## Memory

Memory uses the workspace SQLite store by default. A trusted mod can provide an alternate store; see [Memory provider mods](#memory-provider-mods). Both stores support the same async operations, and note IDs are opaque strings (SQLite IDs continue to look numeric).
- **Personas** — Markdown files in `agents/` (or mods) with YAML front matter (`name`, `size`, `mode`, `dir`, `skills`, `allowed_tools`, `disallowed_tools`, `approval`) and an instruction body.
- **Skills** — folders `<skills_dir>/<name>/SKILL.md` (with front matter `name` matching the folder and a `description`) plus optional supporting files. Prompts inject a progressive-disclosure `# Skills` index (name, description, absolute path) without inlining bodies. Inspect them with `crewboss skill list` and `crewboss skill show <name>`.

For the complete specification (store schema, routing, policy knobs, sync/quota plugins, team export/import), see [CLAUDE.md](CLAUDE.md).

## Talking to crewboss

- **Web panel (`/`)**: served directly by `crewboss serve`, generated from `GET /api/schema` and updated live over `GET /api/stream` (SSE). Purpose-built views:
  - **Conversation**: team threads and 24-hour interactive session threads, team header (goal, metric, today's completed member work, inline role proposal Approve/Reject, pause/resume), question Yes/No buttons, live approval banners, Stop buttons, Activity toggle, and composer syntax (`plain text`, `@Member`, `@Team`, `@persona`, `@persona#id`).
  - **Approvals**: pending and historical approval requests with Approve/Deny and optional note.
  - **Runs**: live-tailed `agent.log`, `prompt.txt`, `answer.md`, token usage and USD cost, **Stop** (`run stop`), **Steer** (`run steer`), and reply/resume (`say`).
  - **Usage**: token and USD cost totals grouped by `tool`, `model`, `member`, `team`, or `persona` (using CLI-reported cost or your `prices` table).
  - **Users** (owner): create users, rotate tokens, change roles, and manage external identities.
  - **Config** (owner) and **Mods** (owner): validated JSON editor and two-step plan/apply mod management, plus embedded mod UIs at `/mods/<mod>/`.
- **Chat channel mods**: any chat platform (Telegram, Discord, Slack, Matrix, etc.) plugs in as a mod — a git repository with a `crewboss-mod.json` declaring `channels`. `serve` spawns and supervises activated channels over newline-delimited JSON on stdin/stdout, delivering team messages, run events, and approval requests and routing replies back with sender identity verification.
- **CLI**: every registry operation is available from the terminal (`crewboss --help`, `crewboss team say`, `crewboss run stop`, `crewboss run steer`, `crewboss usage summary`, `crewboss approval answer`, `crewboss doctor`, `crewboss --version`). Local CLI always runs as `owner`.
- **MCP**: `crewboss mcp [--user NAME | --token TOKEN]` exposes the same operations over stdio JSON-RPC 2.0, filtered to the chosen user's role (`owner` by default; also supports `CREWBOSS_MCP_USER` / `CREWBOSS_MCP_TOKEN`).

## Safety

### Users and roles

There is no anonymous HTTP access anywhere (even on loopback), except `GET /health` and the login page assets. Every user has one of three roles (`read` < `operator` < `owner`):

- `read` — read-only queries (`status`, `doctor`, `team list|show|overview`, `runs list`, `run show|log`, `usage summary`, `whoami`, etc.).
- `operator` — everyday operations (`team say`, `task add|done`, `run start|stop|steer`, `approval answer`, `proposal approve|reject`, etc.).
- `owner` — administrative operations (`config set`, all `mod *` commands, all `user *` commands).

API tokens are 32-byte random secrets stored only as SHA-256 hashes and verified in constant time. Every authenticated write records the user's name as author or decider.

### Approvals

Configure tool/command patterns requiring human sign-off in `policy.approval` (global), persona front matter (`approval:`), `member add/update --approval`, or recurring tasks (`approval:`):

```json
{
  "policy": {
    "approval": ["Bash(git push:*)", "Bash(rm:*)"],
    "approval_timeout_minutes": 30
  }
}
```

When an action matches, crewboss creates a pending approval request, notifies the web panel and active channels with **Yes/No** actions, and blocks until an `operator`/`owner` answers (or denies automatically on timeout).

### Tool restrictions and sandbox modes per runner

Personas and recurring tasks can set `mode: read | write`, `allowed_tools`, `disallowed_tools`, and `approval`. Each runner enforces them as natively as its CLI allows, emitting per-pattern warnings in `agent.log` only for patterns it cannot express:

| Runner | `mode: read` vs `write` sandbox | Tool lists (`allowed_tools` / `disallowed_tools`) | Approvals (`approval`) |
|---|---|---|---|
| `claude` | `--permission-mode plan` vs `acceptEdits` | **Native** (`tool`, `bash_prefix`, `mcp_tool`) via `--allowedTools` / `--disallowedTools` | **Native** via `--mcp-config` (`crewboss mcp --permission-prompt`), `--permission-prompt-tool`, and `--settings` `permissions.ask` |
| `opencode` | `--agent plan` vs `--auto` | **Native** (`tool`, `bash_prefix`) via `OPENCODE_CONFIG_CONTENT` `permission` rules | **Instruction** (`crewboss approval request` in prompt) |
| `agy` | `--sandbox` (+ `--mode plan`) vs `--mode accept-edits` / `--dangerously-skip-permissions` | **Native** (`bash_prefix`, `write_sandbox`) via `--settings` `command(...)` rules and read-only sandbox when `Edit`+`Write` are disallowed | **Instruction** (`crewboss approval request` in prompt) |
| `codex` | `-s read-only` vs `-s workspace-write` | **Native partial** (`write_sandbox`, `shell_toggle`, `bash_prefix_deny`) via `-s read-only`, `-c features.shell_tool=false`, and per-run `$CODEX_HOME/rules/crewboss.rules` Starlark `prefix_rule` | **Instruction** (`crewboss approval request` in prompt) |

All four runners support session resume, live output streaming, `run stop`, `run steer`, and token usage tracking (`claude` and `opencode` report USD cost directly; `codex` and `agy` compute cost from your `prices` table).

## Mods

A mod is a Git repository installed under `.crewboss/mods/<name>/` with a `crewboss-mod.json` manifest. A mod can declare any combination of:

- `personas` — directory of `.md` role files (referenced as `<name>` or `<mod>/<name>`).
- `skills` — directory of `<skill>/SKILL.md` folders (referenced as `<skill>` or `<mod>/<skill>`).
- `tasks` — recurring task definitions (activated via `mods.<mod>.tasks`).
- `services` — long-running background commands supervised by `serve` (`mods.<mod>.services`).
- `channels` — two-way chat bridges supervised by `serve` (`mods.<mod>.channels`).
- `memory` — optional memory provider process (`mods.<mod>.memory: true`). Only one provider can be active; SQLite remains the default.
- `ui` — static web folder with `index.html`, mounted at `/mods/<mod>/` inside the panel (`mods.<mod>.ui: true`).

Manage mods from CLI (or the panel's **Mods** page):

```bash
crewboss mod search [query]
crewboss mod add <git-url> [--ref REF] [--yes]
crewboss mod update <name> [--ref REF] [--yes]
crewboss mod remove <name> [--yes]
crewboss mod install
```

### Example mod manifest

```json
{
  "name": "my-chat",
  "description": "Bridge a chat platform to crewboss",
  "personas": "personas",
  "skills": "skills",
  "channels": [
    { "name": "bot", "description": "Chat bot bridge", "command": ["node", "./bot.js"] }
  ],
  "memory": { "command": ["node", "./memory.js"], "description": "Shared workspace memory" },
  "ui": "web"
}
```

Activate only what you want in `crewboss.json`:

```json
{
  "mods": {
    "my-chat": {
      "source": "https://github.com/example/crewboss-my-chat",
      "commit": "<40-char-sha>",
      "channels": ["bot"],
      "memory": true,
      "ui": true
    }
  }
}
```

### Channel protocol in brief

`serve` spawns each active channel with `cwd` = workspace root, `CREWBOSS_CONFIG`, `CREWBOSS_MOD_DIR`, and `CREWBOSS_CHANNEL=<mod>-<channel>`, sending stderr to `<logs_dir>/channels/<mod>-<channel>.log`. Stdin and stdout carry one JSON object per line:

- **core → channel**: `{"type":"send","id":1,"message":{...}}` (reply with `{"type":"sent","id":1,"ref":"<remote-id>"}` or `{"type":"error","id":1,"error":"..."}`), and `{"type":"event","event":{...}}` (run events and `approval_requested`).
- **channel → core**: `{"type":"message","id":1,"from":{"id":"<sender-id>","name":"<display>"},"text":"...","reply_to":null,"target":{"team":"Assistant"}}` or `{"type":"call","id":2,"from":{...},"operation":"<mcp_name>","input":{...}}` (reply `{"type":"result","id":...,"result":...}` or `"error"`).

Every inbound `message` and `call` must include `from: {id, name}`; map senders with `crewboss user identity-add <user> <mod>-<channel>:<sender-id>`. See [Canales de mods in CLAUDE.md](CLAUDE.md#canales-de-mods) for the full protocol.

### Memory provider mods

Declare `memory` in `crewboss-mod.json` as `{ "command": ["node", "./memory.js"], "description": "..." }` and activate it with `mods.<mod>.memory: true`. The command runs without a shell from the workspace root with `CREWBOSS_CONFIG`, `CREWBOSS_MOD_DIR`, and the inherited process environment. Stderr is appended to `<logs_dir>/mods/<mod>-memory.log`. The provider starts on the first memory request and restarts on a later request after it exits. Each request has a 10 second timeout. A read failure omits the prompt memory section and is logged; a write failure is returned to the caller.

Stdin and stdout use one JSON object per line. The provider is a long-running process and must reply once to each request, using the same numeric request `id`:

```json
{"id":1,"op":"add","input":{"scope":"global","text":"RULE: verify changes","author":"owner"}}
{"id":1,"result":{"id":"opaque-note-id","scope":"global","text":"RULE: verify changes","author":"owner","created_at":"2026-01-01T00:00:00.000Z","updated_at":"2026-01-01T00:00:00.000Z"}}
```

Supported operations are `add` (`input` has `scope`, `text`, `author`), `get` (`id`), `list` (`scopes` or null, `limit`), `list_durable` (`scopes` or null), `search` (`query`, `scopes` or null, `limit`), and `remove` (`id`). Replies are `{"id":N,"result":...}`: a note or null for `get`, newest-first note arrays for both list operations and search, and a boolean for remove. Durable notes are those starting with `RULE:`, `PREFERENCE:`, `APPROVED:`, or `DENIED:`. Errors use `{"id":N,"error":"message"}`. Every note has `{id, scope, text, author, created_at, updated_at}`.

## Configuration, upgrading, and development

- **Full specification and configuration reference**: [CLAUDE.md](CLAUDE.md).
- **Upgrading from 0.5.0 to 1.0.0**: [docs/migrating-to-1.0.md](docs/migrating-to-1.0.md) (step-by-step guide covering database backups, config changes, auth, skills, panel, and channel mod migration).
- **Release notes**: [CHANGELOG.md](CHANGELOG.md).

Run the test suite locally:

```bash
git clone https://github.com/PabloTheBlink/crewboss.git
cd crewboss
env -u CREWBOSS_CONFIG -u CREWBOSS_RUN_ID bash -c 'ulimit -v 2000000; timeout 200 node --test'
```

## License

MIT. See [LICENSE](LICENSE).
