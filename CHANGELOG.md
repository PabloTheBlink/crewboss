# Changelog

All notable changes to this project are documented here. The format follows [Keep a Changelog](https://keepachangelog.com/en/1.1.0/) and the project uses [Semantic Versioning](https://semver.org/).

## [Unreleased]

### Added

- Task due dates (`YYYY-MM-DD` or null) in the local store, file and command trackers, task CLI and API. `task list --due-before` filters scheduled tasks; `task update --due none` clears a date. Migration 8 adds `tasks.due` to existing databases.
- A session identifies itself with no configuration: `foreman presence` without `--session` names the session `uds:$CLAUDE_CODE_MESSAGING_SOCKET` (the address `SendMessage` accepts), and `foreman agent` reports to that same address when there is no `--notify` or `FOREMAN_NOTIFY` (never inside an agent, where `FOREMAN_RUN_ID` is set; `--dry-run` shows where the notify came from). `--session` still wins. foreman removes `CLAUDE_CODE_MESSAGING_SOCKET` and `CLAUDE_CODE_MESSAGING_TOKEN` from the environment of every agent and routine process. Migration 7 adds `presence.label`, the name shown in the office, the HUD and `GET /api/presence` (`--label`, else `<cwd folder>·<short id>`, never the socket path). The README hooks example no longer has `--session`.
- The CEO in the 3D office: every main Claude Code session that directs agents, only while it exists. Migration 6 adds the `presence` table (`session`, `state` `busy|idle`, `cwd`, `updated_at`, `started_at`) and `runs.notify` (the session passed to `foreman agent --notify`). New command `foreman presence busy|idle|gone --session NAME [--cwd DIR]` for Claude Code hooks (`UserPromptSubmit`, `Stop`, `SessionEnd`): silent, always exits 0 (errors go to `<logs_dir>/presence.log`), does nothing when `FOREMAN_RUN_ID` is set (foreman's own agents are not CEOs), and without `--session` reads the hook JSON from stdin and names the session `claude-<first 8 characters of session_id>`. A presence that sends nothing for 15 minutes (idle) or 60 minutes (busy) is considered gone. `GET /api/presence` lists the live presences with the running agents that have them as `notify` and their latest events. The office has a glass executive office outside the right wall: a CEO in a jacket and tie per live presence (up to 3), seated and typing when busy, standing by the window when idle, labelled `directing N agents`; hovering a CEO (or its HUD line, above "Working now") rings its agents and clicking it opens a panel (`#ceo/<session>`) with its agents and events. See the `hooks` example in the README.
- A communication channel between agents and whoever launched them, the same for every runner (`claude`, `codex`, `opencode`, `agy`). Migration 5 adds `run_events` (`direction` `out` agent to launcher or `in` launcher to agent; `kind` `started|finished|blocked|question|note|reply`; `read_at` for `in`). foreman puts `FOREMAN_RUN_ID` and `FOREMAN_CONFIG` in the environment of every agent process. New commands: `foreman notify [--kind blocked|question|note]` and `foreman inbox [--json]` for agents (they need `FOREMAN_RUN_ID` or `--run`), `foreman events [--follow] [--since] [--run] [--all] [--limit] [--json]` and `foreman say <run id> "<message>"` for the launcher. `events --follow` polls every second, starts from now unless given `--since`, and exits 0 on SIGINT, SIGTERM or EPIPE, so a Claude Code session can watch it with Monitor. foreman records `started` and `finished` for every agent and routine run (not for `--dry-run` of an agent).
- Every agent and routine prompt gets a `# Communication` section (in the language of the preamble). `foreman agent --notify <session>` (or `FOREMAN_NOTIFY`) adds a line about `SendMessage` for `claude`. For `claude`, `--allowedTools` always includes `Bash(foreman notify:*)` and `Bash(foreman inbox:*)` (and `SendMessage,ListAgents` with `--notify`); a persona or routine that puts those two in `disallowed_tools` is a configuration error. The other runners note in `agent.log` when their sandbox or read-only mode may block the commands.
- Web: a run's panel shows its events in both directions and a field to message the agent; `GET /api/events?since=&run=&direction=&limit=`, `POST /api/runs/<id>/messages` and `events` in `GET /api/runs/<id>`.
- Optional `root` key in `foreman.json`: the workspace root, relative to the config file's folder or absolute. Personas, logs, routine prompts, persona skills, the `.foreman/` store, the `file` tracker, the working directory of collectors and plugins and the systemd/launchd units resolve against it. Without it nothing changes. A missing root or one that is not a folder is a config error; `foreman serve` keeps its previous config if a reload changes the root.
- `foreman serve` shows a 3D office (Three.js from jsDelivr) as its home page, with every feature of the former tabs in side panels, and a plain fallback without WebGL.
- API: `GET /api/runs/<id>` (task, prompt, `answer.md` and the end of `agent.log`), `repo` and `task` in `/api/runs`, `next_run` in `/api/routines`. Agent runs record their working directory (migration 4, `runs.work_dir`).
- Persona `mode: read|write` (default `write`) and `foreman agent --mode read|write` to override it.
- `disallowed_tools` for personas and routines, passed to Claude Code as `--disallowedTools`.
- `foreman agent --dry-run` prints the mode and the command it would launch.

### Changed

- The executive office is inside the room, in the back-right corner, closed by low glass partitions and with its own rug, so it is visible from "Whole office" and from the default view; the minimum room is 44 wide (the wall furniture keeps clear of the corner) and the zones start in front of it. "Whole office" no longer leaves a wide margin: `frameBox` centres the room in the free part of the view (the window minus the HUD) and backs off only as much as needed.
- `allowed_tools` is now passed to Claude Code in read mode too, not only in write mode.
- Runners other than `claude` note in `agent.log` that they ignored `allowed_tools` / `disallowed_tools`.
- The 3D office looks like a real office: tone-mapped lighting with soft shadows, generated textures (wood floor, painted walls with windows and light shafts, carpets, desk wood), detailed furniture (rounded desks, office chairs, monitors, keyboards, mugs, plants, floor lamps, zone dividers) and more human people (hair, face, arms, legs, shirt colour fixed per persona, vest for routines). The room grows with the zones, which are laid out in rows, and the camera frames the zones with people at load (HUD buttons "Busy zones" and "Whole office").
- Office, third pass: the zones are stable (one per repository in the loaded run history and per routine project, alphabetical, never removed while the page lives, desks never shrink), so nothing jumps when a run ends; "Whole office" fits floor and walls (`frameBox` projects the 8 corners and leaves the HUD and side panel clear) and is the view at load when nobody works; the whiteboard keeps its proportions and hangs below the top of the wall; each person has a single bubble (`dev #2 · repo`, time) that is lowered under, and never covers, the zone sign.
- In the office every run in progress is its own person: the same agent several times is `dev #1`, `dev #2`… (by order of start), with the same look and a different hair colour or accessory. Only `running` runs are drawn, sitting at a desk and typing with code scrolling on the screen; each has an always-visible name plate (`dev #2`) and a bubble over it with persona, repository and live elapsed time (mm:ss). Finished, dry and skipped runs are not people (finished runs are only in the Runs panel) and the desks stay empty when nobody works.
- Zone signs are physical plates on the back screen of each zone (readable up close; the name is fitted to the plate and the "N working" pill is sized to its measured text). The HUD is compact and can be folded with a button (the state is remembered in `localStorage`); "Working now" lists who works (click an entry to fly to that person and open their run). Labels keep a constant size on screen and hide when they overlap, are far or would sit under the HUD or the side panel; the detail of a person shows on hover. The room is sized to the zones (36 x 16 at least) with the wall furniture (calendar, whiteboard, cabinet, rack) laid out for that width, and the floor is narrow, muted wood planks. The page serves `/logic.js` (pure logic, tested) and `/favicon.svg` (the page icon) from the same origin; Three.js version and CSP are unchanged.

### Fixed

- The office HUD no longer prints "nullnull": `replaceChildren` turned its `null` children into text. Null, undefined and false children are now filtered in one place (`presentChildren`, also used by `el()`).
- systemd units and launchd agents no longer store the versioned path of Node (they stopped starting after updating Node with mise, nvm or Homebrew); they store a stable one instead: the `node` on the stored PATH that is the same file as the running Node or lives in a `shims` directory, or `/usr/bin/env node` otherwise.
- `foreman … | head -1` no longer fails with "Error: write EPIPE": a closed stdout makes foreman exit silently with code 0.

## [0.2.0] — 2026-11-23

foreman now works on its own, without connecting anything: tasks, run history, memory and a web UI live in a local SQLite database. External trackers keep working as before.

### Upgrade notes

- Node.js 22.13 or later is required (it was 20).
- The default tracker is now `local`. If you relied on the old default, add `"tracker": {"type": "file", "dir": "reports"}` to `foreman.json`.
- Add `.foreman/` to your workspace `.gitignore`: it holds the database.

### Added

- **Local store** in SQLite (`node:sqlite`, no dependencies) at `<root>/.foreman/foreman.db`. Schema changes are append-only migrations recorded in `meta.schema_version`; a database written by a newer foreman is refused. Three migrations in this release: tasks, runs, reports and findings (1); task comments and the PID of each run (2); memory (3).
- **`local` tracker** (the new default): tasks kept in the local store.
- **Run history**: every `foreman agent` and `foreman routines run`, including dry runs and skipped runs, is recorded with candidate, status, exit code, duration and log folder. Every routine report is stored with its findings and their task ids, even when publishing to an external tracker fails.
- **Task CLI**: `foreman task list|show|add|update|done|comment`, all with `--json`, on the `local` tracker or on a `command` plugin through three new optional operations, `list_tasks`, `update_task` and `comment_task`. A plugin answering `{"error": "unsupported"}` gives a warning and exit code 2.
- **Memory**: notes scoped to `global`, `persona:<name>`, `project:<id>` or `routine:<name>`, managed with `foreman memory add|list|search|rm` (with `--scope` and `--json`). A routine can save notes for itself or its project with an optional `memory` list in its JSON report (only printed on `--dry-run`). Agent and routine prompts get the newest notes of their scopes in a `# Memory` section capped by the new `memory_max_bytes` setting (8 KB by default; 0 turns it off). Search uses SQLite FTS5 when available and falls back to matching every word with `LIKE` (Node 22.13 ships SQLite without FTS5).
- **Web UI**: `foreman serve [--port 4317] [--host 127.0.0.1] [--public-url URL]` with a task board (create, edit, comment), routines with their last run and a "run now" button, the run history, reports with their findings, and memory (list, search, add, delete). It is a JSON API under `/api` plus static HTML, CSS and JavaScript served by `node:http`, with no build step. "Run now" starts `foreman routines run` as a separate process and answers 409 while the routine lock is held.
- **Web security**: a token is always required (`FOREMAN_TOKEN` or a random one printed in the URL, then kept for 30 days in an `HttpOnly`, `SameSite=Strict` cookie, `Secure` behind https; scripts can send it as a Bearer header). Only the expected `Host` headers are accepted (against DNS rebinding): on loopback, the listening address and `localhost`; with `--public-url`, only that address. Foreign origins are refused, writes must be JSON with its `Content-Type`, and strict security headers are sent. `--public-url` is required with `--host 0.0.0.0` or `::`, and any non-loopback host prints a warning.

- **macOS scheduling**: on macOS, `foreman routines install|uninstall` manages one launchd agent per routine (`~/Library/LaunchAgents/<prefix><name>.plist`), translating the `OnCalendar` schedule to launchd's calendar; schedules launchd cannot express are refused before anything changes. Linux keeps systemd timers.

### Changed

- Usage errors print only the error and "Run foreman --help for usage." instead of the whole help.

### Fixed

- Runs left `running` by a process that died are marked as errors ("process gone") the next time the store is opened.
- The `ExperimentalWarning` printed by `node:sqlite` on Node 22 and 24 is silenced; other warnings still show.

## [0.1.0] — 2026-11-23

First release of `@pablotheblink/foreman`, under the MIT license. The original Python implementation it was ported from has been removed from the repository.

### Postponed

- **Work task tracker:** a `command` plugin for the internal task manager used at work. Its API is read-only for tasks today (no way to create tasks or publish reports), so it is postponed; notes live outside this repository. Until then, use the built-in `file` tracker.

### Added

- `foreman agent <persona> "<task>"`: personas in Markdown with front matter (`name`, `size`, `skills`, `dir`, `allowed_tools`); prompt = `preamble` + persona + skills + task; `--size`, `--model tool:model[@effort]`, `--dir`, `--allow-paid`, `--dry-run`, `--attachment`. Each run keeps `prompt.txt`, `agent.log`, `answer.md` and `choice.json` under `<logs_dir>/agents/<persona>/`.
- Model tiers (`small`, `medium`, `large`) from cheapest to most expensive, with paid candidates excluded unless `--allow-paid`.
- Runners for `claude`, `codex`, `agy` and `opencode`, in `read` and `write` mode, always with stdin closed.
- Fallback within a tier when a candidate fails at startup (non-zero exit within 60 s, or 429, quota, `model_not_found`, "Free usage limit" in its log). A forced `--model` is never retried.
- `foreman routines list | run <name> [--dry-run] | install | uninstall`:
  - per-routine lock file (exclusive create with the PID, stale locks cleaned);
  - optional `collect` command with a timeout that kills its whole process group;
  - prompt with preamble, open tasks, collected data (inline, or attached above ~60 KB) and a mode instruction;
  - exactly one report per run, including `error` (with log, answer and collected tails) and `skipped` (lock held, no usable candidate, quota);
  - high and medium findings become tasks, deduplicated by (title, assignee) against open tasks;
  - systemd user `.service` and `.timer` per enabled routine, with a configurable `unit_prefix`.
- Built-in `file` tracker: tasks in `<dir>/tasks.json`, reports in `<dir>/<routine>/<YYYYmmdd-HHMM>.md` and `.json`.
- Executable plugins in any language (one JSON on stdin, one on stdout, timeout, stderr tail on errors): `command` tracker (`open_tasks`, `create_task`, `publish_report`) and `quota` (`{candidate}` → `{skip}`).
- README with an end-to-end example, and `package.json` ready to publish as `@pablotheblink/foreman`.

### Changed (compared with the original Python implementation)

- Ported from Python to Node.js (≥ 20, ES modules, no dependencies); tests with `node:test`.
- Plugins are executables speaking JSON instead of Python modules.
- The agent may only return `ok` or `issues`; `error` and `skipped` are set by foreman.
- A launch exception counts with its real duration, so a timeout after a long run is not retried as a startup failure.
- The attachment line is added to the prompt for every CLI (opencode also gets `-f`); before, other CLIs silently dropped it.
- `routines run --dry-run` always runs the agent in `read` mode.
- A routine sets either `size` or `tool` + `model`, never both; unknown keys are rejected, and collector settings go under `options`.
- Logs are split into `<logs_dir>/agents/` and `<logs_dir>/routines/`.
