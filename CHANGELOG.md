# Changelog

All notable changes to this project are documented here. The format follows [Keep a Changelog](https://keepachangelog.com/en/1.1.0/) and the project uses [Semantic Versioning](https://semver.org/).

## [Unreleased]

### Added

- Dots can be paused and resumed (migration 20) through CLI, HTTP, and MCP. A paused dot retains messages and wake reasons while ticks skip its rounds, briefs, and watches; individually paused duties keep their status.
- Dot views expose `paused_at` while `status` continues to show the latest home round summary.
- Tier candidates accept `network: true` to enable network access for Codex write-mode runs; it defaults to `false` and has no effect in read mode or with other runners.
- Duty and dot rounds keep a rolling conversation digest on each duty (migration 19) and warn when scoped memory notes exceed the prompt limit.
- Duty round feed across CLI (`duty runs`), HTTP (`GET /api/duty-runs`) and MCP (`duty_runs`), with dot filtering, ID cursor and started/finished time polling.
- Routines can name a dot to receive their requested notifications and high or critical findings after a run.

### Cambiado

- La home duty del dot programa un heartbeat a los 180 minutos cuando `next_check_in_minutes` falta o es `null`. En ese turno, si no hay mensajes sin leer, motivos de despertar ni resumen diario, revisa responsabilidades y objetivos, mueve algo útil y comunica brevemente qué hace. El dot comunica cada resultado concreto de sus responsabilidades en una sola frase, agrupa varios cambios y envía como máximo un mensaje proactivo por ronda.

### Añadido

- Watches de dots (migración 17): comandos de solo lectura con línea base, detección de cambios, diff compacto, intervalos configurables, aviso tras tres errores, pausa y ejecución manual. CLI, MCP y API HTTP permiten gestionarlos. El marco del dot incluye los watches y la regla de anticipar vencimientos dentro de unas 48 horas.

### Corregido

- Las unidades systemd de servicios conservan las rondas desacopladas de duties y dots al reiniciarse.
- Las rondas de duties y dots interrumpidas se marcan como error al desaparecer su proceso, sin bloquear turnos futuros.
- La unidad systemd de `tick` usa `KillMode=process` para que las ejecuciones desacopladas de duties y dots sobrevivan al fin del proceso oneshot.
- Las rondas de duties y dots conservan los mensajes válidos si el agente devuelve hallazgos como texto o entradas inválidas: convierten el texto a hallazgos de severidad baja, descartan entradas no válidas y registran avisos en `agent.log`. Las notificaciones de error al usuario usan un texto breve sin detalles técnicos; las rutinas mantienen su validación estricta.

### Changed

- Duty and dot prompts use compact previous runs, the last 10 conversation messages within 4 KB, and report summaries of at most 600 characters.
- Dot and duty prompts require messages of at most 200 characters, 1–2 sentences, no lists, and at most one number unless asked. Daily briefs follow the same limit; outgoing messages over 300 characters are logged without truncation.
- Dot responsibilities now store `messages` as private `update` notes (migration 15). Each note wakes the dot, which reads unread notes and decides whether to send one short user message; the daily brief also reads them. Questions and errors still go directly through the channel.

### Added

- Dot home prompts and responsibilities without a persona list available specialist agents and guide delegation to them.
- Dot thread views now expose the latest finished home status, its timestamp, and the latest home message ID. Home prompts include a compact directory of other dots with guidance for looking up or messaging one when needed. JSON events include their run launcher and owning dot, where applicable.
- Duty and dot conversations now store optional message authors (migration 18), show them in prompts, and support message cursors through CLI, MCP, and HTTP.
- `crewboss personas list [--json]` and `GET /api/personas`: sorted persona summaries (`name`, `mod`, `mode`, `size`, `dir`, `description`) so clients can offer and validate personas; a persona that fails to load is listed with an `error` instead of stopping the listing.
- Dots (migration 13): personal assistants built on top of duties with a dedicated home conversation duty (`duties.role`, `duties.dot_id`), immediate detached replies on `dot say` / `duty say` to a home duty, non-blocking home-duty dispatch in `tick`, per-dot rules injected above generic approval guidance, persona inheritance and `dot:<id>` memory scope, daily briefs (`brief_at` / `last_brief_on`), idle read-only help with optional `next_check_in_minutes`, activity view (`dot show`), CLI (`dot add|list|show|update|rm|say` and `duty add|list|update --dot`), MCP (`dot_add`, `dot_list`, `dot_show`, `dot_update`, `dot_remove`, `dot_say`), and HTTP API (`/api/dots`, `/api/dots/:id`, `/api/dots/:id/messages`).
- `duty update` across the store (`updateDuty`), CLI (`duty update <id>` with `--no-persona`, `--no-size`, `--no-project`, and `--no-assignee`), MCP (`duty_update`), and HTTP API (`PATCH /api/duties/:id`), reusing duty validation and persona checks.
- Opt-in mod services with validated argv commands, command review, and managed long running systemd or launchd units.
- Duty conversations and approvals (migration 12): incoming and outgoing messages, question-based waiting, replies that wake or reopen duties, CLI/MCP/HTTP read and reply operations, and an optional channel plugin with delivery refs and retries.
- `events` now shows by default only the runs launched from the calling session (its `uds:<socket>` address, never inside an agent), so two Claude Code sessions no longer see each other's events. New `--session ADDR` and `--all-sessions` options; an explicit `--run` skips the default filter.
- Ongoing duties with a local goal and run history (migration 11), scoped memory, due checks via a five-minute tick unit, CLI, MCP tools, and HTTP endpoints.
- Duty creation validates the persona in CLI, MCP, and HTTP; an explicit duty size overrides the persona size, while an omitted size inherits it. Human `duty show` includes settings, scheduling, recent runs, and messages.
- Optional persona `preflight` rule files for write-mode agents, plus run status in API and MCP showing whether pre-flight was required and whether the agent sent a `PLAN:` note (migration 10).
- `say` now remembers answers by default in the run's persona or routine scope, including the latest question or blocked message when present. CLI `--no-remember`, API/MCP `remember: false`, and `memory.remember_answers: false` opt out. Say results report `remembered` and the memory ID when saved; memory write failures warn without failing delivery.

### Changed

- Channel plugin `send` arguments now include `"dot": {"id", "name"} | null` alongside `"duty": {"id", "title"}` so outgoing messages from dots and their responsibilities are labelled with their owning dot.
- Duty prompt guidance is now proactive: duties send one short update after any run where they did something or learned something new (staying silent only when nothing happened) and honor user reporting preferences stored as `PREFERENCE:` memory notes. Approval questions are narrowed to unapproved actions that leave the user's own systems or cannot be undone (sending to third parties or posting externally, spending money, deleting data). The JSON example now uses `next_check_in_minutes: 180` and instructs duties to pick the shortest interval for useful progress, saving long waits for slow external blockers.

## [0.3.0] — 2026-11-28

### Added

- `crewboss serve` no longer requires a token on loopback without `--public-url`; `--no-token` and `CREWBOSS_NO_TOKEN=1` disable token authentication for trusted exposed networks, with a startup warning.

- Project names for trackers: `list_projects`, `/api/projects`, MCP `projects_list`, and `crewboss task projects`; task and routine listings include `project_name` with a safe ID fallback.

- Task timestamps (`updated_at`, `done_at`) with migration 9; `done_since` filtering in the store, CLI, API, and MCP; and `task tidy` with configurable stale days, dry run, and a daily 07:00 local systemd or launchd schedule.

- Agent selection explains skipped tier candidates in dry-run output and run stderr, records them in `choice.json`, and reports startup failover attempts.
- `crewboss mod search [query] [--json] [--limit N]` discovers GitHub repositories with the `crewboss-mod` topic, marks installed sources, and supports `GITHUB_TOKEN`.
- Git-backed `crewboss mod add|list|update|remove|install` with commit pinning, manifest and command review, confirmation, dirty checkout protection, and atomic config updates.
- Installed mod loading from `<root>/.crewboss/mods/<name>/crewboss-mod.json`: mod personas, opt-in routines with qualified names, collector access to `CREWBOSS_MOD_DIR`, and static UI selection with `ui: "mod:<name>"`. Persona and routine listings expose their mod.
- GitHub Actions CI on Linux and macOS with Node 22 and 24, package contents validation, and tagged npm releases with provenance.
- `crewboss mcp` serves MCP over stdio with tools for detached agent and routine runs, run history, events, messages, tasks, memory, and personas. `agent --run-id ID` atomically claims a run reserved by the MCP server, so `agent_start` returns a stable ID immediately.
- `crewboss init [--dir DIR] [--force] [--json]` detects installed agent CLIs and available models, then creates a validated three-tier config, a `dev` persona and workspace ignore entries. It leaves existing config and persona files untouched unless `--force` is given.
- Task due dates (`YYYY-MM-DD` or null) in the local store, file and command trackers, task CLI and API. `task list --due-before` filters scheduled tasks; `task update --due none` clears a date. Migration 8 adds `tasks.due` to existing databases.
- A session identifies itself with no configuration: `crewboss presence` without `--session` names the session `uds:$CLAUDE_CODE_MESSAGING_SOCKET` (the address `SendMessage` accepts), and `crewboss agent` reports to that same address when there is no `--notify` or `CREWBOSS_NOTIFY` (never inside an agent, where `CREWBOSS_RUN_ID` is set; `--dry-run` shows where the notify came from). `--session` still wins. crewboss removes `CLAUDE_CODE_MESSAGING_SOCKET` and `CLAUDE_CODE_MESSAGING_TOKEN` from the environment of every agent and routine process. Migration 7 adds `presence.label`, the label returned by `GET /api/presence` (`--label`, else `<cwd folder>·<short id>`, never the socket path). The README hooks example no longer has `--session`.
- Main session presence: migration 6 adds `presence` and `runs.notify`; `crewboss presence busy|idle|gone` supports Claude Code hooks, expires stale sessions, and `GET /api/presence` returns live sessions with their running agents and events.
- A communication channel between agents and whoever launched them, the same for every runner (`claude`, `codex`, `opencode`, `agy`). Migration 5 adds `run_events` (`direction` `out` agent to launcher or `in` launcher to agent; `kind` `started|finished|blocked|question|note|reply`; `read_at` for `in`). crewboss puts `CREWBOSS_RUN_ID` and `CREWBOSS_CONFIG` in the environment of every agent process. New commands: `crewboss notify [--kind blocked|question|note]` and `crewboss inbox [--json]` for agents (they need `CREWBOSS_RUN_ID` or `--run`), `crewboss events [--follow] [--since] [--run] [--all] [--limit] [--json]` and `crewboss say <run id> "<message>"` for the launcher. `events --follow` polls every second, starts from now unless given `--since`, and exits 0 on SIGINT, SIGTERM or EPIPE, so a Claude Code session can watch it with Monitor. crewboss records `started` and `finished` for every agent and routine run (not for `--dry-run` of an agent).
- Every agent and routine prompt gets a `# Communication` section (in the language of the preamble). `crewboss agent --notify <session>` (or `CREWBOSS_NOTIFY`) adds a line about `SendMessage` for `claude`. For `claude`, `--allowedTools` always includes `Bash(crewboss notify:*)` and `Bash(crewboss inbox:*)` (and `SendMessage,ListAgents` with `--notify`); a persona or routine that puts those two in `disallowed_tools` is a configuration error. The other runners note in `agent.log` when their sandbox or read-only mode may block the commands.
- API: `GET /api/events?since=&run=&direction=&limit=`, `POST /api/runs/<id>/messages` and `events` in `GET /api/runs/<id>` support messages between agents and their launchers.
- Optional `root` key in `crewboss.json`: the workspace root, relative to the config file's folder or absolute. Personas, logs, routine prompts, persona skills, the `.crewboss/` store, the `file` tracker, the working directory of collectors and plugins and the systemd/launchd units resolve against it. Without it nothing changes. A missing root or one that is not a folder is a config error; `crewboss serve` keeps its previous config if a reload changes the root.
- API: `GET /api/runs/<id>` (task, prompt, `answer.md` and the end of `agent.log`), `repo` and `task` in `/api/runs`, `next_run` in `/api/routines`. Agent runs record their working directory (migration 4, `runs.work_dir`).
- Persona `mode: read|write` (default `write`) and `crewboss agent --mode read|write` to override it.
- `disallowed_tools` for personas and routines, passed to Claude Code as `--disallowedTools`.
- `crewboss agent --dry-run` prints the mode and the command it would launch.

### Changed

- Codex write mode grants its sandbox access to the crewboss store directory, enabling agents to use `crewboss notify` and `crewboss inbox`; read mode remains read-only.

- `crewboss init` prefers opencode models ending in `-free`, marks other opencode models paid, and orders subscription CLIs before agy and paid opencode candidates within each tier.
- Renamed to crewboss: npm package and CLI `@pablotheblink/foreman` / `foreman` → `crewboss`; `bin/foreman.js` → `bin/crewboss.js`; `foreman.json` → `crewboss.json`; `.foreman/foreman.db` → `.crewboss/crewboss.db`; `logs/foreman/` → `logs/crewboss/`; `foreman_token` → `crewboss_token`; default systemd unit prefix and launchd labels `foreman-` → `crewboss-`. Environment variables: `FOREMAN_CONFIG` → `CREWBOSS_CONFIG`, `FOREMAN_TOKEN` → `CREWBOSS_TOKEN`, `FOREMAN_NOTIFY` → `CREWBOSS_NOTIFY`, and `FOREMAN_RUN_ID` → `CREWBOSS_RUN_ID`. Existing workspaces should move their config, store and log files by hand, update `.gitignore`, and remove old `foreman-*` scheduled units or agents before reinstalling. No automatic migration is provided.
- `loadConfig` resolves the optional `ui` path without requiring the directory to exist. `crewboss serve` validates the directory and `index.html` on startup and hot reload.
- `crewboss serve` is a JSON API with optional static UI hosting via config `ui` or `--ui DIR`; without a UI, `/` returns a JSON hint. Built-in UI files and their tests are removed. Static hosting rejects traversal, dotfiles and escaping symlinks; CSP allows only `'self'`.
- Presence documentation and CLI wording call launcher sessions main sessions.

- `allowed_tools` is now passed to Claude Code in read mode too, not only in write mode.
- Runners other than `claude` note in `agent.log` that they ignored `allowed_tools` / `disallowed_tools`.

### Fixed

- Runner fallback now retries the next candidate after a whitespace-only answer or agy's `no output produced` log message, even after 60 seconds; each attempt starts with a clear answer file. A forced `--model` still has no retry and reports an error for unusable output.
- Agy read mode uses session-only `permissions.allow: ["command(*)"]` with `--sandbox`; agy's sandbox enforces read-only access, and may block `crewboss notify` because it writes the store.
- Git mod operations disable interactive credential prompts, close stdin, and time out by killing their process group. Authentication failures when cloning GitHub or HTTPS sources explain how to use credentials or an SSH URL.
- systemd units and launchd agents no longer store the versioned path of Node (they stopped starting after updating Node with mise, nvm or Homebrew); they store a stable one instead: the `node` on the stored PATH that is the same file as the running Node or lives in a `shims` directory, or `/usr/bin/env node` otherwise.
- `crewboss … | head -1` no longer fails with "Error: write EPIPE": a closed stdout makes crewboss exit silently with code 0.


## [0.2.0] — 2026-11-23

crewboss now works on its own, without connecting anything: tasks, run history, memory and a web UI live in a local SQLite database. External trackers keep working as before.

### Upgrade notes

- Node.js 22.13 or later is required (it was 20).
- The default tracker is now `local`. If you relied on the old default, add `"tracker": {"type": "file", "dir": "reports"}` to `crewboss.json`.
- Add `.crewboss/` to your workspace `.gitignore`: it holds the database.

### Added

- **Local store** in SQLite (`node:sqlite`, no dependencies) at `<root>/.crewboss/crewboss.db`. Schema changes are append-only migrations recorded in `meta.schema_version`; a database written by a newer crewboss is refused. Three migrations in this release: tasks, runs, reports and findings (1); task comments and the PID of each run (2); memory (3).
- **`local` tracker** (the new default): tasks kept in the local store.
- **Run history**: every `crewboss agent` and `crewboss routines run`, including dry runs and skipped runs, is recorded with candidate, status, exit code, duration and log folder. Every routine report is stored with its findings and their task ids, even when publishing to an external tracker fails.
- **Task CLI**: `crewboss task list|show|add|update|done|comment`, all with `--json`, on the `local` tracker or on a `command` plugin through three new optional operations, `list_tasks`, `update_task` and `comment_task`. A plugin answering `{"error": "unsupported"}` gives a warning and exit code 2.
- **Memory**: notes scoped to `global`, `persona:<name>`, `project:<id>` or `routine:<name>`, managed with `crewboss memory add|list|search|rm` (with `--scope` and `--json`). A routine can save notes for itself or its project with an optional `memory` list in its JSON report (only printed on `--dry-run`). Agent and routine prompts get the newest notes of their scopes in a `# Memory` section capped by the new `memory_max_bytes` setting (8 KB by default; 0 turns it off). Search uses SQLite FTS5 when available and falls back to matching every word with `LIKE` (Node 22.13 ships SQLite without FTS5).
- **Web UI**: `crewboss serve [--port 4317] [--host 127.0.0.1] [--public-url URL]` with a task board (create, edit, comment), routines with their last run and a "run now" button, the run history, reports with their findings, and memory (list, search, add, delete). It is a JSON API under `/api` plus static HTML, CSS and JavaScript served by `node:http`, with no build step. "Run now" starts `crewboss routines run` as a separate process and answers 409 while the routine lock is held.
- **Web security**: a token is always required (`CREWBOSS_TOKEN` or a random one printed in the URL, then kept for 30 days in an `HttpOnly`, `SameSite=Strict` cookie, `Secure` behind https; scripts can send it as a Bearer header). Only the expected `Host` headers are accepted (against DNS rebinding): on loopback, the listening address and `localhost`; with `--public-url`, only that address. Foreign origins are refused, writes must be JSON with its `Content-Type`, and strict security headers are sent. `--public-url` is required with `--host 0.0.0.0` or `::`, and any non-loopback host prints a warning.

- **macOS scheduling**: on macOS, `crewboss routines install|uninstall` manages one launchd agent per routine (`~/Library/LaunchAgents/<prefix><name>.plist`), translating the `OnCalendar` schedule to launchd's calendar; schedules launchd cannot express are refused before anything changes. Linux keeps systemd timers.

### Changed

- Usage errors print only the error and "Run crewboss --help for usage." instead of the whole help.

### Fixed

- Runs left `running` by a process that died are marked as errors ("process gone") the next time the store is opened.
- The `ExperimentalWarning` printed by `node:sqlite` on Node 22 and 24 is silenced; other warnings still show.

## [0.1.0] — 2026-11-23

First release of `crewboss`, under the MIT license. The original Python implementation it was ported from has been removed from the repository.

### Postponed

- **Work task tracker:** a `command` plugin for the internal task manager used at work. Its API is read-only for tasks today (no way to create tasks or publish reports), so it is postponed; notes live outside this repository. Until then, use the built-in `file` tracker.

### Added

- `crewboss agent <persona> "<task>"`: personas in Markdown with front matter (`name`, `size`, `skills`, `dir`, `allowed_tools`); prompt = `preamble` + persona + skills + task; `--size`, `--model tool:model[@effort]`, `--dir`, `--allow-paid`, `--dry-run`, `--attachment`. Each run keeps `prompt.txt`, `agent.log`, `answer.md` and `choice.json` under `<logs_dir>/agents/<persona>/`.
- Model tiers (`small`, `medium`, `large`) from cheapest to most expensive, with paid candidates excluded unless `--allow-paid`.
- Runners for `claude`, `codex`, `agy` and `opencode`, in `read` and `write` mode, always with stdin closed.
- Fallback within a tier when a candidate fails at startup (non-zero exit within 60 s, or 429, quota, `model_not_found`, "Free usage limit" in its log). A forced `--model` is never retried.
- `crewboss routines list | run <name> [--dry-run] | install | uninstall`:
  - per-routine lock file (exclusive create with the PID, stale locks cleaned);
  - optional `collect` command with a timeout that kills its whole process group;
  - prompt with preamble, open tasks, collected data (inline, or attached above ~60 KB) and a mode instruction;
  - exactly one report per run, including `error` (with log, answer and collected tails) and `skipped` (lock held, no usable candidate, quota);
  - high and medium findings become tasks, deduplicated by (title, assignee) against open tasks;
  - systemd user `.service` and `.timer` per enabled routine, with a configurable `unit_prefix`.
- Built-in `file` tracker: tasks in `<dir>/tasks.json`, reports in `<dir>/<routine>/<YYYYmmdd-HHMM>.md` and `.json`.
- Executable plugins in any language (one JSON on stdin, one on stdout, timeout, stderr tail on errors): `command` tracker (`open_tasks`, `create_task`, `publish_report`) and `quota` (`{candidate}` → `{skip}`).
- README with an end-to-end example, and `package.json` ready to publish as `crewboss`.

### Changed (compared with the original Python implementation)

- Ported from Python to Node.js (≥ 20, ES modules, no dependencies); tests with `node:test`.
- Plugins are executables speaking JSON instead of Python modules.
- The agent may only return `ok` or `issues`; `error` and `skipped` are set by crewboss.
- A launch exception counts with its real duration, so a timeout after a long run is not retried as a startup failure.
- The attachment line is added to the prompt for every CLI (opencode also gets `-f`); before, other CLIs silently dropped it.
- `routines run --dry-run` always runs the agent in `read` mode.
- A routine sets either `size` or `tool` + `model`, never both; unknown keys are rejected, and collector settings go under `options`.
- Logs are split into `<logs_dir>/agents/` and `<logs_dir>/routines/`.
