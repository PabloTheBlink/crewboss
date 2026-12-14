# crewboss

Run a crew of AI agents as a real work team, on the cheapest model that still has quota.

![crewboss: orchestrate several AI coding agents, route each task to the cheapest available model, extend it with mods such as the 3D office](docs/banner.webp)

[![CI](https://github.com/PabloTheBlink/crewboss/actions/workflows/ci.yml/badge.svg)](https://github.com/PabloTheBlink/crewboss/actions/workflows/ci.yml) [![npm version](https://img.shields.io/npm/v/crewboss)](https://www.npmjs.com/package/crewboss) [![License: MIT](https://img.shields.io/github/license/PabloTheBlink/crewboss)](#license)

crewboss models **teams** (a department with a goal), **members** (persistent employees with a role, memory, and inbox), **tasks** (one-off or recurring work), and **shifts** (the work session that handles a member’s due task). Watches are cheap shell sensors that can supply a team metric. Everything lives in one local SQLite file — no account or remote server required — with optional **sync extensions** to mirror or import tasks and reports in an external tracker, a JSON API (`serve`), and an MCP server (`mcp`).

- **Spend less:** a member's role picks a model tier. crewboss tries candidates cheapest first, skips paid models unless you pass `--allow-paid`, skips models your quota plugin marks exhausted, and tries the next candidate if one fails at startup.
- **Proactive by design:** each team's lead reviews progress, checks its metric, and creates or reassigns tasks on its own — it manages the team toward its goal instead of doing all the work itself.
- **Talk while it works:** members and leads send questions with `notify`/`say`; follow live output in `run log` / the web panel, resume the same runner session across `claude`, `codex`, `opencode`, and `agy`, or stop and steer active runs (`run stop`, `run steer`).
- **Track what it costs:** every run records token usage, actual model, and USD cost (from the CLI or your `prices` table); inspect totals with `usage summary`, `status`, and the panel's Usage page.
- **Keep it local:** runs, tasks, reports, and memory live in one SQLite file.
- **Plug in your tools:** different agent CLIs, sync extensions, quota checks, channels, offices (UIs), and mods.

## Requirements

- **Node.js 22.13 or later.**
- **At least one agent CLI**, installed and signed in: [Claude Code](https://docs.anthropic.com/en/docs/claude-code) (`claude`), [Codex](https://github.com/openai/codex) (`codex`), [agy](https://www.npmjs.com/package/agy) (`agy`), or [opencode](https://opencode.ai/docs/) (`opencode`). crewboss runs them for you; it does not replace them.
- **Linux (systemd) or macOS (launchd)**, only if you want crewboss's background scheduler (`crewboss install`). Anywhere else, run `crewboss serve` under your own process supervisor.

## Quick start

```bash
npx crewboss init
crewboss serve
```

`crewboss init` sets up a working personal assistant in one command:

- detects your installed agent CLIs and writes `crewboss.json` (with `tiers`, `server` defaults, and `skills_dir: "skills"`);
- creates starter roles `agents/assistant.md` (with the `remember` skill) and `agents/dev.md`, plus `skills/remember/SKILL.md`;
- creates the `Assistant` team (`--team`, `--goal`) with a single lead member using the `assistant` role;
- creates your first `owner` user (`--user`, defaulting to your OS username) and prints its one-time API token plus a first-login panel URL (`http://127.0.0.1:4317/?token=...`).

Open the printed panel URL in your browser and start talking to **Assistant** in **Conversation** right away. Useful flags: `--interactive` (`-i`) for guided prompts, `--channel <git-url>` to install and activate a channel mod in the same step, `--install` to install the background service, `--json` for a machine-readable summary, and `--force` to overwrite an existing `crewboss.json` without touching stored data.

To install globally:

```bash
npm install -g crewboss
crewboss --help
```

## End-to-end example: a team with a recurring task, synced to a local tracker

This walks through everything in one go: a team with two members, a recurring task, and a `sync` extension that mirrors tasks and reports to plain files. Run it from an empty folder.

### 1. Configure

```json
{
  "tiers": {
    "small":  [{"tool": "claude", "model": "haiku"}],
    "medium": [{"tool": "claude", "model": "sonnet"}],
    "large":  [{"tool": "claude", "model": "opus", "paid": true}]
  },
  "server": {"host": "127.0.0.1", "port": 4317, "public_url": null},
  "sync": [{"type": "file", "dir": "reports"}]
}
```

Candidates marked `"paid": true` are only used with `--allow-paid`. The `file` sync extension mirrors every task to `reports/tasks.json` and writes each report under `reports/<source>/`; swap it for `{"type": "command", "command": [...]}` to talk to a real tracker (Jira, Linear, your own API) without changing anything else.

### 2. Create a role and skills

A role is who a member is and how it works. Create `agents/dev.md`:

```markdown
---
name: dev
size: medium
skills:
  - remember
dir: .
---
You are a careful developer. Make small, focused changes, run the existing tests,
and list the tests you ran in your final answer. Do not commit.
```

`size` picks the model tier, `dir` is the folder the member works in, and `skills` lists skill names resolved from `skills_dir` (default `skills/`) or installed mods (`<mod>/<skill>`). Each skill is a folder containing `SKILL.md` (with `name` matching the folder and a short `description`) plus any supporting files; prompts list each skill's name, description, and `SKILL.md` path for progressive disclosure without inlining its body. Inspect available skills with `crewboss skill list` and `crewboss skill show <name>`.

### 3. Create the team and its members

```bash
crewboss team add Platform --goal "Keep the app healthy and shipping" --lead Alice --lead-role dev
crewboss member add Bob --team Platform --role dev
```

`Platform` now has a lead, Alice, who talks to you in the team's own conversation thread, and a teammate, Bob.

### 4. Give the team a recurring task

```bash
crewboss task add "Dependency audit" --member Alice --schedule "Mon *-*-* 09:00:00" \
  --goal "Check for outdated or vulnerable dependencies and open a task for anything that needs action" \
  --project PROJ
```

This runs every Monday at 09:00; findings become tasks in `PROJ` (mirrored by the `file` sync extension) and a report under `reports/`. Add `--adaptive` instead of `--schedule` to let the task choose its own cadence, or `--every 30` for a fixed interval in minutes.

### 5. Run it

```bash
crewboss team run Platform --dry-run   # see the prompt and chosen model without launching anything
crewboss team run Platform             # Alice's round: reviews the team, checks in on Bob, reports back
crewboss task run <id>                 # run the dependency audit now instead of waiting for Monday
crewboss events --follow               # watch for questions while agents work
```

Message the team directly at any time — `crewboss team say Platform "What shipped this week?"` wakes Alice's team round immediately — and hand Bob a task with `crewboss task add "<title>" --project PROJ --member Bob`.

### 6. Create your owner user and run it continuously

```bash
crewboss user add alice --role owner   # save the printed one-time API token
crewboss install                       # Linux (systemd) or macOS (launchd): installs one always-on `serve` service
```

Every HTTP/API request requires authentication (even on loopback, except `/health` and static login assets) — either a per-user `Authorization: Bearer <token>` / session cookie (paste your token on the login screen or open `/?token=<token>` once) or a loopback reverse proxy header (`server.trusted_identity_header`) mapped to `proxy:<value>` via `crewboss user identity-add`. The local CLI always acts as `owner`.

`serve` checks due work at startup and every 60 seconds, expires timed-out approvals, and wakes immediately after API writes that create work. It also supervises activated mod services and channels, delivers outbound messages and approval requests every 2 seconds, and runs configured task tidy daily at 07:00 local. Task, member, team, and queued-agent rounds stay detached so a serve restart does not interrupt them. Use `crewboss status`, `crewboss usage summary`, and `crewboss doctor` to inspect serve health, today's usage/cost, and workspace diagnostics; the HTTP API also exposes `/api/schema` (derived from the operations registry, including per-operation roles), `/api/stream` (live SSE for messages, runs, deliveries, approvals, and throttled `run_output`), `/api/approvals`, `/api/users`, `/api/usage`, `/api/config`, `/api/mods`, and `/api/runs/:id/{log,stop,steer}`.

Open `<url>/` in your browser and sign in with your user token to use the built-in web panel — including role-aware navigation, the mobile-friendly **Conversation** view (team and 24-hour interactive session threads, team overview header with metrics, daily member progress, inline role proposal approval, live approval banners, pause/resume, Stop buttons on active runs, live SSE updates, and `@Member` / `@persona` / `@persona#id` composer syntax), **Approvals** queue, **Users** management (owner only), Overview diagnostics, live-tailed Run logs (with Stop, Steer, and cost details), Usage & Cost breakdown, Config editor, and Mods manager. Activate any mod's UI with `"mods": {"<mod>": {"ui": true}}` to mount it at `/mods/<mod>/` and open it right inside the panel navigation.

## Mods: a tiny channel

Put this manifest in `.crewboss/mods/echo/crewboss-mod.json` and the script beside it:

```json
{"name":"echo","channels":[{"name":"stdout","command":["node","./channel.mjs"]}]}
```

```js
// channel.mjs: log outbound messages & approval requests to stderr.
// Inbound `message` and `call` frames MUST include `from: { id, name }`,
// mapped to a crewboss user via `crewboss user identity-add <user> echo-stdout:<id>`.
import readline from 'node:readline';
for await (const line of readline.createInterface({ input: process.stdin })) {
  const request = JSON.parse(line);
  if (request.type === 'send') {
    process.stderr.write(`${request.message.text}\n`);
    process.stdout.write(`${JSON.stringify({ type: 'sent', id: request.id, ref: null })}\n`);
  } else if (request.type === 'event' && request.event?.kind === 'approval_requested') {
    process.stderr.write(`APPROVAL ${request.event.ref}: ${request.event.action} [${request.event.choices.join('/')}]\n`);
  }
}
```

Activate it with `"mods": {"echo": {"channels": ["stdout"]}}` in `crewboss.json`, and map each channel sender with `crewboss user identity-add <user> echo-stdout:<sender-id>`. Replies to approval events can be sent either as `{"type":"message","id":1,"from":{"id":"<sender-id>","name":"Alice"},"reply_to":"approval:<id>","text":"Yes"}` or as a `call` to `approval_answer`. Channel stdout carries protocol JSON only; stderr goes to the channel log.

## Everything else

The full contract — every command, the configuration reference, the mod and plugin formats, the store schema, policy knobs, exporting and importing a team, and the proactive-lead and memory/role-proposal behaviors — is documented in [CLAUDE.md](CLAUDE.md), which this README does not duplicate.

## Development

```bash
git clone https://github.com/PabloTheBlink/crewboss.git
cd crewboss
npm link
env -u CREWBOSS_CONFIG -u CREWBOSS_RUN_ID bash -c 'ulimit -v 2000000; timeout 120 node --test'
```

No dependencies, ever: `src/` only uses Node's standard library. See `CHANGELOG.md` for release notes.

## License

MIT. See [LICENSE](LICENSE).
