# Changelog

All notable changes to this project are documented here. The format follows [Keep a Changelog](https://keepachangelog.com/en/1.1.0/) and the project uses [Semantic Versioning](https://semver.org/).

## [Unreleased]

### Breaking changes

- **Skills are now folders (`<skills_dir>/<name>/SKILL.md`), not file paths.** Persona front matter `skills:` takes a list of skill names (e.g. `skills: [remember]` or `skills: [<mod>/<skill>]`), with no compatibility path for relative file paths. Prompts inject a progressive-disclosure `# Skills` index (name, description, absolute `SKILL.md` path, and instruction to read on demand) instead of inlining skill bodies.
- **Users and roles replace the single shared token.** Store-backed users (`read` < `operator` < `owner`) with hashed 32-byte per-user API tokens replace `CREWBOSS_TOKEN`, `--no-token`, `CREWBOSS_NO_TOKEN`, and the auto-generated shared token. There is no anonymous HTTP access anywhere (including loopback), except `GET /health` and the static login assets at `/`. Existing installs must create an initial owner with `crewboss user add <name> --role owner`.
- **Channel protocol now requires `from: {id, name}`** on every channel→core `message` and `call` frame (no optional path). Core maps `<channel>:<from.id>` against `user_identities`, refuses unknown senders with the exact identity to add, records the mapped user's name as `author`, and enforces that user's role on messages and calls.

### Added

- **Folder-based skills with progressive disclosure**: new `skills_dir` config key (default `skills`), optional `skills` directory in mod manifests (`crewboss-mod.json`), `<mod>/<skill>` qualification with the same precedence and ambiguity rules as personas, load-time validation (unknown name, missing `description`, `name` vs folder mismatch, symlink path escapes), `# Skills` prompt index across agent/team/member/task prompts without inlining bodies, shared registry operations `skill_list` and `skill_show` (CLI `skill list|show`, MCP, HTTP `/api/skills*`, and automatic **Skills** panel view), `doctor` `skills` check, and skill bundling/conflict checking/`--rename` in `team export` and `team import`.
- **One-step personal assistant setup in `crewboss init`**: non-interactive by default (`--dir`, `--team`, `--goal`, `--user`, `--channel`, `--install`, `--force`, `--json`) plus an optional `--interactive`/`-i` TTY flow. Writes `crewboss.json` (`tiers`, `server`, `skills_dir`), starter `assistant` and `dev` personas, `skills/remember/SKILL.md`, creates the default `Assistant` team and lead member, creates the first `owner` user (skipping when users already exist) and prints its token once with the `/?token=` login URL, optionally installs/activates a channel mod via `mod_add` with `crewboss user identity-add` guidance and README env var hints, optionally runs `crewboss install`, and prints a concise "What now" guide.
- **Store-backed users, roles, and external identities** (migration 37: `users`, `user_identities`): registry operations `user_add`, `user_list`, `user_update`, `user_remove`, `user_token_reset`, `user_identity_add`, `user_identity_remove`, and `whoami`; automatic role derivation for every operation (`readOnlyHint` → `read`, mutating → `operator`, explicit `owner` on `config_set`, `mod_*`, `user_*`), exposed in `GET /api/schema` and enforced across HTTP, MCP (`--user` / `--token`), and channels.
- **HTTP auth pipeline with loopback-only trusted proxy identity**: checks `Authorization: Bearer <token>` or per-user session cookie (`GET /?token=` or `POST /api/auth/login`, `POST /api/auth/logout`), then optional `server.trusted_identity_header` ONLY when the TCP peer is loopback (`proxy:<header>`). Every write records the acting user's name as author/decider.
- **Risky-action approvals** (migration 38: `approvals` with `updated_seq` SSE triggers, `members.approval`, `tasks.approval`): `approval: [patterns]` on personas, members, tasks, and `policy.approval` (with `policy.approval_timeout_minutes`, default 30 min → denied by `system`); registry operations `approval_request` (long-poll), `approval_answer`, `approval_list`, `approval_show`; live `event: approval` on `/api/stream`; outbound `approval_requested` events with `Yes`/`No` choices on channels plus reply-to and `approval_answer` call handling.
- **Native runner tool restrictions and approval wiring**:
  - `claude`: `--allowedTools`, `--disallowedTools`, plus native `--mcp-config` + `--permission-prompt-tool mcp__crewboss__permission_prompt` + `--settings '{"permissions":{"ask":[...]}}'` bridging tool permission prompts directly to `approval_request`.
  - `opencode`: native `OPENCODE_CONFIG_CONTENT` JSON env with `permission` rules (`allow`/`deny` per tool and `bash` globs); prompt-instruction approvals.
  - `agy`: native `--mode accept-edits --settings '{"permissions":{"allow":[...],"deny":[...]}}'` (`command(...)` syntax) or `--sandbox --mode plan` when `Edit`+`Write` are disallowed; prompt-instruction approvals.
  - `codex`: native `-s read-only` (when `Edit`+`Write` disallowed), `-c features.shell_tool=false` (when `Bash` disallowed), and per-run temporary `$CODEX_HOME/rules/crewboss.rules` Starlark `prefix_rule(...)` entries; prompt-instruction approvals; per-pattern warnings only for unmappable patterns.
- **Web panel authentication, Approvals, Users, and role-based UI**: login screen (paste token) and 0-user bootstrap instructions, top-bar user/role badge and logout, **Approvals** page plus live approval banners in **Run** and **Conversation**, **Users** management page (owner only), and hiding/disabling of navigation items and forms above the viewer's role.

- Unified runner session interface across all four CLIs (`claude`, `codex`, `opencode`, `agy`), removing the Claude-only special case: each runner exports `CAPABILITIES`, `buildStartCommand`, `buildResumeCommand`, `extractSessionIdFromLine`, and `parseOutput`, stores `runs.session_id` (migration 34), and resumes the same session when answering a finished run (`say <run>`, `@persona#N` in the panel) or continuing recurring/team rounds (falling back to a transcript summary when session resume is unavailable).
- Live streaming of runner stdout and stderr directly to `agent.log` as output is produced (no buffering until exit), incremental byte-offset reading via `run_log --since` / `GET /api/runs/:run_id/log?since=`, and throttled `run_output` SSE events (at most once per second per active run) powering zero-polling live tailing in the web panel's Run view.
- Process-group interrupt and steer operations across CLI, MCP, HTTP, and the web panel: `run_stop` (`POST /api/runs/:id/stop`, `crewboss run stop <id>`, Stop buttons in the Run view and Conversation thread) sends `SIGINT` then `SIGTERM` after a grace period and marks the run with reason `stopped by user`; `run_steer` (`POST /api/runs/:id/steer`, `crewboss run steer <id> <message>`, Steer form in the Run view) gracefully stops the current turn, logs a steer note, and resumes the same session on the same run ID (rejecting non-resumable runners with a clear error).
- Per-run token usage, actual model, and USD cost tracking (migration 35: `input_tokens`, `output_tokens`, `cached_tokens`, `cost_usd`, `actual_model`), parsed from each CLI's structured output (`NULL` when absent, never guessed), with cost taken from the CLI when reported or computed from a validated `prices` config table (`{"tool:model": {"input": ..., "output": ..., "cached"?: ...}}`, no hard-coded prices).
- New shared read operation `usage_summary` (`GET /api/usage`, `crewboss usage summary [--since] [--until] [--group-by tool|model|member|team|persona]`), purpose-built **Usage** page in the web panel, cost/tokens on the Run view, `usage_today` in `status` (and Overview), and dynamically summed team/team-round usage (`run_show.accumulated_usage`, `team_show.usage`, `team_overview.usage_today`) without duplicated storage.
- Integrated web panel shipped in `web/` and served directly at `/`, under `Host`, `Origin`, self-only CSP (`frame-ancestors 'self'`, `X-Frame-Options: SAMEORIGIN`), and token authentication rules. Navigation, list tables (with collapsible *Filters* disclosure on narrow screens and generic `paused`/`active` derived status), detail views, and write forms are generated from `GET /api/schema`, updated live over a single `/api/stream` EventSource.
- Full **Conversation** view in the web panel replacing the standalone `crewboss-chat` mod: ordered thread list (coordinator team first, other teams by latest activity, then interactive sessions with events in the last 24 h), mobile list-to-thread hash navigation, `localStorage` unread markers with *Mark all read*, create team (`+`), team header via `team_overview` (goal, metric latest vs previous, members' completed work today, pending questions, inline role proposal Approve/Reject, Pause/Resume, and working count), per-thread *Activity* toggle, team question Yes/No buttons, live SSE updates, and parsed composer syntax (`plain text`, `@Member`, `@Team`, `@persona`, `@persona#id`, replies, and read-only session enforcement). Messages use the authenticated user's name as author.
- New shared registry read operation `team_overview` (`GET /api/teams/:id/overview`, CLI `team overview <id>`, MCP `team_overview`) returning the complete team conversation header in one call, plus optional `notify` on `agent_start`.
- Active mod UIs (`"mods": {"<mod>": {"ui": true}}`) are validated like channels/services, mounted at `/mods/<mod>/` (with `/mods/<mod>` redirecting to `/mods/<mod>/`), exposed through `config_get` (`resolved.uis`), and rendered in the panel navigation inside a full-height same-origin iframe with an *Open full screen* link.
- `GET /api/schema` returns the machine-readable operations registry derived directly from `OPERATIONS` (including `group` and `view` hints).
- `GET /api/stream` serves live Server-Sent Events (`message`, `run`, `delivery`) from a shared 1-second store poller with monotonic `Last-Event-ID` resume and 25-second heartbeats.
- Registry operations (CLI, MCP, and HTTP): `config_get`/`config_set`, `run_log`, `doctor`, and `mod_list`/`mod_search`/`mod_add`/`mod_update`/`mod_remove`/`mod_install` (with explicit `confirm: true` for mutating mod operations).
- `serve` persists a health snapshot in store `meta.serve_status` on startup, every scheduler pass, and supervisor state changes; `status` reports uptime, last pass duration, supervised services/channels, pending channel deliveries, running rounds, error backoff, and sync outbox backlog.
- Mod manifests can declare `channels`, activated through `mods.<name>.channels`.

### Changed

- Security headers now set `frame-ancestors 'self'` in CSP and `X-Frame-Options: SAMEORIGIN` so the panel can embed same-origin `/mods/<mod>/` UIs in iframes while blocking cross-origin framing.
- CLI `--help` clearly separates CLI-only commands from shared registry commands, and `mod` commands now run through the registry with `--yes` mapped to `confirm`.
- Activated mod channels now run as supervised, two-way newline-JSON processes under `serve`; delivery and run-event cursors are durable per channel, and channel operation calls use the shared registry.
- `crewboss install|uninstall` capture unit-manager output and print only crewboss status lines on success.
- `crewboss serve` is the single always-on process: it schedules due work every 60 seconds and after relevant API writes, performs daily tidy, and supervises activated mod services.
- `crewboss install|uninstall` manage one systemd service or LaunchAgent and reconcile prefixed units.
- Server address options now live in the optional `server` config key (`host`, `port`, `public_url`).

### Fixed

- `GET /api/stream` now flushes HTTP response headers immediately (`flushHeaders()`, `setNoDelay(true)`) and writes `retry: 3000` and `: connected` right on connect before any event exists, so clients and `curl -N` do not stall and the panel flips immediately to *Live* on `open`.

### Removed

- `--no-token`, `CREWBOSS_NO_TOKEN`, `CREWBOSS_TOKEN`, auto-generated shared server tokens, and anonymous loopback API access.
- The panel's `localStorage` "User" display-name setting (replaced by the authenticated user's name).
- The top-level `ui` config key (including `ui: "mod:<name>"`) and `/admin` / `/admin/` routes — the integrated panel is now served directly at `/` and mod UIs are activated via `mods.<mod>.ui: true` at `/mods/<mod>/`.
- The top-level `channel` config key and listener-only `task say --ref` routing flag.
- The `tick` command and the `serve` flags `--host`, `--port`, `--public-url`, and `--ui`.
- Timer, tidy, and per-mod-service units.

### Migration notes

- **Personas `skills:` migration:** replace path entries in persona front matter (`skills: [path/to/SKILL.md]`) with skill names (`skills: [name]`), move each skill into `<skills_dir>/<name>/SKILL.md` (default `skills/<name>/SKILL.md`, configurable via `"skills_dir"` in `crewboss.json`) with front matter `name: <name>` and `description: ...`.
- Store migration 38 adds `approvals` (with `updated_seq` triggers for live SSE), plus `members.approval` and `tasks.approval` (default `'[]'`).
- Store migration 37 adds `users` and `user_identities` (with `ON DELETE CASCADE` on `user_name`). Existing installs start with 0 users and must create the first owner via `crewboss user add <name> --role owner`.
- Store migration 35 adds `runs.input_tokens`, `runs.output_tokens`, `runs.cached_tokens`, `runs.cost_usd`, and `runs.actual_model` (all nullable; existing runs keep `NULL`).
- Store migration 34 adds `runs.session_id` (nullable, indexed) to store runner session IDs across all runners.
- Store migration 33 adds `runs.ended_seq` and `message_deliveries.updated_seq` with indexes and triggers for cross-process indexed SSE polling.
- Store migration 32 creates `message_deliveries` and drops `messages.ref` and `messages.delivered_at` while keeping all other data. Old external message refs are discarded, so replies to messages sent before this version cannot be routed.

## [0.5.0] — 2026-12-12

### Added

- Every MCP tool declares the four annotations `readOnlyHint`, `destructiveHint`, `idempotentHint`, and `openWorldHint` in `tools/list`; a test pins the expected annotations of each tool by name.

### Fixed

- Team and member rounds no longer fail when the report echoes the template's empty `question`: a blank question is treated as no question instead of aborting the round.
- Teams, members, and tasks whose round ends in `error` or `skipped` now back off (`policy.error_backoff_minutes`, default 30, doubling per consecutive failure up to 240, reset by an `ok`/`issues` round) instead of retrying every scheduler pass; a new user message wakes them once.
- Team leads no longer receive separate member shifts: lead inbox messages and assigned one-off tasks wake the team, whose round includes and consumes the lead's inbox and open tasks.
- Team and member prompts show unanswered user questions; duplicate user-facing questions are kept internal and logged instead of being delivered again.

## [0.4.3] — 2026-12-07

### Added

- Store migration 31 records message origin as `user`, `agent`, or `system` and exposes it in message views.

### Fixed

- Coordinator routing now distinguishes user messages from agent messages by message origin, so agent replies in another team's thread go through the coordinator.
- Agent delegation from inside an agent now queues a reserved run for the scheduler to launch outside the caller's sandbox, with a configurable `policy.max_parallel_agents` limit and completion delivered to the caller.
- Failed task, member, and team rounds keep incoming messages unread for the next retry.
- Successful agent answers are no longer discarded when an echoed prompt mentions "no output produced".
- Team, member, and task prompts require self-contained questions with options and a recommendation, including questions relayed by a coordinator.

## [0.4.2] — 2026-12-07

### Added

- Optional `policy.coordinator_team` routes other teams' proactive messages and questions to one lead, while direct replies stay in their original threads.
- Optional `policy.ops_team` receives automatic retry notices internally; these notices never reach the user channel.
- Optional `policy.max_proactive_user_messages_per_day` limits the coordinator's proactive messages by local day and holds excess updates for the next daily brief. Answers and questions remain exempt.
- Store migration 29 records whether a message is proactive so the daily limit survives restarts.

## [0.4.1] — 2026-12-07

### Fixed

- **Members now work assigned one-off tasks automatically**: `Store.listDueMembers` (used by the scheduler) now schedules a shift for non-paused members (in non-paused teams) that have open one-off tasks (`status` `open` or `in_progress`, no recurrence) once `policy.member_work_interval_minutes` (default `60`, `0` disables) has elapsed since their last member shift started. Leads are included only for one-off tasks assigned directly to them.
- **Task assignment wakes the assignee**: creating or reassigning an open one-off task to a member from any surface (CLI, MCP, HTTP, reports) or via `pullSync` delivers an `in` message (`"New task assigned: <title> (<id>)"`) to that member's inbox so work starts on the next scheduler pass.
- **Single-task member shift focus**: each member shift selects one open task (the task pointed to by unread inbox messages, else earliest due date/time, then highest priority, then oldest), marks it `in_progress` at shift start, shows the member its full open queue (`id`, `title`, `due`, `priority`) so it can flag overload to its lead, and closes it (`done`) or records a progress/question comment when the shift ends.

## [0.4.0] — 2026-12-06

A ground-up redesign around a real work-team model: **teams** (a department, with a goal and optionally a metric), **members** (persistent employees with a role, memory, and inbox of their own), **tasks** (one-off or recurring), and **shifts** (member work sessions). Watches are cheap shell sensors that may supply a team metric. Dots, duties, and routines are gone; everything that used to be one of them is now a team, a member, or a task.

### Breaking changes

- **Dots and duties are gone.** A dot is now a team with a lead member; a home duty is the lead's own work; a responsibility duty is a recurring task owned by a member. `dot add|list|show|update|rm|say` and `duty add|list|update|say` no longer exist — use `team` and `member`/`task` instead.
- **Routines are gone.** A routine is now a recurring task (`task add --member <name> --schedule "..."`, or `--every`/`--adaptive`).
- **One task table.** One-off and recurring tasks share one store table, one ID format (8 lowercase hex characters), and one status set (`open | in_progress | paused | done | retired`). The former `tracker` config key and its `local`/`command` values are gone; a tracker is now a `sync` extension, config key `sync: [...]`, which crewboss owns alongside the tasks it reflects.
- **One mailbox.** `run_events`, `duty_messages`, and `wake_reasons` are now one `messages` table (`owner_kind`: `run | task | team | member`).
- All of the above migrate forward automatically (dots to teams and their lead member, duties to tasks, routines to tasks, run/duty/wake events to messages) — no data is lost, but code or scripts that called the old CLI/MCP/HTTP names must move to the new ones.

### Added

- **Proactive leads**: each team's lead runs a daily review (`brief_at`, 09:00 local by default) of its metric and what each member did, and plans ahead — creating or reassigning tasks when a member is idle or the metric is not moving — instead of waiting to be asked.
- **Team metric**: a `watch` can be marked `metric: true` (`watch add --metric`, at most one per team); the team view and the lead's prompt show its latest value and the one before it.
- **Handing off work**: a member creates a task for a teammate (`task add --member <teammate>`) or messages another team's lead directly (`team say <team> "<text>"`).
- **Durable rules**: a memory note, or an incoming message, starting with `RULE:`, `PREFERENCE:`, `APPROVED:`, or `DENIED:` is a standing rule — it is always injected into future prompts of its scope, ahead of ordinary notes, even once memory exceeds its byte budget. A `global`-scope note is the shared company wiki, read by every team and member.
- **Role proposals**: a member's report may include `role_proposal: {"text":"<text>"}`, a proposed rewrite of its own role file. It is stored pending (`role_proposals`) and shown with `member proposals <name>` and in `team show`; `proposal approve <id>` writes it to the persona file (re-validating it, and reverting on failure) and `proposal reject <id>` discards it. A member round cannot approve its own proposal; when several members share a persona, approval creates a member-specific copy. A member never rewrites its own role file directly.
- **Export and import**: `team export <team> [--dir DIR] [--with-memory]` writes a team (its members, their roles as persona files, recurring tasks, watches, and optionally memory) to a mod-format folder; `team import <dir> [--rename]` recreates it in another workspace; installing the exported folder as a mod imports the team as well. `--rename` resolves team, member, and role name clashes.
- **Policy as configuration**: message length, team heartbeat cadence, the adaptive-task default next check, Claude session continuity windows, and the daily-brief and deep/sweep round guidance text move into an optional `policy` section of `crewboss.json`, with today's values as defaults. Team rules take precedence in the lead and member prompts.

### Migration notes

- Store migrations 26–28 add the team metric, role proposals, an exact last-review timestamp, and a 09:00 local default daily review for existing teams without a brief time. An explicit `team update --no-brief` still disables the review.
- Back up the SQLite store before upgrading. Existing dots, duties, routines, messages, tasks, and watches migrate forward automatically. Update old CLI, MCP, and HTTP callers to the team/member/task operations before running 0.4.0.
