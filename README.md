# foreman

Run AI coding agents (Claude Code, Codex, agy, opencode) from the command line with personas, model tiers and fallback, and schedule routines that audit something and publish a report with findings to a task tracker.

- **Agents:** `foreman agent <persona> "<task>"` builds the prompt from a persona file, picks the cheapest usable model of a tier, falls back to the next one if it fails at startup, and keeps the prompt, log and answer of every run.
- **Routines:** scheduled jobs (systemd user timers) that collect data, ask an agent for a report, turn high and medium findings into deduplicated tasks, and publish exactly one report per run.
- **Pluggable:** the task tracker and the quota check are executables that speak JSON, written in any language. A built-in file tracker works out of the box.

Requires Node.js 22.13 or later (it uses the built-in `node:sqlite`). No dependencies.

## Install

```bash
npm install -g @pablotheblink/foreman
foreman --help
```

## Quick start

Create a workspace with a config, a persona and a routine prompt:

```bash
mkdir -p demo/agents/routines && cd demo
```

`foreman.json`:

```json
{
  "preamble": "Work only inside this repository.",
  "tiers": {
    "small":  [{"tool": "claude", "model": "haiku"}],
    "medium": [{"tool": "claude", "model": "sonnet"}],
    "large":  [{"tool": "claude", "model": "opus", "paid": true}]
  },
  "tracker": {"type": "file", "dir": "reports"},
  "routines": [
    {
      "name": "deps-audit",
      "enabled": true,
      "schedule": "Mon *-*-* 09:00:00",
      "size": "small",
      "prompt": "agents/routines/deps-audit.md",
      "collect": "npm outdated --json || true",
      "timeout_minutes": 20,
      "project": "demo",
      "assignee": "me"
    }
  ]
}
```

`agents/dev.md` (a persona: front matter plus instructions):

```markdown
---
name: dev
size: medium
dir: .
---
You are a careful developer. Make small, focused changes and list the tests you ran.
```

`agents/routines/deps-audit.md` (the routine prompt; the answer must end with a fenced JSON report):

````markdown
Review the outdated dependencies in the collected data. Write a short Markdown summary,
then end with:

```json
{"status": "ok" | "issues", "summary": "...",
 "findings": [{"severity": "high|medium|low", "title": "...", "evidence": "...", "proposal": "..."}]}
```
````

Try it:

```bash
foreman agent dev "Add a README section about testing" --dry-run   # shows the model and prompt, launches nothing
foreman agent dev "Add a README section about testing"             # runs claude in write mode
foreman routines list
foreman routines run deps-audit --dry-run   # runs in read mode, prints the report, writes nothing to the tracker
foreman routines run deps-audit             # publishes the report
foreman routines install                    # one systemd user timer per enabled routine
```

## Tasks

People and agents can work with the tasks of the configured tracker (`local` or a `command` plugin):

```bash
foreman task list [--project P] [--status open|in_progress|done|all] [--assignee A]   # default: tasks not done
foreman task show <id>
foreman task add <project> "<title>" [--notes N] [--priority high|medium|low] [--assignee A]
foreman task update <id> [--title T] [--notes N] [--status open|in_progress|done] [--priority P] [--assignee A]
foreman task done <id>
foreman task comment <id> "<text>" [--author A]   # author defaults to $USER
```

Every command accepts `--json`. Exit codes: 0 ok, 1 error, 2 usage error or an operation the tracker plugin does not support.

## Memory

Notes that foreman adds to prompts. Each note has a scope: `global`, `persona:<name>`, `project:<id>` or `routine:<name>`.

```bash
foreman memory add "Integration tests need the VPN" [--scope persona:dev] [--author A]   # scope defaults to global
foreman memory list [--scope S] [--limit N]
foreman memory search "vpn tests" [--scope S] [--limit N]
foreman memory rm <id>
```

An agent prompt gets the newest `global` and `persona:<name>` notes in a `# Memory` section before the task; a routine prompt gets `global`, `routine:<name>` and `project:<id>` notes. The section is capped at `memory_max_bytes` (8 KB by default, 0 turns it off) and left out when there are no notes. A routine can also save notes by adding `"memory": [{"scope": "routine:<name>" | "project:<id>", "text": "..."}]` to its JSON report; on `--dry-run` they are only printed.

Search uses SQLite FTS5 when the Node.js build includes it (Node 22.13 does not; Node 22.23 and 24 do); otherwise it matches every word with `LIKE`.

## Web UI

```bash
foreman serve [--port 4317] [--host 127.0.0.1]
```

It prints a URL with an access token; open it to sign in (the token is kept in an `HttpOnly`, `SameSite=Strict` cookie). The UI has a task board (create, edit, comment), the routines with their last run and a **Run now** button, the run history, the reports with their findings, and the memory (list, search, add, delete). Everything goes through a JSON API under `/api` on the same SQLite store; scripts can call it with `Authorization: Bearer <token>`.

