# Migrating a crewboss 0.5.0 Workspace to 1.0.0

This runbook upgrades an existing crewboss **0.5.0** workspace (npm package, `crewboss.json`, SQLite store, personas, skills, systemd/launchd units, web UI/chat mods, and custom channel mods) to **1.0.0**. Follow the sections in order.

---

## 1. Before you start

Do not stop any running services yet. Take backups and record the current service layout first.

1. Back up the SQLite store online with `sqlite3` (safe while WAL is active):

   ```bash
   sqlite3 .crewboss/crewboss.db ".backup .crewboss/crewboss.db.pre-1.0.bak"
   cp crewboss.json crewboss.json.pre-1.0.bak
   ```

2. Record your current units and any systemd drop-ins (adjust `crewboss-` if your `crewboss.json` sets a custom `unit_prefix`):

   ```bash
   # Linux (systemd)
   systemctl --user list-unit-files 'crewboss-*'
   ls -la ~/.config/systemd/user/crewboss-* ~/.config/systemd/user/crewboss-*.d 2>/dev/null || true

   # macOS (launchd)
   ls -la ~/Library/LaunchAgents/crewboss-*.plist 2>/dev/null || true
   ```

   Also check whether any chat bot or UI currently runs under a separate systemd unit, `pm2`, `screen`/`tmux`, or cron job — you will retire it in Sections 6 and 8.

3. **Automatic store migrations (32–38):** The first 1.0.0 command or `serve` startup that opens `.crewboss/crewboss.db` automatically applies schema migrations 32–38 in transactions while preserving existing data:

   | Version | What it adds / removes |
   |---|---|
   | **32** | Creates `message_deliveries` (`message_id`, `channel`, `ref`, `delivered_at`, `attempts`, `last_error`, `last_attempt_at`) and outbound/event indexes on `messages`; drops `messages.ref`, `messages.delivered_at`, `messages_ref`, and `messages_undelivered`. All message rows are kept, **but prior external message refs are discarded** (replies to messages sent before 1.0.0 cannot be routed). |
   | **33** | Adds `runs.ended_seq` and `message_deliveries.updated_seq` with indexes and insert/update triggers for cross-process indexed SSE polling. |
   | **34** | Adds nullable indexed `runs.session_id` to store runner session IDs across all runners (`claude`, `codex`, `opencode`, `agy`). |
   | **35** | Adds nullable `runs.input_tokens`, `runs.output_tokens`, `runs.cached_tokens`, `runs.cost_usd`, and `runs.actual_model`. |
   | **36** | Adds nullable `runs.runner_pgid` to track each detached runner's process group for `run stop` and `run steer`. |
   | **37** | Creates `users` (`name`, `role`, `token_hash`, `created_at`) and `user_identities` (`identity`, `user_name` `ON DELETE CASCADE`, `created_at`). |
   | **38** | Creates `approvals` (with `updated_seq` triggers for live SSE) and adds `members.approval` and `tasks.approval` (default `'[]'`). |

---

## 2. Upgrade the package and restart

1. Install 1.0.0 globally (from npm or a local tarball):

   ```bash
   npm install -g crewboss@1.0.0
   # or: npm install -g ./crewboss-1.0.0.tgz
   crewboss --version   # must print 1.0.0
   ```

2. **Before running `crewboss install`**, complete **Section 3** (`crewboss.json`), **Section 4** (initial `owner` user and drop-in cleanup), **Section 5** (skills and personas), and **Section 6** (remove `crewboss-chat` / update UI mods). `crewboss install` validates `crewboss.json` and restarts `serve` immediately.

3. Reconcile and install the single `serve` service:

   ```bash
   crewboss install
   ```

   Exact behavior of `crewboss install`:
   - **Linux (`systemd`)**: scans `~/.config/systemd/user/` for every file matching `<unit_prefix>*.service` or `<unit_prefix>*.timer`. Every unit except `<unit_prefix>serve.service` (including old `tick`, `tidy`, per-task timers, and per-mod-service units) is stopped and disabled (`systemctl --user disable --now`) and deleted. It then writes `<unit_prefix>serve.service` (`Type=simple`, `Restart=always`, `RestartSec=10`, `KillMode=process`, `WorkingDirectory=<root>`, `Environment=CREWBOSS_CONFIG=<configPath>`, `ExecStart=<node> <bin> --config <configPath> serve`, stdout/stderr appended to `<logs_dir>/serve.log`), runs `daemon-reload`, and runs `enable --now` + `restart`. Detached task/member/team rounds survive restarts because of `KillMode=process`.
   - **macOS (`launchd`)**: scans `~/Library/LaunchAgents/` for `<unit_prefix>*.plist`, boots out and deletes every plist except `<unit_prefix>serve.plist`, writes `<unit_prefix>serve.plist` (`KeepAlive=true`, `RunAtLoad=true`), boots out any previous copy, and bootstraps it.
   - **Drop-ins are NOT deleted automatically**: inspect `~/.config/systemd/user/<unit_prefix>serve.service.d/` and remove stale `CREWBOSS_TOKEN` / `CREWBOSS_NO_TOKEN` overrides (Section 4).

