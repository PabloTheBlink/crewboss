# Changelog

All notable changes to this project are documented here. The format follows [Keep a Changelog](https://keepachangelog.com/en/1.1.0/) and the project uses [Semantic Versioning](https://semver.org/).

## [Unreleased]

### Added

- Local store in SQLite (`node:sqlite`) at `<root>/.foreman/foreman.db`, with append-only schema migrations tracked in `meta.schema_version`; a database newer than the installed foreman is refused.
- `local` tracker: tasks kept in the local store.
- Run history: every `foreman agent` and `foreman routines run` (including dry runs and skipped runs) is recorded with candidate, status, exit code, duration and log folder; every routine report is stored with its findings and their task ids, even when publishing to an external tracker fails.

- `foreman task list|show|add|update|done|comment` (with `--json`) on the `local` tracker (SQLite, with task comments) or a `command` plugin through the new optional operations `list_tasks`, `update_task` and `comment_task`; a plugin answering `{"error": "unsupported"}` gives a warning and exit code 2.
- Schema migration 2: `task_comments` table and the PID of each run.
- Memory: notes scoped to `global`, `persona:<name>`, `project:<id>` or `routine:<name>` (schema migration 3), managed with `foreman memory add|list|search|rm` (with `--scope` and `--json`) or saved by a routine through an optional `memory` list in its JSON report. Prompts get the newest notes of their scopes in a `# Memory` section capped by the new `memory_max_bytes` setting (8 KB by default). Search uses FTS5 when SQLite has it and falls back to `LIKE` otherwise (Node 22.13 ships SQLite without FTS5).

- `foreman serve [--port 4317] [--host 127.0.0.1]`: web UI (task board, routines with "run now", run history, reports with findings, memory) and a JSON API under `/api`, with `node:http` and static files, no build and no dependencies. The token is always required (`FOREMAN_TOKEN` or a random one printed in the URL, kept in an `HttpOnly`, `SameSite=Strict` cookie), the `Host` header must match the configured host and port, foreign origins are refused, writes need JSON, and a non-loopback `--host` prints a warning.

### Fixed

- Runs left `running` by a process that died are marked as errors ("process gone") the next time the store is opened.
- The `ExperimentalWarning` printed by `node:sqlite` on Node 22 and 24 is silenced; other warnings still show.

### Changed

- The default tracker is now `local` (it was `file`). Set `"tracker": {"type": "file"}` to keep the previous behavior.
- Requires Node.js 22.13 or later (was 20).
- Usage errors print only the error and "Run foreman --help for usage." instead of the whole help.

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
