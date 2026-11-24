# foreman

foreman runs AI coding agents from the command line (Claude Code, Codex, agy and opencode) and keeps track of what they did.

- **Agents:** describe a "persona" once in a Markdown file, then hand it tasks with `foreman agent dev "fix the failing test"`. foreman builds the prompt, picks the cheapest model that is available, retries with the next one if it fails to start, and keeps the prompt, the log and the answer of every run.
- **Routines:** scheduled jobs (for example "audit outdated dependencies every Monday") that collect data, ask an agent for a report, turn important findings into tasks without duplicates, and keep every report.
- **Everything included:** tasks, run history, a memory of notes that is added to prompts, and a web UI, all stored in a local SQLite file. No server, account or database to set up.
- **Pluggable:** to send tasks to your own task manager, or to skip models that ran out of quota, write a small program in any language that speaks JSON.

## Requirements

- **Node.js 22.13 or later.** Check with `node --version`.
- **At least one agent CLI**, installed and signed in: [Claude Code](https://docs.anthropic.com/en/docs/claude-code) (`claude`), Codex (`codex`), agy (`agy`) or opencode (`opencode`). foreman runs them for you; it does not replace them.
- **Linux (systemd) or macOS (launchd)**, only if you want foreman to schedule routines for you (`foreman routines install`). Anywhere else you can run routines by hand or from your own scheduler.

## Install

```bash
npm install -g @pablotheblink/foreman
foreman --help
```

## First steps

These steps take about five minutes and use Claude Code. Replace the models with the ones your CLI offers.

### 1. Create a workspace

A workspace is a folder with a `foreman.json` file. foreman reads it from the current folder (or from `--config PATH`, or from `$FOREMAN_CONFIG`), and every relative path in it is relative to that folder. Use the root of the repository you want agents to work on, or keep `foreman.json` elsewhere and point `root` at that folder.

```bash
cd ~/my-project
```

Create `foreman.json` with the models foreman may use, from cheapest to most expensive, in three sizes:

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

First see what foreman would do, without launching anything:

```bash
foreman agent dev "Add a section about running the tests to the README" --dry-run
```

It prints the chosen model, the mode, the path of the full prompt and the command it would run. Then run it for real:

```bash
foreman agent dev "Add a section about running the tests to the README"
```

The agent works in **write mode** (unless the persona says `mode: read`): it can edit files in its `dir`. When it finishes, foreman prints the path of its answer. Everything about the run is in `logs/foreman/agents/dev/<date>/`: `prompt.txt`, `agent.log`, `answer.md` and `choice.json`.

### 4. Look at the results

```bash
foreman serve
```

Open the link it prints (it contains an access token) to see the run history, tasks, reports and memory in your browser. Stop it with Ctrl+C.

### 5. Keep foreman's files out of git

foreman writes its database, logs and (with the file tracker) reports inside the workspace. Add them to `.gitignore`:

```
.foreman/
logs/
reports/
```

## Agents

```bash
foreman agent <persona> "<task>" [--size small|medium|large] [--mode read|write]
              [--model tool:model[@effort]] [--dir DIR] [--allow-paid] [--dry-run] [--attachment FILE]
              [--notify SESSION]
```

- `--size` overrides the persona's tier; `--mode` its mode; `--dir` its working folder.
- `--model claude:opus` (or `codex:gpt-5@high`) forces one candidate: no tier, no fallback.
- `--attachment FILE` gives the agent a file to read (its path is added to the prompt).

How the model is chosen: foreman walks the tier in order, skips paid candidates (unless `--allow-paid`) and those your quota plugin rejects, and launches the first one left. If it fails at startup (it exits with an error within 60 seconds, or its log mentions 429, quota, `model_not_found` or "Free usage limit"), the next candidate of the same tier is tried. It never moves to another tier.

The prompt is: your `preamble` (if any), the persona, its skill files, the relevant memory notes, the [communication](#talking-to-your-agents) section, and the task.

**Persona files** (`<personas_dir>/<name>.md`, `agents/` by default) start with front matter:

| Key | Meaning |
|---|---|
| `name` | Lowercase name (letters, digits, `-` and `_`); use the file name. |
| `size` | `small`, `medium` or `large`. |
| `dir` | Working folder, relative to the workspace (default `.`). |
| `skills` | Optional list of Markdown files (relative to the workspace) added to the prompt. |
| `mode` | `write` (default: the agent may edit files) or `read` (Claude Code runs in plan mode and does not edit). |
| `allowed_tools` | Optional list of Claude Code tools to allow without asking, e.g. `[Read, Edit, "Bash(npm test:*)"]`. Passed as `--allowedTools` in both modes. |
| `disallowed_tools` | Optional list of Claude Code tools the agent may never use, e.g. `[Edit, Write, NotebookEdit]`. Passed as `--disallowedTools` in both modes. |

`allowed_tools` and `disallowed_tools` only apply to `claude`; the other CLIs ignore them and note it in `agent.log`.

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

Agents are not black boxes: they can tell whoever launched them that they are stuck or have a question, and you can answer while they work. It is the same with every tool (`claude`, `codex`, `opencode`, `agy`) because it is plain terminal commands plus two environment variables foreman sets for the agent's process, `FOREMAN_RUN_ID` and `FOREMAN_CONFIG` (so the commands find their run and the config from inside any repository).

| Command | Who | What |
|---|---|---|
| `foreman notify [--kind blocked\|question\|note] "<message>"` | the agent | Tells you something. Fails with a clear message (exit 1) if there is no `FOREMAN_RUN_ID` and no `--run <id>`. |
| `foreman inbox [--json]` | the agent | Prints the messages you sent that it has not read yet and marks them read; prints nothing if there are none. |
| `foreman events [--follow] [--since ID] [--run ID] [--all] [--limit N] [--json]` | you | Lists what the agents sent, one line per event: `#<id> <hh:mm:ss> run <id> <persona>@<repo> <kind>: <message>`. With `--follow` it keeps listening (polling every second, starting from now unless you pass `--since`) and stops cleanly on Ctrl+C, SIGTERM or a closed pipe. `--all` also shows your own messages; `--json` prints one JSON object per line. |
| `foreman say <run id> "<message>"` | you | Sends a message to a running run (an error if it does not exist or has finished). |

foreman also records `started` (persona, repository and task) when a run begins and `finished` (status, exit code, duration, path of `answer.md`) when it ends, for agents and routines alike, so you hear about every run even if the agent never calls `notify`. A dry run of an agent launches nothing and records nothing.

Every prompt gets a `# Communication` section (in the language of your `preamble`) that tells the agent to use `foreman notify --kind blocked|question` when it is blocked or has a doubt that changes the result, to run `foreman inbox` between important steps and always before finishing (and treat what arrives as your instructions), and not to report routine progress. With `--notify <session>` (or `$FOREMAN_NOTIFY`, or, from a Claude Code session, its `uds:<socket>` address; see "The CEO in the office") and `claude`, the section also says the agent may write live to that Claude Code session with `SendMessage`, and `SendMessage` and `ListAgents` are added to `--allowedTools`.

Permissions: for `claude`, foreman always adds `Bash(foreman notify:*)` and `Bash(foreman inbox:*)` to `--allowedTools`; a persona or routine that lists either in `disallowed_tools` is a configuration error (a bare `Bash` there only produces a note in `agent.log`). The other tools have no such list: `codex` in its sandbox, and the read-only modes of `agy` and `opencode`, may refuse to run the commands (they write the foreman store), and foreman notes it in `agent.log`; the prompt asks the agent to say so in its answer if they fail. `foreman` must be on the agent's `PATH`.

**Recipe for a Claude Code session that launches agents.** Start the watcher once with the Monitor tool, so every new line is a notification:

```bash
foreman --config <your foreman.json> events --follow
```

Launch agents as usual (add `--notify <this session's name>` if you want them to be able to message you directly). When a line says an agent is blocked or has a question, answer it, and the agent picks the answer up at its next `foreman inbox`:

```bash
foreman --config <your foreman.json> say <run id> "use the staging database"
```

The web UI shows the same thing: a run's panel lists its events in both directions and has a field to message the agent while it runs.

## The CEO in the office

The 3D office draws the **CEO**: every main Claude Code session that is directing agents in your workspace, and only while it really exists. With nobody present the executive office (a glass-walled corner at the back right of the room, with its own red rug and a big desk) is empty. A session is present when Claude Code hooks tell foreman so:

```bash
foreman presence busy|idle|gone [--session <name>] [--label <text>] [--cwd <dir>]
```

- `busy` (a prompt was submitted): the CEO sits at the big desk, typing, and looks out over the office. `idle` (Claude stopped): the CEO stands by the glass, still. `gone` (the session ended) removes the presence.
- A presence that sends nothing for 15 minutes (idle) or 60 minutes (busy) is considered gone, so a session that dies without `SessionEnd` disappears by itself.
- `presence` is made to hang from hooks: it is fast, silent and **always exits 0**. Errors only go to `<logs_dir>/presence.log` (or `presence.log` in the system temp folder if the config cannot be read).
- Inside a foreman agent (`FOREMAN_RUN_ID` is set) it does nothing: agents are Claude sessions too, but they are not CEOs.

**Identity, with nothing to configure.** Every Claude Code session has `CLAUDE_CODE_MESSAGING_SOCKET` in its environment (for example `/tmp/cc-socks/61164.sock`), inherited by its hooks and by the commands it runs. With the prefix `uds:`, that address (`uds:/tmp/cc-socks/61164.sock`) is the one `SendMessage` accepts as a destination, and foreman uses it as the name of the session:

- `presence` names the session `--session`, else `uds:<$CLAUDE_CODE_MESSAGING_SOCKET>`, else (no socket) `claude-<first 8 characters of session_id>` read from the hook JSON on stdin (stdin is only read in that last case).
- `foreman agent` reports to `--notify`, else `$FOREMAN_NOTIFY`, else `uds:<$CLAUDE_CODE_MESSAGING_SOCKET>`. So the agents a session launches are linked to its CEO without a flag, and a `claude` agent can write back with `SendMessage` (`to: "uds:/tmp/cc-socks/61164.sock"`). Inside an agent (`FOREMAN_RUN_ID` set) the socket is never used as the default: it would not be the launcher's. `agent --dry-run` prints `Notify: <session> (from <where>)`.
- foreman removes `CLAUDE_CODE_MESSAGING_SOCKET` and `CLAUDE_CODE_MESSAGING_TOKEN` from the environment of every agent and routine process, whatever the runner: an agent's own Claude session creates its own.
- The agents a CEO directs are the running agents whose `--notify` equals its session (stored in `runs.notify`), so with the socket both sides agree by themselves. If you pass `--session` by hand, give `foreman agent --notify` the same name.

**Name shown.** The office, the HUD and the API show a `label`, never the socket path: `--label <text>` if given, else the name of the folder of the session's `cwd` plus a short suffix of its identity (`Workspace·61164`). A session you named yourself with `--session` shows that name. The label is stored in `presence.label` (migration 7).

The CEO's label says `directing N agents`. Hover a CEO to ring its agents on the floor (and see them listed); click it for a panel with its agents and their latest events. The HUD lists one line per live CEO above "Working now" (click to fly to it). `GET /api/presence` gives the same data: `[{session, label, state, cwd, started_at, updated_at, agent_count, agents, events}]`.

To switch it on, add the hooks to the `.claude/settings.json` of your workspace (foreman never edits it for you). No `--session`: each session gets its own CEO, identified by itself:

```json
{
  "hooks": {
    "UserPromptSubmit": [
      { "hooks": [{ "type": "command", "command": "foreman --config /path/to/foreman.json presence busy" }] }
    ],
    "Stop": [
      { "hooks": [{ "type": "command", "command": "foreman --config /path/to/foreman.json presence idle" }] }
    ],
    "SessionEnd": [
      { "hooks": [{ "type": "command", "command": "foreman --config /path/to/foreman.json presence gone" }] }
    ]
  }
}
```

## Routines

A routine asks an agent to review something on a schedule and report back. Add it to `foreman.json`:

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
      "assignee": "me"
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
 "findings": [{"severity": "high, medium or low", "title": "...", "evidence": "...", "proposal": "..."}],
 "memory": [{"scope": "routine:deps-audit", "text": "something worth remembering next time"}]}
```
````

`memory` is optional, and may only use `routine:<name>` or `project:<project>` scopes.

```bash
foreman routines list                       # every routine with its last run
foreman routines run deps-audit --dry-run   # runs collector and agent (read mode), prints the report, publishes nothing
foreman routines run deps-audit             # runs it and publishes the report
foreman routines install                    # schedules every enabled routine (systemd or launchd)
foreman routines uninstall                  # removes the schedules
```

What a run does:

1. Takes a lock, so the same routine never runs twice at once.
2. Picks a model like `foreman agent` does, but never a paid one. A routine may set `tool` and `model` instead of `size`.
3. Runs `collect` (if set) in the workspace and gives its output to the agent; output above about 60 KB is passed as a file.
4. Builds the prompt: preamble, routine prompt, the project's open tasks (so the agent does not report them again), memory notes, collected data, and an instruction: read-only, or, with `"mode": "write"`, allowed to fix things (`write_instructions` is added). `--dry-run` always uses read mode.
5. Turns `high` and `medium` findings into tasks for the routine's `project` and `assignee`, unless an open task with the same title and assignee already exists.
6. Publishes **exactly one report** per run, also when something fails (`error`, with the end of the logs) or nothing could run (`skipped`).

Logs of each run are in `logs/foreman/routines/<name>/<date>/`.

`routines install` schedules the enabled routines and removes the schedules of disabled or deleted ones. Run it again after changing `routines`:

- **Linux:** a systemd user timer per routine (`~/.config/systemd/user/foreman-<name>.service` and `.timer`), with `schedule` as `OnCalendar`.
- **macOS:** a launchd agent per routine (`~/Library/LaunchAgents/foreman-<name>.plist`). `schedule` is translated to launchd's calendar: shorthands (`hourly`, `daily`, `weekly`, `monthly`, `yearly`) and forms like `Mon *-*-* 09:00:00`, `Mon..Fri 08:30`, `Sat,Sun 10:00`, `*-*-* 00/4:00:00` or `*-*-01 06:00` work; a specific year, seconds other than `00`, every minute, or weekdays combined with specific days do not, and `install` says so before changing anything. A run missed while the Mac was asleep starts when it wakes up.

The scheduled job runs with the `PATH` you had when you ran `install`, so the agent CLIs must be found there.

## Tasks

Tasks are kept by the configured tracker: the local database by default.

```bash
foreman task list [--project P] [--status open|in_progress|done|all] [--assignee A] [--due-before YYYY-MM-DD]   # default: not done
foreman task show <id>
foreman task add <project> "<title>" [--notes N] [--priority high|medium|low] [--assignee A] [--due YYYY-MM-DD]
foreman task update <id> [--title T] [--notes N] [--status open|in_progress|done] [--priority P] [--assignee A] [--due YYYY-MM-DD|none]
foreman task done <id>
foreman task comment <id> "<text>" [--author A]   # author defaults to $USER
```

Agents can use these commands too: add `--json` for machine-readable output. Tasks have a `due` date (`YYYY-MM-DD`) or `null`; `--due none` clears it. `--due-before` includes tasks with a due date on or before that day.

## Memory

Short notes that foreman adds to prompts, so agents remember things between runs. Each note has a scope:

| Scope | Added to |
|---|---|
| `global` | every prompt |
| `persona:<name>` | that persona's agent runs |
| `routine:<name>` | that routine's runs |
| `project:<id>` | routines of that project |

```bash
foreman memory add "Integration tests need the VPN" --scope persona:dev   # scope defaults to global
foreman memory list [--scope S] [--limit N]
foreman memory search "vpn tests" [--scope S]
foreman memory rm <id>
```

The newest notes go first, up to `memory_max_bytes` per prompt (8 KB by default; 0 turns memory off). Search is full-text when your Node.js includes SQLite FTS5 (Node 22.23 and 24 do, 22.13 does not); otherwise it matches every word.

## Web UI

```bash
foreman serve [--port 4317] [--host 127.0.0.1] [--public-url URL]
```

It prints a link with an access token. Open it once: the token is stored in a cookie for 30 days and removed from the address. The page is a 3D office (Three.js 0.160.0, loaded by the browser from cdn.jsdelivr.net): one zone with desks per project or repository, agent and routine runs as people at the desks (working, done, issues or error), tasks as post-its on a whiteboard, routines on a wall calendar under a clock, reports in a filing cabinet, the run history in a server rack and the memory on a bookshelf. Clicking an object, or the menu in the corner, opens a side panel with everything: the task board (create, edit, mark done, comment), routines with their next and last run and a **Run now** button, the run history with each run's task, prompt, `answer.md`, the end of `agent.log` and its events (with a field to message the agent while it runs), reports with their findings, and the memory (list, search, add, delete). It refreshes every 5 seconds. Without WebGL, or if the 3D library cannot load, the same panels are shown as a plain page.

Security:

- The token is `$FOREMAN_TOKEN` if set, otherwise a new random one every time the server starts. Every API request needs it (scripts can send `Authorization: Bearer <token>`).
- By default it listens on 127.0.0.1 and accepts `127.0.0.1:<port>` and `localhost:<port>` as addresses. Requests with another `Host` or `Origin` are refused, which protects against other websites in your browser.
- To reach it from other devices, listen on all interfaces and say which address people will open:

  ```bash
  foreman serve --host 0.0.0.0 --public-url http://192.168.1.10:4317
  ```

  `--public-url` is required with `--host 0.0.0.0` or `::`, and then only that address is accepted. Behind a reverse proxy with HTTPS, use its address (`--public-url https://foreman.example.com`). foreman warns whenever it listens beyond your own machine: anyone with the token can change tasks and run routines.

**Run now** starts `foreman routines run <name>` in the background and refuses while the routine is already running.

## Configuration reference

`foreman.json`:

| Key | Default | Meaning |
|---|---|---|
| `tiers` | required | `small`, `medium` and `large`: lists of candidates `{tool, model, effort?, paid?}` from cheapest to most expensive. `tool` is `claude`, `codex`, `agy` or `opencode`. |
| `root` | the config file's folder | Workspace root, relative to the config file's folder or absolute; it must be an existing folder. Every other relative path (personas, logs, prompts, skills, `.foreman/`, `reports/`) and the working directory of collectors, plugins and scheduled routines resolve against it. `foreman serve` needs a restart to pick up a new `root`. |
| `personas_dir` | `agents` | Folder of persona files. |
| `logs_dir` | `logs/foreman` | Folder of run logs. |
| `preamble` | `""` | Text added at the start of every prompt (rules of your workspace). |
| `write_instructions` | `""` | Added to routines that run in write mode. |
| `tracker` | `{"type": "local"}` | Where tasks go: `local` (the database), `{"type": "file", "dir": "reports"}` (JSON and Markdown files) or a `command` plugin (see below). |
| `quota` | `null` | `{"command": [...]}`: a plugin that can skip candidates. |
| `memory_max_bytes` | `8192` | Size limit of the memory section of each prompt; 0 turns it off. |
| `unit_prefix` | `foreman-` | Prefix of the systemd unit and launchd agent names. |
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
| `options` | Free-form object for your own collectors; foreman ignores it. |

## Plugins

Plugins let foreman talk to your own systems. A plugin is any executable: foreman runs it (without a shell, in the workspace), writes one JSON object to its stdin and reads one JSON object from its stdout. A non-zero exit, a timeout (`timeout_seconds`, 60 by default) or invalid JSON counts as an error, reported with the end of its stderr.

### Tracker

```json
"tracker": {"type": "command", "command": ["python3", "tools/my_tracker.py"], "options": {"url": "https://tasks.example.com"}}
```

foreman runs the command once per operation:

```
stdin:  {"op": "<operation>", "options": {...your options...}, "args": {...}}
stdout: {"result": ...}   or   {"error": "message"}
```

| `op` | `args` | `result` |
|---|---|---|
| `open_tasks` | `{project}` | open tasks: `[{"id", "title", "assignee"}]` |
| `create_task` | `{project, title, notes, priority, assignee, due?}`; `due` is `YYYY-MM-DD` or `null` | the new task's id |
| `publish_report` | `{project, source, title, status, summary, body, findings}` | `null` |
| `list_tasks` (optional) | `{project?, status?, assignee?, ids?}`; no `status` means not done, `"all"` means all | `[{"id", "title", "project", "notes", "status", "priority", "assignee", "due"?, "comments"?}]` |
| `update_task` (optional) | `{id, changes: {title?, notes?, status?, priority?, assignee?, due?}}`; `due` is `YYYY-MM-DD` or `null` | the updated task |
| `comment_task` (optional) | `{id, author, body}` | the comment, or `null` |

Routines need the first three. The optional ones are used by `foreman task` and the web UI; answer `{"error": "unsupported"}` for any you do not implement. Trackers without due date support may ignore `due`. Statuses are `open`, `in_progress` and `done`; priorities `high`, `medium` and `low`.

Reports and run history are always kept in the local database too, whatever the tracker.

### Quota

```json
"quota": {"command": ["tools/check_quota.sh"]}
```

stdin `{"candidate": {"tool", "model", "effort"?, "paid"}}`, stdout `{"skip": null}` to allow it or `{"skip": "reason"}` to skip it. If the plugin fails, the candidate is skipped.

## Files foreman writes

| Path | What |
|---|---|
| `.foreman/foreman.db` | SQLite database: tasks (local tracker), run history, run events, reports, memory. |
| `logs/foreman/agents/<persona>/<date>/` | `prompt.txt`, `agent.log`, `answer.md`, `choice.json` of each agent run. |
| `logs/foreman/routines/<routine>/<date>/` | `prompt.txt`, `agent.log`, `answer.md`, `collect.txt`, `status.json` of each routine run. |
| `reports/` | Tasks and reports, only with the `file` tracker. |

## Troubleshooting

- **Exit codes:** 0 success, 1 error, 2 wrong usage (or a tracker operation the plugin does not support). `foreman --help` lists every command.
- **"Required binary 'claude' not found in PATH":** install the agent CLI, or make sure it is in the `PATH` of the shell (scheduled routines use the `PATH` you had when you ran `routines install`; run it again after fixing it).
- **The web UI says "Not signed in":** open the full link printed by `foreman serve`; the token changes on every start unless you set `FOREMAN_TOKEN`.
- **"database schema version N is newer than this foreman supports":** the workspace was used by a newer foreman. Upgrade with `npm install -g @pablotheblink/foreman`.

## Development

```bash
git clone https://github.com/PabloTheBlink/foreman.git
cd foreman
npm test
```

No dependencies to install. Tests use `node:test`; they never run a real agent CLI and only use the network on 127.0.0.1 (to test the web server).

## License

MIT