4. Run `crewboss doctor` and interpret each of the **9 read-only checks** (CLI exits `0` only if all 9 pass, else `1`):

   | Check | What it verifies | Typical fix if `[FAIL]` |
   |---|---|---|
   | `config` | Loads `crewboss.json` (`skipMods: true`). If this fails, all other 8 checks report `skipped: config is invalid`. | Fix the exact `ConfigError` in `crewboss.json` (see Section 3). |
   | `runners` | Every CLI tool referenced in `tiers` exists on `PATH`. | Install the missing CLI or adjust `tiers`. |
   | `mods` | Every configured mod exists in `.crewboss/mods/<name>/`, has a valid `crewboss-mod.json`, and matches its pinned `commit` SHA. | Run `crewboss mod install`. |
   | `skills` | Every skill referenced in any workspace or mod persona's `skills:` front matter resolves and passes `SKILL.md` validation. | Migrate persona `skills:` to names and add valid `SKILL.md` front matter (Section 5). |
   | `service` | `<unit_prefix>serve.service` (Linux) or `.plist` (macOS) exists and its `ExecStart`/`ProgramArguments` match the current `crewboss` binary, `--config <path>`, and `serve`. | Run `crewboss install`. |
   | `serve` | `meta.serve_status` snapshot in SQLite exists and is ≤ 180 seconds old. | Start/restart `crewboss serve` (`crewboss install`) and check `<logs_dir>/serve.log`. |
   | `store_integrity` | Read-only `PRAGMA integrity_check` on `.crewboss/crewboss.db` returns `ok`. | Inspect or restore from `.crewboss/crewboss.db.pre-1.0.bak`. |
   | `schema_version` | `meta.schema_version` equals `v38` (read-only; does not migrate). | Restart `crewboss serve` or run any store CLI command (e.g. `crewboss status`). |
   | `logs_dir` | `config.logsDir` exists, is a directory, and is writable. | `mkdir -p <logs_dir>` or run `crewboss serve`. |

---

## 3. Config changes in `crewboss.json`

`loadConfig` rejects every unknown key strictly. Update `crewboss.json` (and any scripts invoking removed CLI flags) using this mapping:

| 0.5.0 | 1.0.0 | Exact error if left unchanged |
|---|---|---|
| `crewboss tick` + systemd/launchd timers | Removed. `serve` runs the scheduler (every 60 s + on writes), daily 07:00 tidy, and mod supervision in one process. | CLI: `crewboss: error: unknown command 'tick'` |
| `serve --host / --port / --public-url / --ui / --no-token` | Removed. Configure `server` block in `crewboss.json` (`--no-token` has no replacement). | CLI: `crewboss: error: Unknown option '--host'` (etc.) |
| Top-level `"channel": { "command": [...] }` | Removed. Channels come from mods: `"mods": { "<mod>": { "channels": ["<name>"] } }`. | `loadConfig`: `unknown config keys: channel` |
| Top-level `"ui": "mod:<name>"` (or path) and `/admin` routes | Removed. Integrated panel is always at `/`. Mod UIs use `"mods": { "<mod>": { "ui": true } }` at `/mods/<mod>/`. | `loadConfig`: `unknown config keys: ui` (or `unknown config keys: channel, ui` if both remain) |
| `crewboss task say <id> <text> --ref <ref>` | Removed. Reply routing is handled internally by `serve`'s channel protocol via `message_deliveries`. | CLI: `crewboss: error: Unknown option '--ref'` |
| *(none)* | `"server": { "host": "127.0.0.1", "port": 4317, "public_url": null, "trusted_identity_header": null }` | `server: unknown keys: ...`; `server.public_url is required for a wildcard host`; `server.trusted_identity_header must be an HTTP header name or null` |
| *(none)* | `"skills_dir": "skills"` (relative to `root`, default `"skills"`). | `skills_dir must be a string` / `skills_dir must not be empty` |
| *(none)* | `"prices": { "tool:model": { "input": 2.0, "output": 8.0, "cached": 0.5 } }` (USD per million tokens; `cached` defaults to `0`). | `prices key "..." must be "tool:model" with tool in agy, claude, codex, opencode` |
| `"policy": { ... }` | New keys: `"approval": []` (list of tool/command patterns), `"approval_timeout_minutes": 30` (integer 1..1440). Existing `max_parallel_agents` (default `3`, 1..100) also remains available; **from 1.1.0 it is a global cap** across all simultaneous runs launched by `serve` (queued delegated agents, recurring tasks, member shifts, and team rounds) — raise it if you previously tuned it for delegated agents only. | `policy approval must be a list of tool/command patterns`; `policy approval_timeout_minutes must be an integer from 1 to 1440` |
| `tasks[]` | New optional key `"approval": [...]` (same pattern syntax as `allowed_tools`). | `task '<name>': approval must be a list of names` |
| `mods.<name>` | New optional keys `"channels": ["<ch>"]` and `"ui": true\|false`. Mod manifests now also support `"skills"` and `"channels"`. | `mod <name>: unknown channel "<ch>"`; `mod <name>: manifest has no ui folder`; `mod <name>: ui must be a boolean` |

