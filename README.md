# crewboss

Run a crew of AI coding agents — Claude Code, Codex, opencode, agy — on the cheapest model that still has quota.

![crewboss: orchestrate several AI coding agents, route each task to the cheapest available model, extend it with mods such as the 3D office](docs/banner.webp)

[![CI](https://github.com/PabloTheBlink/crewboss/actions/workflows/ci.yml/badge.svg)](https://github.com/PabloTheBlink/crewboss/actions/workflows/ci.yml) [![npm version](https://img.shields.io/npm/v/crewboss)](https://www.npmjs.com/package/crewboss) [![License: MIT](https://img.shields.io/github/license/PabloTheBlink/crewboss)](#license)

![Terminal demo: initialize crewboss, skip a Codex model over quota, launch an agent, follow its question, and answer it](docs/demo.gif)

- **Spend less:** Personas choose a model tier. crewboss tries candidates cheapest first, skips paid models unless you pass `--allow-paid`, skips models your quota plugin marks exhausted, and tries the next candidate if one fails at startup. Use the subscriptions you already pay for and mix in free models for small tasks.
- **Talk while agents work:** Agents send questions with `notify`; follow them with `events --follow` and reply with `say`, from the terminal or an MCP client.
- **Schedule recurring tasks:** Run teams, members, and recurring tasks on a fixed cadence or adaptive schedule, turning findings into local tasks and optionally syncing them to external tools.
- **Keep it local:** Run history, all tasks, reports, and memory live in one SQLite file. No account or server is required.
- **Plug in your tools:** Use different agent CLIs, sync extensions, quota checks, channels, offices (UIs), and mods.

## Quick start

Requires [Node.js 22.13+ and an installed agent CLI](#requirements). In your project folder:

```bash
npx crewboss init
npx crewboss agent dev "Add a test for the login flow" --dry-run
npx crewboss agent dev "Add a test for the login flow"
npx crewboss events
```

## Contents

- [Plug anything](#plug-anything) · [Offices](#offices)
- [Requirements](#requirements) · [Install](#install) · [Manual setup](#manual-setup)
- [Agents](#agents) · [Talking to your agents](#talking-to-your-agents) · [MCP clients](#use-crewboss-from-claude-code-cursor-or-codex-mcp) · [Main sessions](#main-sessions-presence)
- [Teams & members](#teams-and-members) · [Tasks & recurring tasks](#tasks) · [Memory](#memory)
- [Mods](#mods) · [API](#api-and-offices) · [Configuration](#configuration-reference) · [Plugins](#plugins)
- [Files crewboss writes](#files-crewboss-writes) · [Troubleshooting](#troubleshooting) · [Development](#development) · [Releasing](#releasing) · [License](#license)

## Plug anything

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="docs/plug-dark.svg">
  <img src="docs/plug-light.svg" alt="crewboss connects to agent CLIs, task trackers, quota checks, clients, and offices and mods">
</picture>

| Plug point | Built-in options | Use it |
|---|---|---|
| [Agent CLIs](#agents) | Claude Code, Codex, opencode, agy | Set `"tiers": {"small": [{"tool": "claude", "model": "haiku"}], "medium": [], "large": []}` in `crewboss.json`. |
| [Sync extensions](#sync-extensions) | Built-in `file` mirror or any external system through a command (Jira, Linear, etc.) | Set `"sync": [{"type": "file", "dir": "reports"}]`; see [sync extensions](#sync-extensions). |
| [Quota](#quota) | Any command that tells crewboss to skip a candidate | Set `"quota": {"command": ["tools/check_quota.sh"]}`. |
| [Clients](#talking-to-your-agents) | CLI, [MCP](#use-crewboss-from-claude-code-cursor-or-codex-mcp), [HTTP API](#api-and-offices) | Run `crewboss mcp` for an MCP client. |
| [Offices and mods](#mods) | [office-3d](#offices), your own UI, personas, tasks and services from Git | Run `crewboss mod add github:PabloTheBlink/crewboss-office-3d`. |

## Offices

Offices are mods with a UI served by `crewboss serve`. The official office is [office-3d](https://github.com/PabloTheBlink/crewboss-office-3d):

<a href="https://github.com/PabloTheBlink/crewboss-office-3d"><img src="docs/offices/office-3d.png" alt="office-3d preview" width="480"></a>

Install it with `crewboss mod add github:PabloTheBlink/crewboss-office-3d`, set `"ui": "mod:office-3d"` in `crewboss.json`, then run `crewboss serve`. To build your own, serve a static UI that uses the [API](#api-and-offices) and package it as a [mod](#mods).

## Requirements

- **Node.js 22.13 or later.** Check with `node --version`.
- **At least one agent CLI**, installed and signed in: [Claude Code](https://docs.anthropic.com/en/docs/claude-code) (`claude`), [Codex](https://github.com/openai/codex) (`codex`), [agy](https://www.npmjs.com/package/agy) (`agy`) or [opencode](https://opencode.ai/docs/) (`opencode`). crewboss runs them for you; it does not replace them.
- **Linux (systemd) or macOS (launchd)**, only if you want crewboss to install its background scheduler (`crewboss install`). Anywhere else you can run `crewboss tick` or `crewboss task run <id>` from your own scheduler.

## Install

```bash
npm install -g crewboss
npx crewboss --help
```

## Manual setup

`crewboss init` detects installed agent CLIs, creates `crewboss.json` and `agents/dev.md`, and adds `.crewboss/` and `logs/crewboss/` to `.gitignore`. It reads the top-level `model` from `~/.codex/config.toml` for Codex and runs `opencode models` or `agy models` to find their listed models. It prefers an opencode model whose ID ends in `-free`; any other opencode model is marked `paid: true`. Subscription CLIs (Claude and Codex) precede agy and paid opencode candidates within each tier; a free opencode model may lead `small`. If a detected CLI has no discoverable model, it tells you to add one to `crewboss.json` by hand. Review the generated tiers for your pricing and plan. Use `--dir DIR` for another workspace, `--json` for structured output, or `--force` to replace an existing config and persona.

These steps use Claude Code. Replace the models with the ones your CLI offers.

### 1. Create a workspace

A workspace is a folder with a `crewboss.json` file. crewboss reads it from the current folder (or from `--config PATH`, or from `$CREWBOSS_CONFIG`), and every relative path in it is relative to that folder. Use the root of the repository you want agents to work on, or keep `crewboss.json` elsewhere and point `root` at that folder.

```bash
cd ~/my-project
```

Create `crewboss.json` with the models crewboss may use, from cheapest to most expensive, in three sizes:

```json
{
  "tiers": {
    "small":  [{"tool": "claude", "model": "haiku"}],
    "medium": [{"tool": "claude", "model": "sonnet"}],
    "large":  [{"tool": "claude", "model": "opus", "paid": true}]
  }
}
```

Candidates marked `"paid": true` are only used when you pass `--allow-paid`.

### 2. Create a persona

A persona is who the agent is and how it works. Create `agents/dev.md`:

```markdown
---
name: dev
size: medium
dir: .
---
You are a careful developer. Make small, focused changes, run the existing tests,
and list the tests you ran in your final answer. Do not commit.
```

`size` picks the tier and `dir` is the folder the agent works in, relative to the workspace.

### 3. Run an agent

First see what crewboss would do, without launching anything:

```bash
crewboss agent dev "Add a section about running the tests to the README" --dry-run
```

It prints the chosen model, the mode, the path of the full prompt and the command it would run. Then run it for real:

```bash
crewboss agent dev "Add a section about running the tests to the README"
```

The agent works in **write mode** (unless the persona says `mode: read`): it can edit files in its `dir`. When it finishes, crewboss prints the path of its answer. Everything about the run is in `logs/crewboss/agents/dev/<date>/`: `prompt.txt`, `agent.log`, `answer.md` and `choice.json`.

### 4. Look at the results

```bash
crewboss serve
```

Open the link it prints (it contains an access token) to see the run history, tasks, reports and memory in your browser. Stop it with Ctrl+C.

### 5. Keep crewboss's files out of git

crewboss writes its database, logs, and (with the `file` sync extension) mirrored reports inside the workspace. Add them to `.gitignore`:

```
.crewboss/
logs/
reports/
```

## Agents

```bash
crewboss agent <persona> "<task>" [--size small|medium|large] [--mode read|write]
              [--model tool:model[@effort]] [--dir DIR] [--allow-paid] [--dry-run] [--attachment FILE]
              [--notify SESSION]
```

- `--size` overrides the persona's tier; `--mode` its mode; `--dir` its working folder.
- `--model claude:opus` (or `codex:gpt-5@high`) forces one candidate: no tier, no fallback.
- `--attachment FILE` gives the agent a file to read (its path is added to the prompt).

How the model is chosen: crewboss walks the tier in order, skips paid candidates (unless `--allow-paid`) and those your quota plugin rejects, and launches the first one left. Skips are shown before the choice; real runs write these lines to stderr:

```text
Skipped: codex:gpt-6-luna (quota limit exceeded: codex 5h window at 97%)
Skipped: claude:opus (paid; use --allow-paid)
Choice: agy:gemini-4-neon-high (tier: medium)
```

If the choice fails at startup (it exits with an error within 60 seconds, or its log mentions 429, quota, `model_not_found` or "Free usage limit"), the next candidate of the same tier is tried and reported as `Failed at startup: tool:model (reason) -> trying tool:model`. It never moves to another tier.

The prompt is: your `preamble` (if any), the persona, its skill files, the relevant memory notes, the [communication](#talking-to-your-agents) section, and the task.

Workspace personas take precedence over mod personas for unqualified names. Use `crewboss agent <mod>/<persona> "task"` to select a mod persona explicitly. If two mods provide the same persona name, use a qualified name. A mod persona's skills are relative to its mod folder; its `dir` remains relative to the workspace root.

**Listing personas.** `crewboss personas list [--json]` shows every persona (workspace and mods, sorted by name, mod personas as `<mod>/<persona>`) so a client can offer or validate them. Text output is one aligned line each with name, mode, size, working `dir` and `mod=<name>` when it comes from a mod. `--json` prints an array of `{name, mod, mode, size, dir, description}`; `mod` is `null` for workspace personas and `description` is the first non-empty line of the persona body, cut to about 120 characters. A persona that fails to load (bad front matter, unknown mode or size, empty body) does not stop the listing: it appears with `mode`, `size` and `dir` null, an empty `description` and an `error` field. With no personas it prints `No personas.` (`[]` with `--json`) and exits 0. The same array is served by `GET /api/personas`.

**Persona files** (`<personas_dir>/<name>.md`, `agents/` by default) start with front matter:

| Key | Meaning |
|---|---|
| `name` | Lowercase name (letters, digits, `-` and `_`); use the file name. |
| `size` | `small`, `medium` or `large`. |
| `dir` | Working folder, relative to the workspace (default `.`). |
| `skills` | Optional list of Markdown files (relative to the workspace) added to the prompt. |
| `preflight` | Optional list of rule files (relative to the workspace) included before the task in write mode. Mod persona paths resolve inside the mod. |
| `mode` | `write` (default: the agent may edit files) or `read` (Claude Code runs in plan mode and does not edit). |
| `allowed_tools` | Optional list of Claude Code tools to allow without asking, e.g. `[Read, Edit, "Bash(npm test:*)"]`. Passed as `--allowedTools` in both modes. |
| `disallowed_tools` | Optional list of Claude Code tools the agent may never use, e.g. `[Edit, Write, NotebookEdit]`. Passed as `--disallowedTools` in both modes. |

`allowed_tools` and `disallowed_tools` only apply to `claude`; the other CLIs ignore them and note it in `agent.log`.

#### Pre-flight

Add `preflight` rules when an agent should check repository conventions before editing. For example:

```yaml
preflight:
  - docs/engineering-rules.md
```

The file can say:

```markdown
Extend the existing module and its tests. Keep public APIs backward compatible.
```

In write mode, the prompt includes the rule file under **Before you edit** and asks for a note naming the exact files and functions the agent plans to extend. A typical event is:

```text
PLAN: extend src/auth.js authenticate() and test/auth.test.js
```

The run's `preflight` status reports whether a plan note was sent. Read mode ignores `preflight`.

A read-only reviewer (`agents/reviewer.md`): it reads and answers, never edits.

```markdown
---
name: reviewer
size: medium
mode: read
allowed_tools: [Read, Grep, Glob]
---
You review code. Report problems with file and line; do not change anything.
```

An agent that runs commands but does not edit files (`agents/tester.md`): write mode, so it can run the allowed commands without asking, with the editing tools taken away.

```markdown
---
name: tester
size: small
mode: write
allowed_tools: ["Bash(npm test:*)", "Bash(git status:*)", Read, Grep]
disallowed_tools: [Edit, Write, NotebookEdit]
---
You run the test suite and explain each failure. Never modify files.
```

## Talking to your agents

Agents are not black boxes: they can tell whoever launched them that they are stuck or have a question, and you can answer while they work. It is the same with every tool (`claude`, `codex`, `opencode`, `agy`) because it is plain terminal commands plus two environment variables crewboss sets for the agent's process, `CREWBOSS_RUN_ID` and `CREWBOSS_CONFIG` (so the commands find their run and the config from inside any repository).

| Command | Who | What |
|---|---|---|
| `crewboss notify [--kind blocked\|question\|note] "<message>"` | the agent | Tells you something. Fails with a clear message (exit 1) if there is no `CREWBOSS_RUN_ID` and no `--run <id>`. |
| `crewboss inbox [--json]` | the agent | Prints the messages you sent that it has not read yet and marks them read; prints nothing if there are none. |
| `crewboss events [--follow] [--since ID] [--run ID] [--session ADDR \| --all-sessions] [--all] [--limit N] [--json]` | you | Lists what the agents launched from your own session sent (the `uds:<socket>` address of the Claude Code session running the command, so two sessions do not see each other's events; inside an agent, or without a session, there is no filter). `--session ADDR` filters by another session, `--all-sessions` removes the filter, and an explicit `--run` ignores the default filter. Output is one line per event: `#<id> <hh:mm:ss> run <id> <persona>@<repo> <kind>: <message>`. With `--follow` it keeps listening (polling every second, starting from now unless you pass `--since`) and stops cleanly on Ctrl+C, SIGTERM or a closed pipe. `--all` also shows your own messages; `--json` prints one JSON object per line. |
| `crewboss say <run id> "<message>" [--no-remember]` | you | Sends a message to a running run (an error if it does not exist or has finished). By default, crewboss also saves the answer in that agent's persona/member memory, or that recurring task's memory. |

crewboss also records `started` (persona, repository and task) when a run begins and `finished` (status, exit code, duration, path of `answer.md`) when it ends, for agents and recurring tasks alike, so you hear about every run even if the agent never calls `notify`. A dry run of an agent launches nothing and records nothing.

Every prompt gets a `# Communication` section (in the language of your `preamble`) that tells the agent to use `crewboss notify --kind blocked|question` when it is blocked or has a doubt that changes the result, to run `crewboss inbox` between important steps and always before finishing (and treat what arrives as your instructions), and not to report routine progress. With `--notify <session>` (or `$CREWBOSS_NOTIFY`, or, from a Claude Code session, its `uds:<socket>` address; see "Main sessions (presence)") and `claude`, the section also says the agent may write live to that Claude Code session with `SendMessage`, and `SendMessage` and `ListAgents` are added to `--allowedTools`.

Permissions: for `claude`, crewboss always adds `Bash(crewboss notify:*)` and `Bash(crewboss inbox:*)` to `--allowedTools`; a persona or routine that lists either in `disallowed_tools` is a configuration error (a bare `Bash` there only produces a note in `agent.log`). Codex write mode adds the crewboss store directory to its workspace-write sandbox, so `notify` and `inbox` can write there; Codex read mode remains read-only. The read-only modes of `agy` and `opencode` may refuse these commands because they write the crewboss store; crewboss notes this in `agent.log` and asks the agent to report failures in its answer. `crewboss` must be on the agent's `PATH`.

**Recipe for a Claude Code session that launches agents.** Start the watcher once with the Monitor tool, so every new line is a notification:

```bash
crewboss --config <your crewboss.json> events --follow
```

Launch agents as usual (add `--notify <this session's name>` if you want them to be able to message you directly). When a line says an agent is blocked or has a question, answer it, and the agent picks the answer up at its next `crewboss inbox`:

```bash
crewboss --config <your crewboss.json> say <run id> "use the staging database"
```

Answers are remembered by default as `Q: <latest question or blocked message> A: <answer>` (or `A: <answer>` if the run did not ask anything), with author `say`. Agent answers go to `member:<id>` (when launched with `--member`) or `persona:<name>`, and recurring task answers go to `task:<id>`. Memory is added to future prompts, subject to the `memory_max_bytes` prompt limit. Pass `--no-remember` to skip one CLI answer, send `{"message":"...","remember":false}` to `POST /api/runs/<id>/messages`, or set `"memory":{"remember_answers":false}` to disable answer memory globally. A failed memory write does not prevent delivery of the answer; crewboss reports a warning.

The API exposes both event directions in run details and accepts messages while an agent is running.

## Use crewboss from Claude Code, Cursor or Codex (MCP)

Crewboss serves MCP over stdio, so an MCP client can start agents, inspect runs, exchange messages, and manage tasks and memory. Add it to Claude Code with an absolute config path:

```bash
claude mcp add crewboss -- crewboss --config /path/crewboss.json mcp
```

For clients that use an `mcpServers` configuration:

```json
{
  "mcpServers": {
    "crewboss": {
      "command": "crewboss",
      "args": ["--config", "/path/crewboss.json", "mcp"]
    }
  }
}
```

Tools are generated from the shared operation registry (`src/operations/`): `status`, `presence_list`, `personas_list`, `projects_list`, `agent_start`, `run_show`, `runs_list`, `events`, `say`, `reports_list`, `report_show`, `task_list`, `task_show`, `task_add`, `task_update`, `task_done`, `task_comment`, `task_tidy`, `task_pause`, `task_resume`, `task_wake`, `task_remove`, `task_messages`, `task_say`, `task_run`, `task_runs`, `team_*`, `member_*`, `watch_*`, and `memory_*`. List results use an `items` array in both the text and structured result. `agent_start` reserves a run ID before starting a detached agent process; `task_run`, `team_run`, and `member_run` start detached runs and return their PID. MCP sends only JSON-RPC messages to stdout; diagnostics go to stderr. The config is reloaded when its file changes (syncing configured recurring tasks into the store), except that a changed workspace root requires a restart.

## Main sessions (presence)

A main session is a session that launches agents. Claude Code hooks can tell crewboss when one is active:

```bash
crewboss presence busy|idle|gone [--session <name>] [--label <text>] [--cwd <dir>]
```

- `busy` means a prompt was submitted, `idle` means the session stopped, and `gone` means it ended. A session expires after 15 minutes idle or 60 minutes busy without an update.
- The command is fast, silent and always exits 0 so hooks do not break the session. Errors go to `<logs_dir>/presence.log` (or a temp log when the config cannot be read). Inside a crewboss agent (`CREWBOSS_RUN_ID` set), it does nothing.
- Identity is `--session`, then `uds:<$CLAUDE_CODE_MESSAGING_SOCKET>`, then `claude-<first 8 characters of session_id>` from hook JSON on stdin. `crewboss agent` links its runs using `--notify`, `$CREWBOSS_NOTIFY`, or that same socket identity by default. A Claude Code agent can use `SendMessage` to the socket address; crewboss strips the launcher socket credentials from child environments.
- `--label` controls the display label. Otherwise derived identities use `<cwd folder>·<short id>`, and a named `--session` uses its name. `GET /api/presence` returns live sessions with their running agents and latest events.

Add hooks to your workspace's `.claude/settings.json` (crewboss does not edit it):

```json
{
  "hooks": {
    "UserPromptSubmit": [
      { "hooks": [{ "type": "command", "command": "crewboss --config /path/to/crewboss.json presence busy" }] }
    ],
    "Stop": [
      { "hooks": [{ "type": "command", "command": "crewboss --config /path/to/crewboss.json presence idle" }] }
    ],
    "SessionEnd": [
      { "hooks": [{ "type": "command", "command": "crewboss --config /path/to/crewboss.json presence gone" }] }
    ]
  }
}
```

## Teams and members

A **team** is a department with a goal, rules, a **lead** member, additional persistent **members**, a conversation thread with you, **recurring tasks** owned by its members, and read-only **watches**.

```bash
crewboss team add Ops --goal "Keep production healthy" --lead Alice --lead-role dev --brief-at 09:00 \
  --rules $'allow: update our own docs\nask: post externally\nblock: delete data'
crewboss member add Bob --team Ops --role dev --size small
crewboss team say Ops "Keep an eye on open PRs and let me know every morning"
crewboss member say Bob "Investigate the search latency spike"
crewboss team show Ops
crewboss team list
crewboss team pause Ops
crewboss team resume Ops
crewboss team rm Ops               # refuses while active recurring tasks exist; pass --with-tasks to remove them too
```

- **Immediate conversation:** `team say <name|id> "<text>"` delivers your message and starts a detached `crewboss team run <id>` immediately when active. `member say <name> "<text>"` delivers to the member's inbox so `crewboss tick` spawns their shift detached (`crewboss member run <name>`).
- **Message routing:** Messages and questions from a non-lead team member (during a shift or a recurring task) go to their team lead's inbox as private `update` notes and wake the team. Messages from a team lead go directly to the team conversation thread (and channel plugin). Messages from a standalone member go to their task thread (and channel).
- **Daily brief & watches:** Set `--brief-at HH:MM` for a daily summary, and attach read-only shell sensors with `crewboss watch add --team Ops --name Sales --every 15 "cat sales-summary.txt"`.
- **Single scheduler (`crewboss install`):** `crewboss install` installs a 5-minute `tick` timer (systemd on Linux, launchd on macOS), an optional daily `tidy` timer (when `tidy.stale_after_days` is set), and any activated mod services — removing any leftover per-routine units. On every tick, `crewboss tick` runs due watches, delivers pending channel messages, and spawns due recurring tasks, member shifts, and team rounds in separate detached processes with per-owner locks. `crewboss uninstall` removes all managed units.

## Tasks

Crewboss owns all **one-off** and **recurring** tasks in SQLite under one unified model (8-character hex IDs, statuses `open`, `in_progress`, `paused`, `done`, `retired`, and member ownership via `--member`):

```bash
# One-off tasks
crewboss task projects [--json]
crewboss task list [--project P] [--status open|in_progress|paused|done|retired|all] [--member M] [--due-before YYYY-MM-DD] [--done-since DATE]
crewboss task add "<title>" --project P [--member M] [--notes N] [--priority high|medium|low] [--due YYYY-MM-DD]
crewboss task show <id>
crewboss task update <id> [--title T] [--notes N] [--status open|in_progress|paused|done|retired] [--priority P] [--member M|--no-member] [--due YYYY-MM-DD|none]
crewboss task done <id>
crewboss task comment <id> "<text>" [--author A]
crewboss task tidy [--stale-days N] [--dry-run] [--json]

# Recurring tasks — every recurring task belongs to a member
crewboss task add "<title>" --member M --every 60 [--goal "..."] [--mode read|write] [--size small|medium|large] [--project P]
crewboss task add "<title>" --member M --schedule "Mon *-*-* 09:00:00" [--prompt agents/tasks/audit.md] [--collect "npm outdated --json || true"]
crewboss task add "<title>" --member M --adaptive --goal "Keep open issues under 20"
crewboss task list --recurring [--member M] [--status open|in_progress|paused|done|retired|all] [--json]
crewboss task show <id>
crewboss task update <id> [--title T] [--goal G] [--member M] [--every N | --schedule S | --adaptive] [--persona P|--no-persona] ...
crewboss task pause <id>
crewboss task resume <id>
crewboss task wake <id> [--reason "..."]
crewboss task run <id|name> [--dry-run] [--json]
crewboss task say <id> "<text>" [--author NAME]
crewboss task say --ref <external-message-id> "<text>"
crewboss task messages <id> [--after ID] [--limit N]
crewboss task runs [id] [--team NAME|ID] [--member NAME|ID] [--after ID] [--changed-since ISO] [--limit N]
crewboss task rm <id>
```

You can also declare recurring tasks in `crewboss.json` under `"tasks"` (synced into the store automatically with `source: "config"`; missing members/teams are created on sync, removed entries are retired without losing history, and the CLI allows pausing/resuming them while keeping edits in config):

```json
{
  "tiers": { "small": [{"tool": "claude", "model": "haiku"}], "medium": [], "large": [] },
  "tidy": { "stale_after_days": 14 },
  "tasks": [
    {
      "name": "deps-audit",
      "member": "Ops",
      "role": "dev",
      "schedule": "Mon *-*-* 09:00:00",
      "size": "small",
      "prompt": "agents/tasks/deps-audit.md",
      "collect": "npm outdated --json || true",
      "timeout_minutes": 20,
      "project": "my-project"
    }
  ]
}
```

When a recurring task has `project` set, `critical`, `high`, and `medium` findings create deduplicated local tasks (assigned to the recurring task's member) and record one report per run (also on error or skipped), pushing changes to any configured `sync` extensions via the outbox. Adaptive tasks choose `next_check_in_minutes` (15 minutes to 7 days) in their fenced JSON report; fixed-cadence tasks run according to `schedule` (`OnCalendar`) or `every_minutes`. Claude rounds resume their session within 3 hours (up to 24 hours old). Logs live in `logs/crewboss/tasks/<id>/<date>/`.

## Memory

Short notes that crewboss adds to prompts, so agents remember things between runs. Each note has a scope:

| Scope | Added to |
|---|---|
| `global` | every prompt |
| `persona:<name>` | that persona's agent runs, shifts, and recurring tasks |
| `member:<id>` | that member's runs (`agent --member`, shifts, recurring tasks, and team rounds if lead) |
| `task:<id>` | that recurring task's runs |
| `team:<id>` | that team's rounds and its members' shifts and recurring tasks |
| `project:<id>` | recurring tasks of that project |

```bash
crewboss memory add "Integration tests need the VPN" --scope persona:dev   # scope defaults to global
crewboss memory list [--scope S] [--limit N]
crewboss memory search "vpn tests" [--scope S]
crewboss memory rm <id>
```

The newest notes go first, up to `memory_max_bytes` per prompt (8 KB by default; 0 turns memory off). Search is full-text when your Node.js includes SQLite FTS5 (Node 22.23 and 24 do, 22.13 does not); otherwise it matches every word.

By default, `say` also saves each answer in the run's own scope (`member:<id>` or `persona:<name>` for agent runs, `task:<id>` for recurring task runs). Disable this for one CLI reply with `--no-remember`, for one API or MCP call with `remember: false`, or globally with `"memory":{"remember_answers":false}`.

## Mods

A mod is an installed folder at `<root>/.crewboss/mods/<name>/` containing `crewboss-mod.json`. It can provide persona Markdown files, recurring task definitions and prompts, long running services, a static UI, or any combination of them. The manifest name must match the folder name. Mod, task, and service names use lowercase letters, digits, `-` and `_`, starting with a letter.

### Finding mods

Use `crewboss mod search [query] [--limit N] [--json]` to find GitHub repositories with the `crewboss-mod` topic. Results are community content. Search lists stars, last update, descriptions, an install command, and whether a source is already installed. For example, `crewboss mod search office` finds office mods. Installing a result with `crewboss mod add github:owner/repo` shows a review before anything is written to the workspace config or installed mod folder.

### Publishing a mod

Put `crewboss-mod.json` at the repository root, add the GitHub topic `crewboss-mod`, and tag releases. Users pin the full commit when they install, so later tags and changes do not silently change their workspaces.

For example, `.crewboss/mods/office-3d/crewboss-mod.json` can contain:

```json
{
  "name": "office-3d",
  "description": "An office UI with review helpers",
  "personas": "agents",
  "tasks": [
    {
      "name": "review",
      "member": "Ops",
      "enabled": true,
      "schedule": "Mon *-*-* 09:00:00",
      "size": "small",
      "prompt": "prompts/review.md",
      "collect": "node \"$CREWBOSS_MOD_DIR/scripts/collect.mjs\"",
      "timeout_minutes": 20,
      "project": "my-project"
    }
  ],
  "services": [
    { "name": "listen", "description": "Watch for replies", "command": ["node", "./listen.mjs"] }
  ],
  "ui": "web"
}
```

`personas` and `ui` are optional folders inside the mod; `ui` must contain `index.html`. Task prompts, persona skills, and service command arguments starting with `./` stay inside the mod folder, including through symlinks. Other command arguments pass through unchanged. Service definitions accept only `name`, optional `description`, and a nonempty `command` argv. A mod persona's working `dir` is relative to the workspace root. Only the tasks and services selected in the workspace config become active. Add this to `crewboss.json`:

```json
{
  "mods": {
    "office-3d": {
      "source": "https://example.com/office-3d.git",
      "commit": "0123456789abcdef",
      "tasks": ["review"],
      "services": ["listen"]
    }
  },
  "ui": "mod:office-3d"
}
```

Merge these keys into your existing config, including its required `tiers`. The selected recurring task is synced into the store as `office-3d-review` (`source: "mod:office-3d"`). A collector runs from the workspace root and receives `CREWBOSS_MOD_DIR` pointing to the mod folder. Run `crewboss install` to install the `tick` timer and the selected service as `<unit_prefix>service-office-3d-listen`. On Linux it is a user service with automatic restart and no timer; on macOS it is a LaunchAgent kept alive from login. It receives `CREWBOSS_CONFIG` and `CREWBOSS_MOD_DIR`; reinstall after code changes to restart it. Deactivating a service and rerunning install stops and removes it. `crewboss uninstall` removes all managed services and schedules. The `ui: "mod:office-3d"` selector serves the mod's `web/` folder; a plain UI path still works.

### Installing and updating mods

```bash
crewboss mod add github:owner/repo
crewboss mod add https://example.com/owner/repo.git --ref v1.2.0
crewboss mod list
crewboss mod update office-3d
crewboss mod remove office-3d
crewboss mod install                 # after cloning a workspace
```

`mod add` accepts `github:owner/repo`, an HTTPS or SSH Git URL, or a path to a local Git repository. It checks out the selected ref (the remote default branch by default), validates the manifest, and shows the description, personas, routines, exact collector and service commands, and UI before asking `Install? [y/N]`. `mod update` fetches and shows commits, manifest changes, and service commands before confirmation. Use `--yes` for non-interactive add, update, and remove; otherwise a TTY is required. Add and update support `--ref REF`; add, list, update, and install support `--json`.

The config records the source as typed and the full commit SHA. `mod install` recreates missing folders and checks out those pinned commits after a workspace clone. A dirty mod folder is left alone. Tasks and services stay disabled on add: list the desired names in `mods.<name>.tasks` or `mods.<name>.services`, then run `crewboss install`. Before removing a mod, remove its enabled tasks and services and change any `ui: "mod:<name>"` selection. Config writes preserve other keys and their order, but normalize formatting to two-space indentation with a final newline. `crewboss.json` must be strict JSON; comments are not supported.

Review the displayed commands and code before confirming. Pinning protects a workspace from silently taking newer upstream changes; updating requires another review because mod prompts can affect agents and collectors run commands.

Only enable mods you trust: their persona and task prompts are injected into agents, and their collectors run commands. Keep `.crewboss/` gitignored; commit the `mods` entry in `crewboss.json` to share which mods, tasks, and services the workspace uses.

## API and offices

```bash
crewboss serve [--port 4317] [--host 127.0.0.1] [--public-url URL] [--ui DIR] [--no-token]
```

`serve` prints its URL and whether a UI is served. On loopback (`127.0.0.1`, `::1` or `localhost`) without `--public-url`, the URL has no token and API requests do not require one. `$CREWBOSS_TOKEN`, when set, is still accepted as a Bearer token or cookie. With `--public-url` or a non-loopback host, every `/api/` request requires a token from `$CREWBOSS_TOKEN` or one generated on startup. Open the printed token URL once to set a 30-day `HttpOnly; SameSite=Strict` cookie and redirect to `/`; API clients can instead send `Authorization: Bearer <token>`. `--no-token` or `CREWBOSS_NO_TOKEN=1` disables token authentication even when exposed; anyone who can reach that URL can control agents, tasks and routines. Browser writes require `Content-Type: application/json` with an object body (up to 1 MB). Errors are JSON objects such as `{"error":"not found"}` with an appropriate HTTP status.

Set `"ui": "path/to/office"` in `crewboss.json`, relative to `root` (absolute paths work), or `"ui": "mod:<name>"` for an installed mod's UI. Use `--ui DIR` relative to the current directory to override it. The folder must exist and contain `index.html`. Static files are public and served with GET/HEAD only; unknown extensions, dotfiles, directories, traversal and symlinks outside the folder return 404. Without a UI, `GET /` returns `{"name":"crewboss","api":"/api/","ui":null}`. An office is any static HTML/CSS/JS application that calls these endpoints.

By default the server listens on 127.0.0.1. It checks `Host` and `Origin`; on loopback it accepts the listening address and `localhost:<port>`. To reach it from other devices, use `--host 0.0.0.0 --public-url http://192.168.1.10:4317`. A public URL is required for wildcard hosts and becomes the only accepted origin. Use an HTTPS public URL when behind an HTTPS reverse proxy. Host checks, foreign-Origin refusal, JSON-only writes and security headers apply with or without token authentication. Anyone with access to an exposed no-token URL can control agents, tasks and routines.

All endpoint paths below start at `/api`. List responses are JSON arrays; individual responses are JSON objects. `limit` is a positive integer capped at 500. Dates and timestamps are ISO strings unless noted. A task has `id`, `project`, `project_name`, `title`, `notes`, `status`, `priority`, `member_id`, `member_name`, `due`, `recurrence`, and comments (plus runs and messages for recurring tasks); a run includes stored run fields plus `repo` and `task`.

| Method | Path | Query or JSON body | Response |
|---|---|---|---|
| GET | `/status` | — | `{sync, tasks, recurringTasks, fullTextSearch}` |
| GET | `/projects` | — | Project array: `[{id, name}]` (store projects merged with sync extension names). |
| GET | `/tasks` | `recurring?` (`1` for recurring tasks), `project?`, `status?`, `member?`, `done_since?`, `due_before?` | One-off or recurring task array with `project_name`. |
| GET | `/tasks/runs` | `id?`, `after?`, `team?`, `member?`, `limit?`, `changed_since?` | Recurring task, team, and member rounds, oldest first. |
| POST | `/tasks` | One-off `{project, title, ...}` or recurring `{title, member, every_minutes\|schedule\|adaptive, ...}` | 201 task object. |
| GET | `/tasks/:id` | — | One-off task with comments, or recurring task with recent runs and messages. |
| PATCH | `/tasks/:id` | One-off or store-owned recurring task fields | Updated task. |
| DELETE | `/tasks/:id` | `{}` | Remove a store-owned task (`{id, removed:true}`). |
| POST | `/tasks/:id/comments` | `{body, author?}` | 201 comment object (one-off tasks). |
| POST | `/tasks/:id/pause`, `/resume`, `/wake`, `/run` | `{}` or `{reason?}` or `{dry_run?}` | Manage or trigger a recurring task (`run` returns 202 with PID; 409 if locked). |
| GET/POST | `/tasks/:id/messages` | `limit?`, `after?` / `{text, author?}` | Recurring task conversation. |
| GET | `/personas` | — | Array of `{name, mod, mode, size, dir, description}` like `crewboss personas list --json`. |
| GET/POST/PATCH/DELETE | `/teams`, `/teams/:id`, `/teams/:id/pause\|resume\|run\|messages` | Team management and conversation | Teams, activity views (with members, recurring tasks, messages, watches), detached runs. |
| GET/POST/PATCH/DELETE | `/members`, `/members/:id`, `/members/:id/pause\|resume\|run\|messages` | Member management and inbox | Members, shifts, and inboxes. |
| GET/POST/DELETE | `/watches`, `/watches/:id`, `/watches/:id/pause\|resume\|run` | Watch sensors | Team watches. |
| GET | `/runs` | `kind?` (`agent`, `task`, `team`, `member`), `name?`, `limit?` (default 50) | Run array, newest first; `task` is shortened to 300 characters. |
| GET | `/runs/:id` | — | Run with full `task`, `answer_path`, `answer`, `answer_truncated`, `prompt`, `log_tail`, `events`. |
| POST | `/runs/:id/messages` | `{message, remember?}` | 201 reply event with `run_name` and `repo`; 409 if run finished. |
| GET | `/events` | `since?`, `run?`, `direction?`, `limit?` | Event array with `run_name`, `repo`, `notify`, `team`. |
| GET | `/presence` | — | Live main sessions with running agents and latest events. |
| GET | `/reports`, `/reports/:id` | `source?`, `limit?` | Report summaries and detail with finding task statuses. |
| GET/POST/DELETE | `/memory`, `/memory/:id` | `scope?`, `q?`, `limit?` / `{text, scope?, author?}` | Scoped memory (`global`, `persona:<name>`, `member:<id>`, `task:<id>`, `team:<id>`, `project:<id>`). |

## Configuration reference

`crewboss.json`:

| Key | Default | Meaning |
|---|---|---|
| `tiers` | required | `small`, `medium` and `large`: lists of candidates `{tool, model, effort?, paid?, network?}` from cheapest to most expensive. `tool` is `claude`, `codex`, `agy` or `opencode`. `network` defaults to `false`; set it to `true` on a Codex candidate to allow network access in write mode. Read mode stays read-only without network access, and other runners ignore it. |
| `root` | the config file's folder | Workspace root, relative to the config file's folder or absolute; it must be an existing folder. Every other relative path (personas, logs, prompts, skills, `.crewboss/`, `reports/`) and the working directory of collectors, plugins and scheduled routines resolve against it. `crewboss serve` needs a restart to pick up a new `root`. |
| `personas_dir` | `agents` | Folder of persona files. |
| `logs_dir` | `logs/crewboss` | Folder of run logs. |
| `ui` | unset | Optional static office folder with `index.html`, relative to `root` or absolute; `serve --ui DIR` overrides it relative to the current directory. |
| `preamble` | `""` | Text added at the start of every prompt (rules of your workspace). |
| `write_instructions` | `""` | Added to routines that run in write mode. |
| `sync` | `[]` | Zero or more sync extensions: `{"type": "file", "dir": "reports"}` or `{"type": "command", "command": [...], "options"?: {}, "timeout_seconds"?: 60}` (with optional unique `name`). |
| `tidy` | unset | Optional `{"stale_after_days": 14}`; integer 1–365. Enables `task tidy` without a flag and a daily 07:00 local tidy schedule when `crewboss install` runs. |
| `quota` | `null` | `{"command": [...]}`: a plugin that can skip candidates. |
| `channel` | `null` | `{"command": [...], "options": {}, "timeout_seconds": 30}`: delivers outgoing team and standalone task messages. |
| `memory_max_bytes` | `8192` | Size limit of the memory section of each prompt; 0 turns it off. |
| `memory` | `{"remember_answers":true}` | Set `remember_answers` to `false` to stop `say` from saving answers by default. |
| `unit_prefix` | `crewboss-` | Prefix of the systemd unit and launchd agent names. |
| `tasks` | `[]` | List of config-managed recurring tasks synced into the store. |

Config recurring task keys (`tasks[]`):

| Key | Meaning |
|---|---|
| `name` | Lowercase name (unique). |
| `member` | Required owner member name (auto-created on sync if missing). |
| `role`, `team` | Optional role and team for auto-created member. |
| `enabled` | `true` (default) or `false`. |
| `schedule` or `every_minutes` | `OnCalendar` expression (e.g. `Mon *-*-* 09:00:00`, `hourly`) or integer interval in minutes; omit both for adaptive scheduling. |
| `prompt` or `goal` | Markdown prompt file inside the workspace, or natural-language goal. |
| `size`, or `tool` + `model` (+ `effort`) | Which models may run it (defaults to member/persona size). |
| `timeout_minutes` | 1 to 1440. |
| `project` | Project ID for new one-off tasks and reports created from findings. |
| `mode` | `read` (default) or `write`. |
| `collect`, `collect_timeout_minutes` | Shell command whose output the agent receives, and its time limit (default 10, less than `timeout_minutes`). |
| `allowed_tools`, `disallowed_tools` | Claude Code tool allow/disallow lists. |
| `deep_size`, `deep_allow_paid`, `deep_max_per_hour` | Optional deep round escalation settings. |
| `options` | Free-form object for your own collectors; crewboss ignores it. |

## Plugins

Plugins let crewboss talk to your own systems. A plugin is any executable: crewboss runs it (without a shell, in the workspace), writes one JSON object to its stdin and reads one JSON object from its stdout. A non-zero exit, a timeout (`timeout_seconds`, 60 by default) or invalid JSON counts as an error, reported with the end of its stderr.

### Channel

An optional `channel` plugin delivers outgoing team and standalone recurring task messages. It runs once for each pending message and returns an external `ref` that can be used with `task say --ref`. Its default timeout is 30 seconds; failed deliveries stay pending and `tick` retries them.

```json
"channel": {"command": ["python3", "tools/channel.py"], "options": {"file": "outbox.jsonl"}, "timeout_seconds": 30}
```

The contract is `stdin: {"op":"send","options":{...},"args":{"task":{"id":"...","title":"..."}|null,"team":{"id":"...","name":"..."}|null,"kind":"message|question|error","text":"...","message_id":1}}` and `stdout: {"result":{"ref":"external-id"}}` (or `{"result":{"ref":null}}` / `{"error":"reason"}`). A minimal file channel is:

```python
import json, sys
request = json.load(sys.stdin)
with open(request["options"]["file"], "a", encoding="utf-8") as out:
    out.write(json.dumps(request["args"]) + "\n")
print(json.dumps({"result": {"ref": str(request["args"]["message_id"])}}))
```

The file is relative to the workspace root. A separate channel plugin can deliver the same payload elsewhere, route replies to a specific message through `task say --ref`, and send plain text with no reply target to `crewboss team say <default team>`.

### Sync extensions

crewboss owns all tasks and reports in SQLite. Configure zero or more `sync` extensions to push tasks, comments, and reports outward and optionally pull external changes:

```json
"sync": [
  {"type": "file", "dir": "reports"},
  {"type": "command", "name": "external", "command": ["python3", "tools/my_sync.py"], "options": {"url": "https://tasks.example.com"}}
]
```

Every task write, comment, and report enqueues a durable `sync_outbox` row in the same SQLite transaction. The caller flushes due outbox entries best-effort, and `crewboss tick` retries failed entries with backoff and runs optional pulls. A failing sync extension logs a warning and never blocks or fails crewboss operations. Removing `sync` from `crewboss.json` leaves every task intact and usable in the store.

A `command` sync extension runs once per operation:

```
stdin:  {"op": "<operation>", "options": {...your options...}, "args": {...}}
stdout: {"result": ...}   or   {"error": "message"}
```

| `op` | `args` | `result` |
|---|---|---|
| `upsert_task` | `{task: {id, project, title, notes, status, priority, assignee, due, created_at, updated_at, done_at}, ref: string \| null}` | `{ref: "<external id>"}` (stored in `task_refs`) |
| `comment_task` (optional) | `{ref, author, body, created_at}` | comment object or `null` |
| `publish_report` | `{project, source, title, status, summary, body, findings}` | `{url?, ref?, id?}` or `null` |
| `changes` (optional pull) | `{since: cursor \| null}` | `{tasks: [{ref, title, notes?, status?, priority?, project?, assignee?, due?, updated_at}], cursor}` |
| `list_projects` (optional) | `{}` | `[{"id": "...", "name": "..."}]` (merged with store projects in `projects list`) |

Answer `{"error": "unsupported"}` for optional operations you do not implement. During `changes`, external tasks match by `ref`; new refs create local tasks, existing refs update only when the remote `updated_at` is newer than the local row, and `assignee` resolves against configured `members` (unknown names are left unassigned with a warning).

The built-in `file` sync extension mirrors tasks and comments to `<dir>/tasks.json` and writes reports to `<dir>/<source>/<YYYYmmdd-HHMM>[-n].md` and `.json`.

### Quota

```json
"quota": {"command": ["tools/check_quota.sh"]}
```

stdin `{"candidate": {"tool", "model", "effort"?, "paid"}}`, stdout `{"skip": null}` to allow it or `{"skip": "reason"}` to skip it. If the plugin fails, the candidate is skipped.

## Files crewboss writes

| Path | What |
|---|---|
| `.crewboss/crewboss.db` | SQLite database: tasks, teams, members, run history, messages, reports, memory, and sync outbox/refs. |
| `logs/crewboss/agents/<persona>/<date>/` | `prompt.txt`, `agent.log`, `answer.md`, `choice.json` of each agent run. |
| `logs/crewboss/tasks/<id>/<date>/` | `prompt.txt`, `agent.log`, `answer.md`, `collect.txt`, `status.json` of each recurring task run. |
| `logs/crewboss/teams/<id>/<date>/` | Logs of each team round (`members/<id>/<date>/` for member shifts). |
| `reports/` | Mirrored tasks and reports, only when a `file` sync extension is configured. |

## Troubleshooting

- **Exit codes:** 0 success, 1 error, 2 wrong usage. `crewboss --help` lists every command.
- **"Required binary 'claude' not found in PATH":** install the agent CLI, or make sure it is in the `PATH` of the shell (scheduled jobs use the `PATH` you had when you ran `crewboss install`; run it again after fixing it).
- **The API says "missing or invalid token":** on an exposed server, open the full link printed by `crewboss serve` or send a Bearer token; the token changes on every start unless you set `CREWBOSS_TOKEN`.
- **"database schema version N is newer than this crewboss supports":** the workspace was used by a newer crewboss. Upgrade with `npm install -g crewboss`.

## Development

```bash
git clone https://github.com/PabloTheBlink/crewboss.git
cd crewboss
npm test
```

No dependencies to install. GitHub Actions runs the suite on Ubuntu and macOS with Node 22 and 24. Linux runs `timeout 300 node --test`; macOS runs the suite under Perl's 120-second alarm. CI also checks that `npm pack` contains only the intended package files.

crewboss was previously called foreman.

## Releasing

Bump the version in `package.json` and update `CHANGELOG.md`, then commit the changes. Push a version tag to publish:

```bash
git tag vX.Y.Z && git push --tags
```

The release workflow checks that the tag matches the package version, runs the test suite and publishes with provenance. For the first publish, add an `NPM_TOKEN` repository secret so publishing can proceed before npm trusted publishing is configured. Configure the trusted publisher for this GitHub repository and workflow on npmjs.com; after that, the `NPM_TOKEN` secret can be removed.

## License

MIT
