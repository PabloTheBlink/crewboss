# crewboss

Run a crew of AI coding agents — Claude Code, Codex, opencode, agy — on the cheapest model that still has quota.

![crewboss: orchestrate several AI coding agents, route each task to the cheapest available model, extend it with mods such as the 3D office](docs/banner.webp)

[![CI](https://github.com/PabloTheBlink/crewboss/actions/workflows/ci.yml/badge.svg)](https://github.com/PabloTheBlink/crewboss/actions/workflows/ci.yml) [![npm version](https://img.shields.io/npm/v/crewboss)](https://www.npmjs.com/package/crewboss) [![License: MIT](https://img.shields.io/github/license/PabloTheBlink/crewboss)](#license)

![Terminal demo: initialize crewboss, skip a Codex model over quota, launch an agent, follow its question, and answer it](docs/demo.gif)

- **Spend less:** Personas choose a model tier. crewboss tries candidates cheapest first, skips paid models unless you pass `--allow-paid`, skips models your quota plugin marks exhausted, and tries the next candidate if one fails at startup. Use the subscriptions you already pay for and mix in free models for small tasks.
- **Talk while agents work:** Agents send questions with `notify`; follow them with `events --follow` and reply with `say`, from the terminal or an MCP client.
- **Schedule routines:** Collect findings on a schedule and turn them into tasks in your own tracker.
- **Keep it local:** Run history, tasks, reports and memory live in one SQLite file. No account or server is required.
- **Plug in your tools:** Use different agent CLIs, trackers, quota checks, offices (UIs), and mods.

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
- [Routines](#routines) · [Dots](#dots) · [Duties](#duties) · [Tasks](#tasks) · [Memory](#memory)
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
| [Task trackers](#tasks) | Local SQLite, files, any tracker through a command (Jira, Linear or your own) | Set `"tracker": {"type": "file", "dir": "reports"}`; see [command trackers](#tracker). |
| [Quota](#quota) | Any command that tells crewboss to skip a candidate | Set `"quota": {"command": ["tools/check_quota.sh"]}`. |
| [Clients](#talking-to-your-agents) | CLI, [MCP](#use-crewboss-from-claude-code-cursor-or-codex-mcp), [HTTP API](#api-and-offices) | Run `crewboss mcp` for an MCP client. |
| [Offices and mods](#mods) | [office-3d](#offices), your own UI, personas and routines from Git | Run `crewboss mod add github:PabloTheBlink/crewboss-office-3d`. |

## Offices

Offices are mods with a UI served by `crewboss serve`. The official office is [office-3d](https://github.com/PabloTheBlink/crewboss-office-3d):

<a href="https://github.com/PabloTheBlink/crewboss-office-3d"><img src="docs/offices/office-3d.png" alt="office-3d preview" width="480"></a>

Install it with `crewboss mod add github:PabloTheBlink/crewboss-office-3d`, set `"ui": "mod:office-3d"` in `crewboss.json`, then run `crewboss serve`. To build your own, serve a static UI that uses the [API](#api-and-offices) and package it as a [mod](#mods).

## Requirements

- **Node.js 22.13 or later.** Check with `node --version`.
- **At least one agent CLI**, installed and signed in: [Claude Code](https://docs.anthropic.com/en/docs/claude-code) (`claude`), [Codex](https://github.com/openai/codex) (`codex`), [agy](https://www.npmjs.com/package/agy) (`agy`) or [opencode](https://opencode.ai/docs/) (`opencode`). crewboss runs them for you; it does not replace them.
- **Linux (systemd) or macOS (launchd)**, only if you want crewboss to schedule routines for you (`crewboss routines install`). Anywhere else you can run routines by hand or from your own scheduler.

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

crewboss writes its database, logs and (with the file tracker) reports inside the workspace. Add them to `.gitignore`:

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
| `crewboss say <run id> "<message>" [--no-remember]` | you | Sends a message to a running run (an error if it does not exist or has finished). By default, crewboss also saves the answer in that agent's persona memory, or that routine's memory. |

crewboss also records `started` (persona, repository and task) when a run begins and `finished` (status, exit code, duration, path of `answer.md`) when it ends, for agents and routines alike, so you hear about every run even if the agent never calls `notify`. A dry run of an agent launches nothing and records nothing.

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

Answers are remembered by default as `Q: <latest question or blocked message> A: <answer>` (or `A: <answer>` if the run did not ask anything), with author `say`. Agent answers go to `persona:<name>` and routine answers to `routine:<name>`. Persona memory is added to that persona's future prompts, subject to the `memory_max_bytes` prompt limit. Pass `--no-remember` to skip one CLI answer, send `{"message":"...","remember":false}` to `POST /api/runs/<id>/messages`, or set `"memory":{"remember_answers":false}` to disable answer memory globally. A failed memory write does not prevent delivery of the answer; crewboss reports a warning.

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

Tools: `agent_start`, `run_show`, `runs_list`, `events`, `say`, `projects_list`, `task_list`, `task_show`, `task_add`, `task_update`, `task_done`, `task_comment`, `memory_add`, `memory_list`, `memory_search`, `memory_remove`, `routines_list`, `routine_run`, `dot_add`, `dot_list`, `dot_show`, `dot_pause`, `dot_resume`, `dot_update`, `dot_remove`, `dot_say`, `dot_messages`, `duty_add`, `duty_update`, `duty_list`, `duty_show`, `duty_messages`, `duty_say`, `duty_pause`, `duty_resume`, `duty_remove`, `duty_run`, and `personas_list`. Dot and duty say tools accept optional `author`; message lists accept optional `after` and `limit`. List results use an `items` array in both the text and structured result. `agent_start` reserves a run ID before starting a detached agent process; use that ID with `run_show` and `events` to follow its progress. `routine_run` also starts a detached process and returns its PID. MCP sends only JSON-RPC messages to stdout; diagnostics go to stderr. The config is reloaded when its file changes, except that a changed workspace root requires a restart.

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

## Routines

A routine asks an agent to review something on a schedule and report back. Add it to `crewboss.json`:

```json
{
  "tiers": { "small": [{"tool": "claude", "model": "haiku"}], "medium": [], "large": [] },
  "routines": [
    {
      "name": "deps-audit",
      "enabled": true,
      "schedule": "Mon *-*-* 09:00:00",
      "size": "small",
      "prompt": "agents/routines/deps-audit.md",
      "collect": "npm outdated --json || true",
      "timeout_minutes": 20,
      "project": "my-project",
      "assignee": "me",
      "dot": "Nova"
    }
  ]
}
```

Then write the prompt, `agents/routines/deps-audit.md`. The agent's answer must end with a JSON block in this exact shape:

````markdown
Review the outdated dependencies in the collected data. Write a short Markdown summary,
then end with:

```json
{"status": "ok or issues",
 "summary": "one line",
 "findings": [{"severity": "critical, high, medium or low", "title": "...", "evidence": "...", "proposal": "..."}],
 "memory": [{"scope": "routine:deps-audit", "text": "something worth remembering next time"}]}
```
````

`memory` is optional, and may only use `routine:<name>` or `project:<project>` scopes.

`dot` is optional in workspace and mod routines and names the dot (or its ID) responsible for the area. After a non-dry run, the routine sends one message to that dot when `notify.send` is true or any finding is high or critical. The message uses `notify.message` when requested; otherwise it summarizes the urgent findings. A tracker report reference is included when available. The message starts the dot's home round. If the dot is missing or delivery fails, the report remains published and a warning is recorded in the run log.

A finding may also carry an optional `"project": "<project>"`: its task is then deduplicated and created in that project instead of the routine's `project` (a nonempty string without leading or trailing spaces; anything else is ignored). The report itself is always published under the routine's `project`.

```bash
crewboss routines list                       # every routine with its last run
crewboss routines list --json                # structured routine list, including dot
crewboss routines run deps-audit --dry-run   # runs collector and agent (read mode), prints the report, publishes nothing
crewboss routines run deps-audit             # runs it and publishes the report
crewboss routines install                    # schedules every enabled routine (systemd or launchd)
crewboss routines uninstall                  # removes the schedules
```

What a run does:

1. Takes a lock, so the same routine never runs twice at once.
2. Picks a model like `crewboss agent` does, but never a paid one. A routine may set `tool` and `model` instead of `size`.
3. Runs `collect` (if set) in the workspace and gives its output to the agent; output above about 60 KB is passed as a file.
4. Builds the prompt: preamble, routine prompt, the project's open tasks (so the agent does not report them again), memory notes, collected data, and an instruction: read-only, or, with `"mode": "write"`, allowed to fix things (`write_instructions` is added). `--dry-run` always uses read mode.
5. Turns `critical`, `high` and `medium` findings into tasks for the routine's `project` and `assignee` (critical tasks use high priority), unless an open task with the same title and assignee already exists.
6. Publishes **exactly one report** per run, also when something fails (`error`, with the end of the logs) or nothing could run (`skipped`).

Logs of each run are in `logs/crewboss/routines/<name>/<date>/`.

`routines install` schedules the enabled routines and removes the schedules of disabled or deleted ones. Run it again after changing `routines`:

- **Linux:** a systemd user timer per routine (`~/.config/systemd/user/crewboss-<name>.service` and `.timer`), with `schedule` as `OnCalendar`.
- **macOS:** a launchd agent per routine (`~/Library/LaunchAgents/crewboss-<name>.plist`). `schedule` is translated to launchd's calendar: shorthands (`hourly`, `daily`, `weekly`, `monthly`, `yearly`) and forms like `Mon *-*-* 09:00:00`, `Mon..Fri 08:30`, `Sat,Sun 10:00`, `*-*-* 00/4:00:00` or `*-*-01 06:00` work; a specific year, seconds other than `00`, every minute, or weekdays combined with specific days do not, and `install` says so before changing anything. A run missed while the Mac was asleep starts when it wakes up.

The scheduled job runs with the `PATH` you had when you ran `install`, so the agent CLIs must be found there.

## Dots

A dot is a personal assistant you talk to in natural language. You tell it what you need; it answers right away, decides whether to reply directly, launch an agent, create tasks, remember a preference, or take on an ongoing responsibility (a duty it owns) that keeps working between conversations.

```bash
crewboss dot add Nova --brief-at 09:00 --rules $'allow: update our own docs\nask: post externally\nblock: delete data'
crewboss dot say Nova "Keep an eye on open PRs and let me know every morning" --author "Team member"
crewboss dot messages Nova --after 12 --limit 20 --json
crewboss dot show Nova
crewboss dot list
crewboss dot pause <name|id>
crewboss dot resume <name|id>
crewboss dot update Nova --persona dev --size medium --no-brief
crewboss dot rm Nova               # refuses while active responsibilities exist; pass --with-duties to remove them too
```

How a dot works:

- **Immediate conversation:** `dot say <name|id> "<text>" [--author NAME]` stores your message on the dot's home conversation and starts a detached turn right away when the dot is active, so replies never wait behind long background responsibilities. If a turn is already in progress, your message stays unread and is picked up as soon as that turn finishes. Omit `--author` to label it as the user; use `dot messages <name|id> [--after ID] [--limit N] [--json]` to read messages newer than an ID.
- **Pause and resume:** `dot pause <name|id>` stops the dot's scheduled home turns, daily brief, responsibilities, and watches on subsequent ticks. Messages and wake reasons stay stored; each active duty handles its pending work in its next round after `dot resume <name|id>`. A duty paused individually stays paused. Already running agents continue. Both commands accept `--json`.
- **Ongoing responsibilities:** A dot can create, update, pause, or stop duties attached to it (`crewboss duty add "<goal>" --dot <name|id>`). Those responsibilities inherit the dot's `rules`, its `persona` (when the duty has none), and its `dot:<id>` memory. Their `messages` are private `update` notes in the responsibility activity, not channel messages. Each note wakes the dot, which reads unread notes and decides whether one short message matters to you. The daily brief reads them too. Questions and errors still reach you through the channel with the dot label.
- **Specialist agents:** A dot's home prompt lists up to 20 available workspace and mod personas with short descriptions. It delegates matching work through `crewboss agent`, tells you briefly, and checks the result in a later round; responsibilities without a persona get the same guidance.
- **Rules and approvals:** Per-dot `rules` (`allow:`, `ask:`, `block:` lines or plain text) are injected into the dot's prompt and into every responsibility it owns above the generic approval guidance. Granted permissions and refusals are remembered as `APPROVED:` / `DENIED:` notes, and preferences as `PREFERENCE:` notes.
- **Daily brief:** When `--brief-at HH:MM` (24-hour local time) is set, `crewboss tick` triggers one daily brief at or after that time covering what each responsibility did since the last brief, what is in progress, and what needs your decision.
- **Watches:** A dot can keep an eye on useful signals with short read-only shell commands. For example, `crewboss watch add --dot Nova --name Sales --every 15 "cat sales-summary.txt"`. The first run sets a baseline; a changed output wakes the dot with a short diff. Use `crewboss watch list --dot Nova`, `watch show|pause|resume|rm <id>`, or `watch run <id>` to inspect a signal now without waking the dot. Commands should print stable summaries without a changing timestamp. Dots can create and remove their own watches, and check deadlines within about 48 hours on every round.
- **Idle help:** When nothing is pending, a dot may schedule an optional read-only check (`next_check_in_minutes`, 15 minutes to 7 days) to look for useful ways to help toward your goals and propose them; omitting it leaves the home conversation unscheduled until you message it or the next brief is due.
- **Chat style:** Each dot message is at most 200 characters and 1–2 sentences, with no lists and at most one number unless you asked for numbers. The dot keeps details in its activity and shares them when asked.
- **Conversation memory:** A dot keeps a rolling `digest` of decisions, approvals, open requests, and pending questions. Each new digest replaces the old one; the next round sees it with the 10 most recent messages and every unread user message.
- **Activity view:** `crewboss dot show <name|id>` displays when the dot was paused, if applicable, along with its rules, brief schedule, recent conversation, and every responsibility with its status, next check, latest run summary, and waiting questions.
- **Thread status:** `dot list --json`, `dot show --json`, MCP, and `/api/dots` expose `status` (the latest finished home round summary, one line and at most 200 characters), `status_at`, `paused_at` (ISO time when paused, or `null` when active), and `last_message_id`. A client can show one thread per dot and use the message ID to check for newer conversation messages.
- **Other dots:** Each home round sees a short directory of other dots and their status lines. Conversations stay separate; a dot opens another dot's activity or messages only when the user's request needs it, and can send work or a question with `dot say`.
- **Event routing:** JSON events from CLI, MCP, and `/api/events` include the run's `notify` address (or `null`) and `dot` (`{id, name}` or `null`) when a `duty:<id>` launcher belongs to a dot.

## Duties

A duty is an ongoing goal. Crewboss checks it when it is due, lets an agent choose the next useful actions, and records when to check again. Create one in plain language (optionally attached to a dot with `--dot <name|id>`):

```bash
crewboss duty add "Keep the open issues of this repo under 20; triage new ones daily" --mode write --size medium
crewboss duty update <id> --title "Issue triage" --mode read --no-persona --dot Nova
crewboss duty list [--dot Nova] --json
crewboss duty show <id>
crewboss duty pause <id>
crewboss duty resume <id>
crewboss duty run <id> --dry-run
crewboss duty messages <id> --after 12 --limit 20
crewboss duty runs --dot <name|id> --changed-since 2026-12-03T10:00:00Z --json
crewboss duty say <id> "Yes, you may proceed" --author "Team member"
crewboss duty say --ref <external-message-id> "No, stop there" --author "Team member"
```

`--author NAME` identifies the sender in the duty prompt; without it, the sender is `User`. `duty messages --after ID` lists only newer messages in ID order, up to `--limit N` (default 50). Both message commands support `--json`.

`duty runs` lists rounds across all duties, including dots' home conversations and responsibilities. It returns the latest 100 rounds in ID order, oldest first; `--limit N` accepts 1–500. `--after ID` selects newer IDs, while `--dot NAME|ID` limits the feed to a dot. `--changed-since ISO` selects rounds started or finished at or after a timestamp with timezone, so polling also catches a previously seen running round when it finishes. Filters combine; use `--changed-since` without `--after` to see updates to older IDs. `--json` includes each run's duty (`id`, `title`, `role`, `persona`) and dot (`id`, `name`, or `null`). MCP exposes the same feed as `duty_runs` with `after`, `dot`, `limit`, and `changed_since`.

New duties are due immediately. Use `duty update <id>` (with `--title`, `--goal`, `--persona`/`--no-persona`, `--size`/`--no-size`, `--mode`, `--project`/`--no-project`, `--assignee`/`--no-assignee`) to edit a duty in place without deleting it. A persona given with `--persona` must exist and be valid when the duty is created or updated, including through MCP and HTTP. An explicit `--size` takes precedence over the persona's size; without it, the duty stores `null` and uses the persona's size, or `medium` if there is no persona. `duty show` displays the goal, settings, next check, last run, and recent outcomes in local time; add `--json` for structured output. `crewboss tick` runs due active duties in sequence; `routines install` also installs a tick timer every five minutes. Each run reviews a compact history: the latest finished outcome with shortened summary and actions, plus one line for each of up to four older outcomes. The full history is available through `duty show <id>`. It also sees scoped memory, the conversation digest and 10 recent messages, every unread message, and open project tasks when `--project` is set. Report summaries are limited by the prompt to 600 characters, with details in actions; the full returned summary remains stored. Its answer chooses a next check between 15 minutes and seven days. Without a valid choice, crewboss uses 24 hours. An error is retried in one hour. `status: done` stops future checks. A duty can save durable notes in `duty:<id>` memory and publishes findings and one report per run when it has a project. Read mode investigates and proposes; write mode may act. `duty run` ignores the next check time; `--dry-run` prints its candidate and full prompt without launching an agent or recording a run. Logs are in `logs/crewboss/duties/<id>/<date>/`.

A duty can send `messages` and one `question` in its JSON report. For a dot responsibility, `messages` are short private notes for the dot; standalone duties still send their messages directly. After any run where it did something or learned something new, the prompt asks it to send one short update covering what it did, what it found (with numbers when available), and what it will do next, staying silent only when nothing happened; user reporting preferences override this and are stored in memory as `PREFERENCE:` notes. Questions suspend scheduled checks until you answer. `duty list` and `duty show` show **waiting for reply**; `duty show` also includes recent messages. Your answer wakes the duty immediately and can reopen a completed duty. Answers are limited to 10,000 characters. The prompt includes unread answers and asks the agent to seek permission before unapproved actions that leave your own systems or cannot be undone (sending to third parties or posting on external platforms, spending money, deleting data), then remember your decision as an `APPROVED:` or `DENIED:` note without ever treating silence as approval. Errors produce one outgoing message at the start of an error streak. Without a channel plugin, outgoing messages remain in the local store for CLI, MCP, or API readers.

## Tasks

Tasks are kept by the configured tracker: the local database by default.

Use `crewboss task projects [--json]` to list project IDs and display names. Local and file trackers use each distinct project value as both ID and name. A command tracker can provide names with its optional `list_projects` operation; older plugins fall back to project IDs.

```bash
crewboss task projects [--json]
crewboss task list [--project P] [--status open|in_progress|done|all] [--assignee A] [--due-before YYYY-MM-DD] [--done-since DATE]   # default: not done
crewboss task show <id>
crewboss task add <project> "<title>" [--notes N] [--priority high|medium|low] [--assignee A] [--due YYYY-MM-DD]
crewboss task update <id> [--title T] [--notes N] [--status open|in_progress|done] [--priority P] [--assignee A] [--due YYYY-MM-DD|none]
crewboss task done <id>
crewboss task comment <id> "<text>" [--author A]   # author defaults to $USER
crewboss task tidy [--stale-days N] [--dry-run] [--json]
```

Agents can use these commands too: add `--json` for machine-readable output. Tasks have a `due` date (`YYYY-MM-DD`) or `null`; `--due none` clears it. `--due-before` includes tasks with a due date on or before that day.

Tasks also have `updated_at` (ISO 8601 with an offset) and `done_at` (`null` until done). Changes and comments refresh `updated_at`; marking a task done sets `done_at`, and reopening clears it. `--done-since 2026-11-01` includes open and in-progress tasks plus done tasks completed since local midnight on that date. An ISO datetime also works; one without an offset uses local time. Status filters still apply. Done tasks from a command plugin without `done_at` are excluded under this filter.

`crewboss task tidy --stale-days 14 --dry-run` previews in-progress tasks older than 14 days. Without `--dry-run`, tidy moves them back to open and comments with the last update date. Tasks without `updated_at` are skipped and reported. Set `tasks.stale_after_days` in the config to omit the flag and install a daily 07:00 local tidy schedule with `crewboss routines install`.

## Memory

Short notes that crewboss adds to prompts, so agents remember things between runs. Each note has a scope:

| Scope | Added to |
|---|---|
| `global` | every prompt |
| `persona:<name>` | that persona's agent runs |
| `routine:<name>` | that routine's runs |
| `duty:<id>` | that duty's runs |
| `dot:<id>` | that dot's turns and the responsibilities it owns |
| `project:<id>` | routines and duties of that project |

```bash
crewboss memory add "Integration tests need the VPN" --scope persona:dev   # scope defaults to global
crewboss memory list [--scope S] [--limit N]
crewboss memory search "vpn tests" [--scope S]
crewboss memory rm <id>
```

The newest notes go first, up to `memory_max_bytes` per prompt (8 KB by default; 0 turns memory off). Search is full-text when your Node.js includes SQLite FTS5 (Node 22.23 and 24 do, 22.13 does not); otherwise it matches every word.

By default, `say` also saves each answer in the run's own scope: `persona:<name>` for agent runs and `routine:<name>` for routine runs. It includes the latest preceding question or blocked message as `Q: … A: …`; if there is no such message, it saves `A: …`. Persona answers appear in that persona's future prompts under `# Memory`, within the same `memory_max_bytes` limit. Disable this for one CLI reply with `--no-remember`, for one API or MCP call with `remember: false`, or globally with `"memory":{"remember_answers":false}`. The global setting defaults to `true`.

## Mods

A mod is an installed folder at `<root>/.crewboss/mods/<name>/` containing `crewboss-mod.json`. It can provide persona Markdown files, routine definitions and prompts, long running services, a static UI, or any combination of them. The manifest name must match the folder name. Mod, routine, and service names use lowercase letters, digits, `-` and `_`, starting with a letter.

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
  "routines": [
    {
      "name": "review",
      "enabled": true,
      "schedule": "Mon *-*-* 09:00:00",
      "size": "small",
      "prompt": "prompts/review.md",
      "collect": "node \"$CREWBOSS_MOD_DIR/scripts/collect.mjs\"",
      "timeout_minutes": 20,
      "project": "my-project",
      "assignee": "me"
    }
  ],
  "services": [
    { "name": "listen", "description": "Watch for replies", "command": ["node", "./listen.mjs"] }
  ],
  "ui": "web"
}
```

`personas` and `ui` are optional folders inside the mod; `ui` must contain `index.html`. Routine prompts, persona skills, and service command arguments starting with `./` stay inside the mod folder, including through symlinks. Other command arguments pass through unchanged. Service definitions accept only `name`, optional `description`, and a nonempty `command` argv. A mod persona's working `dir` is relative to the workspace root. Only the routines and services selected in the workspace config become active. Add this to `crewboss.json`:

```json
{
  "mods": {
    "office-3d": {
      "source": "https://example.com/office-3d.git",
      "commit": "0123456789abcdef",
      "routines": ["review"],
      "services": ["listen"]
    }
  },
  "ui": "mod:office-3d"
}
```

Merge these keys into your existing config, including its required `tiers`. The selected routine is named `office-3d-review` for `routines list`, `routines run`, scheduling, and the API. A collector runs from the workspace root and receives `CREWBOSS_MOD_DIR` pointing to the mod folder. Run `crewboss routines install` to install the selected service as `<unit_prefix>service-office-3d-listen`. On Linux it is a user service with automatic restart and no timer; on macOS it is a LaunchAgent kept alive from login. It receives `CREWBOSS_CONFIG` and `CREWBOSS_MOD_DIR`; reinstall after code changes to restart it. Deactivating a service and rerunning install stops and removes it. `routines uninstall` removes all managed services and schedules. The `ui: "mod:office-3d"` selector serves the mod's `web/` folder; a plain UI path still works.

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

The config records the source as typed and the full commit SHA. `mod install` recreates missing folders and checks out those pinned commits after a workspace clone. A dirty mod folder is left alone. Routines and services stay disabled on add: list the desired names in `mods.<name>.routines` or `mods.<name>.services`, then run `crewboss routines install`. Before removing a mod, remove its enabled routines and services and change any `ui: "mod:<name>"` selection. Config writes preserve other keys and their order, but normalize formatting to two-space indentation with a final newline. `crewboss.json` must be strict JSON; comments are not supported.

Review the displayed commands and code before confirming. Pinning protects a workspace from silently taking newer upstream changes; updating requires another review because mod prompts can affect agents and collectors run commands.

Only enable mods you trust: their persona and routine prompts are injected into agents, and their routine collectors run commands. Keep `.crewboss/` gitignored; commit the `mods` entry in `crewboss.json` to share which mods and routines the workspace uses.

## API and offices

```bash
crewboss serve [--port 4317] [--host 127.0.0.1] [--public-url URL] [--ui DIR] [--no-token]
```

`serve` prints its URL and whether a UI is served. On loopback (`127.0.0.1`, `::1` or `localhost`) without `--public-url`, the URL has no token and API requests do not require one. `$CREWBOSS_TOKEN`, when set, is still accepted as a Bearer token or cookie. With `--public-url` or a non-loopback host, every `/api/` request requires a token from `$CREWBOSS_TOKEN` or one generated on startup. Open the printed token URL once to set a 30-day `HttpOnly; SameSite=Strict` cookie and redirect to `/`; API clients can instead send `Authorization: Bearer <token>`. `--no-token` or `CREWBOSS_NO_TOKEN=1` disables token authentication even when exposed; anyone who can reach that URL can control agents, tasks and routines. Browser writes require `Content-Type: application/json` with an object body (up to 1 MB). Errors are JSON objects such as `{"error":"not found"}` with an appropriate HTTP status.

Set `"ui": "path/to/office"` in `crewboss.json`, relative to `root` (absolute paths work), or `"ui": "mod:<name>"` for an installed mod's UI. Use `--ui DIR` relative to the current directory to override it. The folder must exist and contain `index.html`. Static files are public and served with GET/HEAD only; unknown extensions, dotfiles, directories, traversal and symlinks outside the folder return 404. Without a UI, `GET /` returns `{"name":"crewboss","api":"/api/","ui":null}`. An office is any static HTML/CSS/JS application that calls these endpoints.

By default the server listens on 127.0.0.1. It checks `Host` and `Origin`; on loopback it accepts the listening address and `localhost:<port>`. To reach it from other devices, use `--host 0.0.0.0 --public-url http://192.168.1.10:4317`. A public URL is required for wildcard hosts and becomes the only accepted origin. Use an HTTPS public URL when behind an HTTPS reverse proxy. Host checks, foreign-Origin refusal, JSON-only writes and security headers apply with or without token authentication. Anyone with access to an exposed no-token URL can control agents, tasks and routines.

All endpoint paths below start at `/api`. List responses are JSON arrays; individual responses are JSON objects. `limit` is a positive integer capped at 500. Dates and timestamps are ISO strings unless noted. A task has `id`, `project`, `project_name`, `title`, `notes`, `status`, `priority`, `assignee`, `due` and comments; a run includes stored run fields plus `repo` and `task`.

| Method | Path | Query or JSON body | Response |
|---|---|---|---|
| GET | `/status` | — | `{tracker, routines, fullTextSearch}` |
| GET | `/projects` | — | Project array: `[{id, name}]`. |
| GET | `/tasks` | `project?`, `status?` (`open`, `in_progress`, `done`, `all`), `assignee?` | Task array with `project_name`; default excludes done tasks. Requires a task-capable tracker. |
| POST | `/tasks` | `{project, title, notes?, priority?, assignee?, due?}`; priority defaults to `medium`, due is `YYYY-MM-DD` or null | 201 `{id}`. |
| GET | `/tasks/:id` | — | Task object with `project_name`, or 404. |
| PATCH | `/tasks/:id` | One or more of `{title?, notes?, status?, priority?, assignee?, due?}` | Updated task with `project_name`. Status: `open`, `in_progress`, `done`; priority: `high`, `medium`, `low`. |
| POST | `/tasks/:id/comments` | `{body, author?}`; author defaults to `web` | 201 comment object. |
| GET | `/routines` | — | Array of `{name, mod, enabled, schedule, mode, dot, project, project_name, choice, running, last, next_run}` (`mod` is null for workspace routines). |
| GET | `/personas` | — | Array of `{name, mod, mode, size, dir, description}` like `crewboss personas list --json`; a persona that fails to load has an `error` field. |
| GET | `/dots` | — | Dot array. |
| POST | `/dots` | `{name, persona?, size?, mode?, brief_at?, rules?}` | 201 dot object (creates its home duty); 409 if name exists. |
| GET | `/dots/:id` | — | Activity view: dot with responsibilities (latest run, waiting question) and recent messages. |
| POST | `/dots/:id/pause` or `/dots/:id/resume` | `{}` | Updated dot with `paused_at`; 404 if missing. |
| PATCH | `/dots/:id` | One or more of `{name?, persona?, size?, mode?, brief_at?, rules?}` (`null` clears persona, size, brief_at, or rules) | Updated dot. |
| DELETE | `/dots/:id` | `with_duties?` query or `{with_duties?}` body | `{id, name, removed:true}`; 409 if active responsibilities exist without `with_duties`. |
| GET | `/dots/:id/messages` | `limit?` (1–500), `after?` (positive message ID) | Home conversation messages, oldest first; `after` returns only newer messages. |
| POST | `/dots/:id/messages` | `{text, author?}` (text nonempty, at most 10,000 characters; author at most 80 characters) | 201 incoming message; starts a detached dot turn immediately when active. |
| GET | `/duties` | `status?` (`active`, `paused`, `done`, `all`), `dot?` | Duty array. |
| GET | `/duty-runs` | `after?` (non-negative ID), `dot?` (name or ID), `limit?` (1–500, default 100), `changed_since?` (ISO datetime with timezone) | Duty rounds with duty and dot metadata, oldest first; without `after`, the latest matching rounds. Invalid values return 400. |
| POST | `/duties` | `{goal, title?, persona?, size?, mode?, project?, assignee?, dot?}` | 201 duty object. |
| GET | `/duties/:id` | — | Duty with its five recent runs and messages. |
| PATCH | `/duties/:id` | One or more of `{title?, goal?, persona?, size?, mode?, project?, assignee?, dot?}` (`null` clears persona, size, project, assignee, or dot) | Updated duty. |
| GET | `/duties/:id/messages` | `limit?` (1–500), `after?` (positive message ID) | Duty messages, oldest first; `after` returns only newer messages. |
| POST | `/duties/:id/messages` | `{text, author?}` (text nonempty, at most 10,000 characters; author at most 80 characters) | 201 incoming message; wakes the duty. |
| POST | `/duties/:id/pause` or `/duties/:id/resume` | `{}` | Updated duty. |
| DELETE | `/duties/:id` | `{}` | `{id, removed:true}`. |
| POST | `/duties/:id/run` | `{dry_run?}` | 202 detached run PID; 409 if locked. |
| POST | `/routines/:name/run` | `{}` | 202 `{started:true, routine, pid}`; 409 if locked. |
| GET | `/runs` | `kind?` (`agent` or `routine`), `name?`, `limit?` (default 50) | Run array, newest first; `task` is shortened to 300 characters. |
| GET | `/runs/:id` | — | Run with full `task`, `answer_path`, `answer`, `answer_truncated`, `prompt`, `log_tail`, `events`. Missing files return null. |
| POST | `/runs/:id/messages` | `{message}` (nonempty, at most 10,000 characters) | 201 reply event with `run_name` and `repo`; 409 if run finished. |
| GET | `/events` | `since?` (event ID, default 0), `run?` (run ID), `direction?` (`in` or `out`), `limit?` (default 100) | Event array with `run_name` and `repo`. |
| GET | `/presence` | — | Array of live `{session, label, state, cwd, started_at, updated_at, agent_count, agents, events}`. |
| GET | `/reports` | `source?`, `limit?` (default 50) | Report summaries with `tasks_total` and `tasks_done`, without findings. |
| GET | `/reports/:id` | — | Report with findings; each finding has `task_status`, plus report `tasks_total` and `tasks_done`. |
| GET | `/memory` | `scope?`, `q?` (search), `limit?` (default 50) | Memory note array. Scopes: `global`, `persona:<name>`, `project:<name>`, `routine:<name>`. |
| POST | `/memory` | `{text, scope?, author?}`; defaults `global` and `web` | 201 memory note. |
| DELETE | `/memory/:id` | `{}` | `{id, removed:true}`; 404 if missing. |

`POST /routines/:name/run` and `POST /duties/:id/run` start their respective CLI runs in the background.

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
| `tracker` | `{"type": "local"}` | Where tasks go: `local` (the database), `{"type": "file", "dir": "reports"}` (JSON and Markdown files) or a `command` plugin (see below). |
| `tasks` | unset | Optional `{"stale_after_days": 14}`; integer 1–365. Enables `task tidy` without a flag and a daily 07:00 local tidy schedule when routines are installed. |
| `quota` | `null` | `{"command": [...]}`: a plugin that can skip candidates. |
| `channel` | `null` | `{"command": [...], "options": {}, "timeout_seconds": 30}`: delivers duty messages. |
| `memory_max_bytes` | `8192` | Size limit of the memory section of each prompt; 0 turns it off. |
| `memory` | `{"remember_answers":true}` | Set `remember_answers` to `false` to stop `say` from saving answers by default. |
| `unit_prefix` | `crewboss-` | Prefix of the systemd unit and launchd agent names. |
| `routines` | `[]` | List of routines. |

Routine keys:

| Key | Meaning |
|---|---|
| `name` | Lowercase name. |
| `enabled` | `true` or `false`. |
| `schedule` | systemd `OnCalendar` expression, e.g. `Mon *-*-* 09:00:00` or `hourly` (on macOS, the subset described in [Routines](#routines)). |
| `size`, or `tool` + `model` (+ `effort`) | Which models may run it. |
| `prompt` | Markdown file inside the workspace. |
| `timeout_minutes` | 1 to 1440. |
| `project`, `assignee` | Where new tasks go and who gets them (any text your tracker understands). |
| `mode` | `read` (default) or `write`. |
| `collect`, `collect_timeout_minutes` | Shell command whose output the agent receives, and its time limit (default 10, less than `timeout_minutes`). |
| `allowed_tools` | Claude Code tools allowed without asking (`--allowedTools`, both modes). |
| `disallowed_tools` | Claude Code tools the agent may never use (`--disallowedTools`, both modes). |
| `options` | Free-form object for your own collectors; crewboss ignores it. |

## Plugins

Plugins let crewboss talk to your own systems. A plugin is any executable: crewboss runs it (without a shell, in the workspace), writes one JSON object to its stdin and reads one JSON object from its stdout. A non-zero exit, a timeout (`timeout_seconds`, 60 by default) or invalid JSON counts as an error, reported with the end of its stderr.

### Channel

An optional `channel` plugin delivers a duty's outgoing messages. It runs once for each pending message and returns an external `ref` that can be used with `duty say --ref`. Its default timeout is 30 seconds; failed deliveries stay pending and `tick` retries them, even when no duty is due.

```json
"channel": {"command": ["python3", "tools/channel.py"], "options": {"file": "duty-outbox.jsonl"}, "timeout_seconds": 30}
```

The contract is `stdin: {"op":"send","options":{...},"args":{"duty":{"id":"...","title":"..."},"dot":{"id":"...","name":"..."}|null,"kind":"message|question|error","text":"...","message_id":1}}` and `stdout: {"result":{"ref":"external-id"}}` (or `{"result":{"ref":null}}` / `{"error":"reason"}`). A minimal file channel is:

```python
import json, sys
request = json.load(sys.stdin)
with open(request["options"]["file"], "a", encoding="utf-8") as out:
    out.write(json.dumps(request["args"]) + "\n")
print(json.dumps({"result": {"ref": str(request["args"]["message_id"])}}))
```

The file is relative to the workspace root. A separate channel plugin can deliver the same payload elsewhere, route replies to a specific message through `duty say --ref`, and send plain text with no reply target to `crewboss dot say <default dot>`.

### Tracker

```json
"tracker": {"type": "command", "command": ["python3", "tools/my_tracker.py"], "options": {"url": "https://tasks.example.com"}}
```

crewboss runs the command once per operation:

```
stdin:  {"op": "<operation>", "options": {...your options...}, "args": {...}}
stdout: {"result": ...}   or   {"error": "message"}
```

| `op` | `args` | `result` |
|---|---|---|
| `open_tasks` | `{project}` | open tasks: `[{"id", "title", "assignee"}]` |
| `create_task` | `{project, title, notes, priority, assignee, due?}`; `due` is `YYYY-MM-DD` or `null` | the new task's id |
| `publish_report` | `{project, source, title, status, summary, body, findings}` | `null` |
| `list_projects` (optional) | `{}` | `[ {"id": "...", "name": "..."} ]`; older plugins may omit it and crewboss falls back to distinct task project IDs |
| `list_tasks` (optional) | `{project?, status?, assignee?, ids?}`; no `status` means not done, `"all"` means all | `[{"id", "title", "project", "notes", "status", "priority", "assignee", "due"?, "updated_at"?, "done_at"?, "comments"?}]`; timestamps are ISO 8601 with offset, `done_at` is null until done |
| `update_task` (optional) | `{id, changes: {title?, notes?, status?, priority?, assignee?, due?}}`; `due` is `YYYY-MM-DD` or `null` | the updated task, optionally with `updated_at` and `done_at` |
| `comment_task` (optional) | `{id, author, body}` | the comment, or `null` |

Routines need the first three. The optional ones are used by `crewboss task` and API clients; answer `{"error": "unsupported"}` for any you do not implement. Trackers without due date support may ignore `due`. Statuses are `open`, `in_progress` and `done`; priorities `high`, `medium` and `low`.
For `done_since`, crewboss requests all statuses and filters the results itself; a done task without `done_at` is excluded. `task tidy` needs `list_tasks`, `update_task`, and `comment_task`; tasks without `updated_at` are skipped.

Reports and run history are always kept in the local database too, whatever the tracker.

### Quota

```json
"quota": {"command": ["tools/check_quota.sh"]}
```

stdin `{"candidate": {"tool", "model", "effort"?, "paid"}}`, stdout `{"skip": null}` to allow it or `{"skip": "reason"}` to skip it. If the plugin fails, the candidate is skipped.

## Files crewboss writes

| Path | What |
|---|---|
| `.crewboss/crewboss.db` | SQLite database: tasks (local tracker), run history, run events, reports, memory. |
| `logs/crewboss/agents/<persona>/<date>/` | `prompt.txt`, `agent.log`, `answer.md`, `choice.json` of each agent run. |
| `logs/crewboss/routines/<routine>/<date>/` | `prompt.txt`, `agent.log`, `answer.md`, `collect.txt`, `status.json` of each routine run. |
| `reports/` | Tasks and reports, only with the `file` tracker. |

## Troubleshooting

- **Exit codes:** 0 success, 1 error, 2 wrong usage (or a tracker operation the plugin does not support). `crewboss --help` lists every command.
- **"Required binary 'claude' not found in PATH":** install the agent CLI, or make sure it is in the `PATH` of the shell (scheduled routines use the `PATH` you had when you ran `routines install`; run it again after fixing it).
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