### Before (`crewboss.json` in 0.5.0)

```json
{
  "root": ".",
  "personas_dir": "agents",
  "logs_dir": "logs/crewboss",
  "ui": "mod:office",
  "channel": {
    "command": ["node", ".crewboss/mods/discord/channel.js"]
  },
  "tiers": {
    "small":  [{"tool": "claude", "model": "haiku"}],
    "medium": [{"tool": "claude", "model": "sonnet"}],
    "large":  [{"tool": "claude", "model": "opus", "paid": true}]
  },
  "mods": {
    "chat": { "source": "https://github.com/example/crewboss-chat", "commit": "<sha>" },
    "office": { "source": "https://github.com/example/crewboss-office", "commit": "<sha>" },
    "discord": {
      "source": "https://github.com/example/crewboss-discord",
      "commit": "<sha>",
      "services": ["listen"]
    }
  }
}
```

### After (`crewboss.json` in 1.0.0)

```json
{
  "root": ".",
  "personas_dir": "agents",
  "skills_dir": "skills",
  "logs_dir": "logs/crewboss",
  "server": {
    "host": "127.0.0.1",
    "port": 4317,
    "public_url": null,
    "trusted_identity_header": null
  },
  "tiers": {
    "small":  [{"tool": "claude", "model": "haiku"}],
    "medium": [{"tool": "claude", "model": "sonnet"}],
    "large":  [{"tool": "claude", "model": "opus", "paid": true}]
  },
  "prices": {
    "codex:gpt-5": { "input": 1.25, "output": 10.0, "cached": 0.125 }
  },
  "policy": {
    "approval": ["Bash(git push:*)", "Bash(rm:*)"],
    "approval_timeout_minutes": 30
  },
  "mods": {
    "office": {
      "source": "https://github.com/example/crewboss-office",
      "commit": "<sha>",
      "ui": true
    },
    "discord": {
      "source": "https://github.com/example/crewboss-discord",
      "commit": "<new-sha>",
      "channels": ["bot"]
    }
  }
}
```

---

## 4. Authentication

`CREWBOSS_TOKEN`, `CREWBOSS_NO_TOKEN`, `serve --no-token`, the auto-generated shared server token, and anonymous loopback access are all **removed**. Only `GET /health` and the static panel files at `/` (so the browser can render the login form) work without authentication. With 0 users in the store, `serve` logs a bootstrap warning and every API request returns HTTP `401` with `bootstrap_required: true`.

1. **Create the initial `owner` user** (this also applies migrations 32–38 to the SQLite store):

   ```bash
   crewboss user add alice --role owner
   ```

   The 32-byte random API token is printed **once** (only its SHA-256 hash is stored). Save it in the workspace's secret store (password manager or secret file outside git) — **never commit it to git**. If lost, rotate it with `crewboss user token-reset alice`.

2. **Log into the web panel:**
   - Open `http://127.0.0.1:4317/?token=<token>` once — `serve` sets a 30-day `HttpOnly; SameSite=Strict` cookie (`crewboss_token`) and 303-redirects to `/`, OR
   - Open `http://127.0.0.1:4317/` and paste the token into the login form (`POST /api/auth/login`; sign out via `POST /api/auth/logout`).
   - Programmatic HTTP clients send `Authorization: Bearer <token>`.

3. **Optional trusted reverse proxy authentication (loopback only):**
   If an authenticating proxy (such as Tailscale Serve or nginx/Caddy with SSO) runs on the same host and forwards to `127.0.0.1:4317`:
   - Set `server.public_url` (e.g. `"https://crewboss.example.net"`) and `server.trusted_identity_header` (e.g. `"Tailscale-User-Login"` or `"X-Auth-User"`) in `crewboss.json`.
   - `serve` honours `trusted_identity_header` **only** when the TCP peer (`req.socket.remoteAddress`) is loopback (`127.0.0.0/8`, `::1`, or `::ffff:127.0.0.0/104`).
   - Map the proxy login to a crewboss user:

     ```bash
     crewboss user identity-add alice proxy:alice@example.net
     ```

   - If a request arrives with an unmapped header value, `serve` responds `401` with the exact identity to add:
     `unknown proxy identity 'proxy:<value>'; add it with: crewboss user identity-add <user> proxy:<value>`.