The token is `$FOREMAN_TOKEN` if set, otherwise a new random one on each start. The server only answers requests whose `Host` is exactly the configured host and port, refuses other origins, and only accepts writes with `Content-Type: application/json`. It listens on 127.0.0.1 by default; with another `--host` it warns that it is reachable from the network. **Run now** starts `foreman routines run <name>` as a separate process and refuses to start a routine whose lock is held.

## Where things are stored

With the file tracker, tasks land in `reports/tasks.json` and each report in `reports/deps-audit/<YYYYmmdd-HHMM>.md` and `.json`. Without a `tracker` entry, tasks go to the local store instead. Either way, every agent and routine run, and every routine report with its findings, is kept in the local history at `.foreman/foreman.db` (SQLite). Run logs go to `logs/foreman/agents/<persona>/` and `logs/foreman/routines/<routine>/`. Add `.foreman/`, `logs/` and `reports/` to your `.gitignore`.

## Configuration

The config is read from `--config`, then `$FOREMAN_CONFIG`, then `./foreman.json`. Relative paths resolve against the config file's folder.

| Key | Default | Meaning |
|---|---|---|
| `tiers` | required | `small`, `medium` and `large`, each a list of `{tool, model, effort?, paid?}` from cheapest to most expensive. Tools: `claude`, `codex`, `agy`, `opencode`. |
| `personas_dir` | `agents` | Where `<persona>.md` files live. |
| `logs_dir` | `logs/foreman` | Run logs. |
| `preamble` | `""` | Text prepended to every prompt. |
| `write_instructions` | `""` | Added to routines that run in `write` mode. |
| `tracker` | `{"type": "local"}` | Where tasks go: `local` (the SQLite store), `{"type": "file", "dir": "reports"}` or `{"type": "command", "command": [...], "options": {...}}`. |
| `quota` | `null` | `{"command": [...]}`: a plugin that can skip candidates. |
| `unit_prefix` | `foreman-` | Prefix of the systemd units. |
| `memory_max_bytes` | `8192` | Size cap of the `# Memory` section of each prompt; 0 turns it off. |
| `routines` | `[]` | See below. |

A routine has `name`, `enabled`, `schedule` (systemd `OnCalendar`), `prompt`, `timeout_minutes`, `project`, `assignee`, and either `size` or `tool` + `model` (+ `effort`). Optional: `mode` (`read` or `write`), `collect` (shell command run in the root), `collect_timeout_minutes`, `allowed_tools` (claude only) and `options` (free-form, for your collectors).

Paid candidates are only used by `foreman agent --allow-paid`; routines never use them. `--model tool:model[@effort]` forces a candidate and disables fallback.

## Plugins

Plugins are executables run without a shell in the config folder. foreman writes one JSON object to stdin and reads one from stdout. A non-zero exit, a timeout (`timeout_seconds`, default 60) or invalid JSON is an error that includes the tail of stderr.

**Tracker** (`"tracker": {"type": "command", "command": ["python3", "tools/my_tracker.py"]}`), one process per operation:

```
stdin:  {"op": "<operation>", "options": {...}, "args": {...}}
stdout: {"result": ...}  or  {"error": "message"}
```

| `op` | `args` | `result` |
|---|---|---|
| `open_tasks` | `{project}` | `[{"id", "title", "assignee"}]`, open tasks only |
| `create_task` | `{project, title, notes, priority, assignee}` | the task id |
| `publish_report` | `{project, source, title, status, summary, body, findings}` | `null` |
| `list_tasks` (optional) | `{project?, status?, assignee?, ids?}`; no `status` means not done, `"all"` means every task | `[{"id", "title", "project", "notes", "status", "priority", "assignee", "comments"?}]` |
| `update_task` (optional) | `{id, changes: {title?, notes?, status?, priority?, assignee?}}` | the updated task |
| `comment_task` (optional) | `{id, author, body}` | the comment or `null` |

Routines only send `priority` `high` or `medium`; `foreman task add` may also send `low`. Statuses are `open`, `in_progress` and `done`. The optional operations are only used by `foreman task` (`show` calls `list_tasks` with `{"ids": [id], "status": "all"}`; `done` calls `update_task` with `{"status": "done"}`). A plugin that does not implement one answers `{"error": "unsupported"}`: foreman prints a warning and exits with 2.

**Quota** (`"quota": {"command": [...]}`): stdin `{"candidate": {"tool", "model", "effort"?, "paid"}}`, stdout `{"skip": null}` or `{"skip": "reason"}`.

## Development

```bash
npm test
```

Tests use `node:test` and never call a real CLI or the network.