4. **Roles and permissions (`read` < `operator` < `owner`):**
   - `read`: all operations with `annotations.readOnlyHint: true`, plus `whoami`.
   - `operator`: all mutating operations not marked `owner` (teams, members, tasks, watches, memory, runs `start`/`stop`/`steer`/`say`, proposals, approvals).
   - `owner`: `config_set`, all `mod_*` operations (`mod_list`, `mod_search`, `mod_add`, `mod_update`, `mod_remove`, `mod_install`), and all `user_*` operations (`user_add`, `user_list`, `user_update`, `user_remove`, `user_token_reset`, `user_identity_add`, `user_identity_remove`).
   - The last `owner` user cannot be removed or demoted. Local CLI always executes as `owner`.

5. **MCP client authentication:**
   - Local `crewboss mcp` defaults to `owner` (filesystem access = `owner`).
   - To scope an MCP client to a specific user's role, pass `--user <name>` or `--token <token>` (never both), or set `CREWBOSS_MCP_USER` / `CREWBOSS_MCP_TOKEN`:

     ```bash
     crewboss --config /path/to/crewboss.json mcp --user viewer
     # or
     CREWBOSS_MCP_TOKEN="<token>" crewboss --config /path/to/crewboss.json mcp
     ```

   - `tools/list` hides tools above that user's role and `tools/call` refuses them.

6. **Remove obsolete auth environment variables:**
   Delete `CREWBOSS_TOKEN` and `CREWBOSS_NO_TOKEN` from:
   - `~/.config/systemd/user/<unit_prefix>serve.service.d/*.conf` (then `systemctl --user daemon-reload`),
   - workspace `.env` files, shell profiles, and CI/cron scripts (update HTTP scripts to use a per-user Bearer token).

---

## 5. Personas and skills

In 1.0.0, **skills are folders** `<skills_dir>/<name>/SKILL.md` (default `skills/<name>/SKILL.md`, or `<mod>/skills/<name>/SKILL.md` for mods declaring `"skills"` in `crewboss-mod.json`). Persona front matter `skills:` takes **skill names**, not file paths, and prompts inject a progressive-disclosure `# Skills` index (name, description, absolute `SKILL.md` path) instead of inlining skill file contents.

### 1. Move each skill into `<skills_dir>/<name>/SKILL.md`

- Each folder name `<name>` must match `/^[a-z][a-z0-9_-]*$/`.
- If you previously had flat files like `agents/skills/code-review.md`, move them to `skills/code-review/SKILL.md`:

  ```bash
  mkdir -p skills
  for f in agents/skills/*.md; do
    [ -f "$f" ] || continue
    name="$(basename "$f" .md)"
    mkdir -p "skills/$name"
    mv "$f" "skills/$name/SKILL.md"
  done
  ```

- If your skills already lived at `skills/<name>/SKILL.md`, leave them in place (or set `"skills_dir"` in `crewboss.json` to their parent folder).

### 2. Ensure every `SKILL.md` has required front matter (`name` and `description`)

Every `SKILL.md` must begin with YAML front matter containing `name` (identical to the folder name) and a non-empty `description`:

```markdown
---
name: code-review
description: Review pull requests for correctness, security, and test coverage before merging.
---
# Code review checklist
...
```

Find any `SKILL.md` missing front matter or required keys:

```bash
for d in skills/*/; do
  name="$(basename "$d")"
  file="$d/SKILL.md"
  if [ ! -f "$file" ] || ! head -n 1 "$file" | grep -qx -- '---'; then
    echo "NEEDS FRONT MATTER: $file (name: $name)"
  fi
done
```

For any flagged file, prepend:

```markdown
---
name: <folder-name>
description: <one- or two-sentence description of when to read this skill>
---

```

### 3. Convert persona `skills:` entries from paths to names

**Before (`agents/dev.md` in 0.5.0):**

```markdown
---
name: dev
size: medium
skills:
  - skills/code-review/SKILL.md
  - agents/skills/testing/SKILL.md
dir: .
---
You are a careful developer...
```

**After (`agents/dev.md` in 1.0.0):**

```markdown
---
name: dev
size: medium
skills:
  - code-review
  - testing
dir: .
---
You are a careful developer...
```

One-liner to rewrite `  - path/to/<name>/SKILL.md` → `  - <name>` across all persona files (Linux GNU `sed`; on macOS use `sed -i '' -E`):

```bash
sed -i -E 's|^([[:space:]]*-[[:space:]]+)(.*/)?([^/]+)/SKILL\.md[[:space:]]*$|\1\3|' agents/*.md
```

(If any personas referenced flat `path/to/<name>.md`, rewrite those similarly: `sed -i -E 's|^([[:space:]]*-[[:space:]]+)(.*/)?([^/]+)\.md[[:space:]]*$|\1\3|' agents/*.md`.) For a skill provided by a mod when names collide, qualify it as `<mod>/<skill>`.

Verify every skill and persona:

```bash
crewboss skill list
crewboss doctor   # check `skills` must be [ok]
```

### 4. New persona keys: `allowed_tools`, `disallowed_tools`, `approval`

Personas (and config tasks) now accept `allowed_tools`, `disallowed_tools`, and `approval` pattern lists (e.g. `Read`, `Edit`, `Write`, `Bash`, `Bash(git push:*)`, `mcp__server__tool`). Members also accept `--approval` via `crewboss member add/update`.

| Runner | `allowed_tools` / `disallowed_tools` enforcement | `approval` enforcement |
|---|---|---|
| `claude` | Native (`--allowedTools`, `--disallowedTools`) for tools, `Bash(...)` prefixes, and `mcp__*`. | **Native**: bridges via `--mcp-config` (`crewboss mcp --permission-prompt`), `--permission-prompt-tool mcp__crewboss__permission_prompt`, and `--settings '{"permissions":{"ask":[...]}}'`. |
| `opencode` | Native via `OPENCODE_CONFIG_CONTENT` JSON `permission` rules (`allow`/`deny` per tool and `bash` globs). | **Instruction**: prompt section telling the agent to call `crewboss approval request` first + note in `agent.log`. |
| `agy` | Native via `--mode accept-edits --settings '{"permissions":{"allow":[...],"deny":[...]}}'` (`command(...)`), or `--sandbox --mode plan` if both `Edit` and `Write` are disallowed. | **Instruction**: prompt section + note in `agent.log`. |
| `codex` | Native partial: `-s read-only` if `Edit`+`Write` disallowed, `-c features.shell_tool=false` if `Bash` disallowed, and Starlark `prefix_rule(...)` in temporary `$CODEX_HOME/rules/crewboss.rules`. | **Instruction**: prompt section + note in `agent.log`. |

Runners emit per-pattern warnings in `agent.log` only for patterns they cannot express natively.

---

## 6. The web panel replaces the chat mod

1. **Remove the old `crewboss-chat` mod** (check its configured name with `crewboss mod list` first):

   ```bash
   crewboss mod remove chat --yes
   ```

   The built-in **Conversation** view at `/` replaces it completely:
   - Ordered thread list (coordinator team first, other teams by latest activity, then interactive session threads from the last 24 h), mobile list↔thread hash navigation (`#/chat/t/<thread>`), `localStorage` unread markers with *Mark all read*, and create team (`+`).
   - Team header backed by `team_overview`: goal, metric (latest vs previous), today's completed work per member, pending questions, inline role proposal *Approve*/*Reject*, *Pause*/*Resume*, working count, and live approval banners.
   - Live SSE updates, per-thread *Activity* toggle, question *Yes*/*No* buttons, *Stop* buttons on active runs, and full composer syntax (`plain text`, `@Member`, `@Team`, `@persona`, `@persona#id`, replies). Author comes from the authenticated user (the old browser `localStorage` User name setting is gone).

2. **Convert any standalone UI mod (e.g. a 3D office):**
   - Remove top-level `"ui": "mod:<name>"` from `crewboss.json`.
   - Ensure the mod's `crewboss-mod.json` declares `"ui": "web"` (pointing to a folder inside the mod containing `index.html`).
   - Enable it under `mods`:

     ```json
     "mods": {
       "office": { "source": "...", "commit": "...", "ui": true }
     }
     ```

   - `serve` mounts it at `/mods/office/` (with `/mods/office` redirecting to `/mods/office/`) and adds it to the panel navigation in a full-height same-origin iframe with an *Open full screen* link.

---

## 7. New features worth turning on

- **Human approvals:** add global patterns to `policy.approval` (e.g. `["Bash(git push:*)", "Bash(rm:*)"]`) and optional `policy.approval_timeout_minutes` (default `30`). Manage live requests from the panel's **Approvals** page, channels, or `crewboss approval list` / `crewboss approval answer <id> --approve|--deny [--note "..."]`.
- **Token & USD cost tracking:** add `prices` in `crewboss.json` for models whose CLI does not report USD cost directly (`codex`, `agy`):

  ```json
  "prices": {
    "codex:gpt-5": { "input": 1.25, "output": 10.0, "cached": 0.125 }
  }
  ```

  Inspect totals with `crewboss usage summary [--since YYYY-MM-DD] [--until YYYY-MM-DD] [--group-by tool|model|member|team|persona]` or the panel's **Usage** page.
- **Live run control:** follow live output with `crewboss run log <id> [--since <bytes>]` (or open the Run view in the panel for zero-polling SSE streaming), interrupt a stuck run with `crewboss run stop <id>`, or redirect an active session mid-flight with `crewboss run steer <id> "<new instruction>"`.
- **Team overview:** `crewboss team overview <team>` prints goal, metric trend, today's completed member work, pending questions/proposals, running rounds, and today's usage in one call.
- **Bootstrap new workspaces:** `crewboss init` sets up a complete personal assistant workspace in one command.

---

## 8. Migrating a channel mod (worked example: Telegram → apply the same to Discord)

The snippets below are adapted from a Telegram channel mod upgraded to crewboss 1.0 (Telegram is an example, not a dependency). Apply the exact same pattern to your Discord (or Slack/Matrix) channel mod.

### 8.1 Manifest and activation

Declare `channels` in `crewboss-mod.json` (and remove any old `services` entry for a listener):

```json
{
  "name": "discord",
  "description": "Talk to crewboss teams and tasks from Discord.",
  "channels": [
    {
      "name": "bot",
      "description": "Two-way Discord bridge for crewboss.",
      "command": ["node", "./src/bot.js"]
    }
  ]
}
```

Activate it in `crewboss.json`:

```json
"mods": {
  "discord": {
    "source": "https://github.com/your-org/crewboss-discord",
    "commit": "<40-char-sha>",
    "channels": ["bot"]
  }
}
```

How `serve` supervises it:
- Spawns `command` with `cwd` = workspace `root` (`./` arguments resolve inside the mod folder).
- Environment includes `CREWBOSS_CONFIG`, `CREWBOSS_MOD_DIR`, and `CREWBOSS_CHANNEL=<mod>-<channel>` (here `discord-bot`).
- `stdin` and `stdout` are piped and carry **newline-delimited JSON only** (never write logs to `stdout`).
- `stderr` is appended to `<logs_dir>/channels/<mod>-<channel>.log`.
- Restarts automatically on exit with exponential backoff (10 s → 300 s; resets after 10 min uptime). On shutdown or config change, `serve` sends `SIGTERM` and escalates to `SIGKILL` after 10 s.
- **Delete** any separate systemd unit, `pm2` job, old one-shot `channel.js` plugin, or HTTP polling loop.

### 8.2 Stdin/stdout line protocol

Each side assigns unique numeric `id`s to its own requests and replies with the same `id`:

| Direction | Frame | Reply |
|---|---|---|
| Core → channel | `{"type":"send","id":1,"message":{"message_id":42,"owner":{"kind":"team","id":"...","name":"Ops"},"team":{"id":"...","name":"Ops"},"task":null,"kind":"question","text":"...","at":"..."}}` | `{"type":"sent","id":1,"ref":"<remote-id>"}` (or `ref: null`) or `{"type":"error","id":1,"error":"..."}` |
| Core → channel | `{"type":"event","event":{...}}` — run events (`blocked`, `question`, `note`, `finished`) and `approval_requested` (`approval_id`, `ref: "approval:<id>"`, `action`, `detail`, `expires_at`, `choices: ["Yes", "No"]`) | None |
| Channel → core | `{"type":"message","id":1,"from":{"id":"<sender-id>","name":"<display>"},"text":"...","reply_to":null,"target":{"team":"Ops"}}` (`reply_to` = saved remote `ref` or `"approval:<id>"`; `target` = `{"team":...}` \| `{"task":...}` \| `{"member":...}` \| `{"run":N}`) | `{"type":"result","id":1,"result":{"message_id":43}}` (or `{"approval_id","status","approval"}`) or `{"type":"result","id":1,"error":"..."}` |
| Channel → core | `{"type":"call","id":2,"from":{"id":"<sender-id>","name":"<display>"},"operation":"<mcp_name>","input":{...}}` | `{"type":"result","id":2,"result":...}` or `{"type":"result","id":2,"error":"..."}` |

Minimal protocol helper (adapted from the reference `src/protocol.js`):

```js
import { StringDecoder } from 'node:string_decoder';

export function createProtocol({ input = process.stdin, output = process.stdout, onSend, onEvent, onClose, timeoutMs = 30_000, log = console.error } = {}) {
  const pending = new Map();
  const decoder = new StringDecoder('utf8');
  let nextId = 1, buffer = '', closed = false;
  const write = (v) => output.write(`${JSON.stringify(v)}\n`);

  const request = (payload) => new Promise((resolve, reject) => {
    const id = nextId++;
    const timer = setTimeout(() => { pending.delete(id); reject(new Error(`Channel ${payload.type} timed out.`)); }, timeoutMs);
    timer.unref?.();
    pending.set(id, { resolve, reject, timer });
    write({ ...payload, id });
  });

  const handleLine = (raw) => {
    let msg;
    try { msg = JSON.parse(raw); } catch { log(`malformed JSON: ${raw.slice(0, 200)}`); return; }
    if (msg.type === 'result') {
      const wait = pending.get(msg.id);
      if (!wait) return;
      pending.delete(msg.id);
      clearTimeout(wait.timer);
      if (msg.error != null) wait.reject(new Error(String(msg.error)));
      else wait.resolve(msg.result);
    } else if (msg.type === 'send') {
      Promise.resolve().then(() => onSend(msg.message))
        .then((ref) => write({ type: 'sent', id: msg.id, ref: ref ?? null }))
        .catch((err) => write({ type: 'error', id: msg.id, error: err.message || 'send failed' }));
    } else if (msg.type === 'event') {
      Promise.resolve().then(() => onEvent?.(msg.event)).catch((err) => log(`event: ${err.message}`));
    }
  };

  input.on('data', (chunk) => {
    buffer += typeof chunk === 'string' ? chunk : decoder.write(chunk);
    let nl;
    while ((nl = buffer.indexOf('\n')) !== -1) {
      const line = buffer.slice(0, nl).trim();
      buffer = buffer.slice(nl + 1);
      if (line) handleLine(line);
    }
  });
  input.on('end', () => { closed = true; onClose?.(); });

  return {
    call: (operation, inputArg, from) => request({ type: 'call', operation, input: inputArg, from }),
    message: ({ text, from, reply_to = null, target = null }) => request({ type: 'message', from, text, reply_to, target }),
  };
}
```

**Deduplicate `send` by `message.message_id`:** if the channel delivers a message to the chat platform and crashes before core receives `sent`, `serve` retries the same `message_id`. Persist `{ [message_id]: { ref } }` in local state and return the saved `ref` immediately if already delivered.

*(Note: on a channel's very first connection, core initializes its message/event/approval cursors to the current latest IDs, so a newly added channel never floods the chat with historical messages.)*

### 8.3 Sender identity (`from` is mandatory)

Every `message` and `call` sent to core **must** include `from: { id: "<platform-user-id>", name: "<display-name>" }`:

```js
// Telegram: { id: String(msg.from.id), name: msg.from.username || msg.from.first_name }
// Discord:  { id: String(msg.author.id), name: msg.author.globalName || msg.author.username }
await proto.message({ text, from, reply_to: null, target: { team: defaultTeam } });
await proto.call('team_list', {}, from);
```

Core looks up `<CREWBOSS_CHANNEL>:<from.id>` in `user_identities`. Register each user:

```bash
crewboss user identity-add alice discord-bot:123456789012345678
```

If an unmapped user sends a message or command, core rejects the request with this exact error:

```text
unknown sender identity 'discord-bot:123456789012345678' (Alice); add it with: crewboss user identity-add <user> discord-bot:123456789012345678
```

**Always display `error.message` back to the user in chat** so the operator immediately sees the exact `crewboss user identity-add` command to run.

### 8.4 Handling approvals

When `onEvent` receives `event.kind === 'approval_requested'`, post a message with **Yes** and **No** buttons (inline keyboard in Telegram; ActionRow `ButtonBuilder` components in Discord with `custom_id` = `a:<approval_id>:yes` / `a:<approval_id>:no`):

```js
async function handleEvent(event) {
  if (event?.kind === 'approval_requested') {
    const text = `⚠️ Approval requested\n${event.action || ''}\n${event.detail || ''}${event.expires_at ? `\nExpires: ${event.expires_at}` : ''}`;
    await sendWithButtons(text, [
      { label: 'Yes', id: `a:${event.approval_id}:yes` },
      { label: 'No', id: `a:${event.approval_id}:no` },
    ]);
    return;
  }
  // Forward run events ('question', 'blocked', 'finished') for runs launched from chat...
}
```

When the user clicks a button, answer with either:
- a `message` frame using `reply_to: "approval:<id>"` and `text: "Yes"` / `"No"` (optional note after a space):

  ```js
  await proto.message({ text: decision === 'yes' ? 'Yes' : 'No', from, reply_to: `approval:${id}` });
  ```

- OR a `call` frame to `approval_answer`:

  ```js
  await proto.call('approval_answer', { id: Number(id), approve: decision === 'yes', note }, from);
  ```

Edit the button message afterwards to show the outcome and remove the buttons.

### 8.5 Reply routing (`ref` mapping)

- When `handleSend(message)` posts to Discord/Telegram, return a canonical string `ref` (for example `<channelId>:<messageId>`) in `{"type":"sent","id":N,"ref":"..."}`.
- If a long message is split into chunks (or posted to multiple chats), persist a mapping from every posted `<channelId>:<chunkMsgId>` to that canonical `ref`.
- When a user replies to a bot message:
  1. Check if the replied message ID belongs to a run event (`refRun`) → send `proto.message({ text, from, reply_to: null, target: { run: Number(runId) } })`.
  2. Otherwise resolve it to the canonical `ref` and send `proto.message({ text, from, reply_to: ref, target: null })`. Core looks up `(channel, ref)` in `message_deliveries` and routes it to the original team or task.

### 8.6 What to delete from a 0.5.0 bot

- All direct HTTP requests (`fetch('http://127.0.0.1:4317/api/...')`), `CREWBOSS_TOKEN`, and `Authorization` headers.
- All CLI shell-outs (`spawn('crewboss', ...)`).
- Any `author` field on protocol `message` frames (core derives author from `from`).
- Any userless startup calls (for example calling `team_list` on startup before any user interacts — require an explicit default team config like `CREWBOSS_TEAM` instead).
- Old `channel` plugin scripts, old `services` manifest entries, and external systemd/pm2 units.

### 8.7 Discord mod migration checklist

- [ ] **Manifest**: replace `services` with `channels: [{ name: "bot", description: "...", command: ["node", "./src/bot.js"] }]` in `crewboss-mod.json`.
- [ ] **Protocol loop**: implement newline-JSON stdin/stdout protocol (`send`→`sent`/`error`, `event`, `message`→`result`, `call`→`result`, unique numeric IDs per side, all logs on `stderr`).
- [ ] **Dedupe `send`**: cache `{ [message_id]: { ref, chunks } }` on disk and return the existing `ref` on retries.
- [ ] **Mandatory `from`**: attach `from: { id: String(user.id), name: displayName }` to every `message` and `call`; remove all `author` fields and userless startup calls; surface core error messages back in Discord.
- [ ] **Identities**: map every allowed Discord user with `crewboss user identity-add <user> <mod>-<channel>:<discord-user-id>`.
- [ ] **Approvals**: handle `event.kind === 'approval_requested'` with Discord Yes/No buttons (`custom_id: a:<id>:yes|no`), reply via `reply_to: "approval:<id>"` or `call approval_answer`, and disable buttons once answered.
- [ ] **Reply `ref` mapping**: return `<channelId>:<messageId>` from `send`, map chunk IDs back to the canonical `ref`, send `reply_to: ref` on Discord replies, and track `refRun` for run-event replies.
- [ ] **Remove old runtime**: delete HTTP/token/CLI-spawn code and disable/remove any standalone systemd/pm2 bot unit.
- [ ] **Offline tests**: add `node:test` tests with `PassThrough` streams simulating stdin/stdout (out-of-order `result` IDs, `send` dedupe, `approval_requested` button interaction, unknown-sender error surfacing, reply `ref` routing).
- [ ] **Activate & verify**: update `mods.<mod>` in `crewboss.json` (`commit` + `channels: ["bot"]`), run `crewboss mod install` (or `mod update`), `crewboss install`, `crewboss doctor`, and test a live round trip.

---

## 9. Verification checklist

Run through every check after completing the migration:

- [ ] **Version**: `crewboss --version` prints `1.0.0`.
- [ ] **Doctor**: `crewboss doctor` exits `0` with all 9 checks `[ok]` (`config`, `runners`, `mods`, `skills`, `service`, `serve`, `store_integrity`, `schema_version`, `logs_dir`).
- [ ] **Status**: `crewboss status` shows live `serve` uptime/last pass, all supervised channels/services `running`, and no stuck delivery errors.
- [ ] **Panel login**: open `/` (via `/?token=<token>`, login screen, or trusted proxy header); confirm the top bar shows your username and `owner` role, and **Conversation** loads existing team history.
- [ ] **Channel round trip**: send a message in your chat channel → verify it arrives in the team thread authored by your mapped user → verify the team's reply posts back to the channel → reply directly to that bot message and verify it routes via `reply_to`.
- [ ] **Approval round trip**: run `crewboss approval request "Bash(echo smoke)" --detail "migration check"` in one terminal → confirm it appears in the panel's **Approvals** view and in your active channel with Yes/No buttons → approve it → confirm the first command exits with status `approved`.
- [ ] **Skills**: `crewboss skill list` lists every skill cleanly with no `error` entries.
- [ ] **Usage**: `crewboss usage summary` runs without error (and shows costs once new 1.0.0 runs complete).
- [ ] **Cleanup**: once verified, remove `crewboss.json.pre-1.0.bak` (keep `.crewboss/crewboss.db.pre-1.0.bak` until you are comfortable with the upgrade).
