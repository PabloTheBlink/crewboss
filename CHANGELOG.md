# Changelog

All notable changes to this project are documented here. The format follows [Keep a Changelog](https://keepachangelog.com/en/1.1.0/) and the project uses [Semantic Versioning](https://semver.org/).

## [1.2.0] - 2026-12-21

### Changed

- All authenticated users and agents can execute every registered operation through the CLI, HTTP panel/API, MCP, and linked chat channels. Authentication and identity mapping remain in place.
- Runner subprocesses now launch with full access: Codex `danger-full-access`, Claude `bypassPermissions`, agy permission bypass, and opencode `--auto`.
- Legacy task/persona `mode`, tool-list, and approval configuration is accepted with an obsolete-setting warning and ignored. Tasks always run with full access.

### Removed

- User permission roles and role checks, role proposals, approval queues and prompts, approval panel/routes/events, tool allowlists and denylists, and read-mode runner restrictions. Store migration 39 drops the retired fields and tables while preserving users, tokens, and linked channel identities.
- The panel's role and approval controls. Actions execute immediately; conversational agent questions remain available.

### Migration note

- Upgrade by installing 1.2.0 and starting `crewboss serve` or another normal CLI command; startup applies migration 39 automatically. Back up the workspace store before upgrading. Existing users and their API tokens remain valid. Remove obsolete `mode`, `allowed_tools`, `disallowed_tools`, and `approval` keys from config/persona files when convenient; they are ignored with warnings.

## [Unreleased]

### Added

- Mods can provide the workspace memory store through a validated long-running JSON-lines process; SQLite remains the default. The shared async interface covers add, get, list, durable list, search, and remove, with opaque IDs and prompt fallback when provider reads fail.
- Added `crewboss memory get <id>` and documented the provider protocol and configuration in the README and CLAUDE.md.

## [1.1.0] - 2026-12-14

### Changed

- **`policy.max_parallel_agents` is now a global cap across all runs launched by `serve`.** Queued delegated agents, recurring tasks, member shifts, and team rounds together never exceed `policy.max_parallel_agents` (default `3`, range `1..100`), counting both running rounds and held lock files without double-counting. Agents started directly by a user (`crewboss agent` outside a run or `agent_start` without queueing) are not counted.
- **User-answering priority and fair scheduling under contention.** When due work exceeds available slots, `serve` dispatches teams (including unread messages in their lead's inbox) and members with unread incoming user messages (`origin = 'user'`) first, then queued delegated agents, and shares any remaining slots via a persisted round-robin (`tasks` → `teams` → `members`) so no work class is starved.
- **Choosing a value:** because `policy.max_parallel_agents` now covers recurring tasks, member shifts, and team rounds in addition to delegated child agents, set it to the total number of concurrent CLI runners your machine and model quotas can comfortably handle (for example `3`–`5` on a personal machine, or higher on a busy workspace with multiple active teams; raise it if you previously tuned it for delegated agents only).

## [1.0.1] - 2026-12-14

### Fixed

- Web panel Conversation view no longer throws `ReferenceError: DEFAULT_VIEWER_NAME is not defined` when rendering incoming team, member, or run messages without an author; missing authors fall back to `User`.

## [1.0.0] - 2026-12-14

crewboss 1.0.0 consolidates runtime orchestration into one always-on `serve` process, moves chat channels into supervised mods, ships an integrated web panel generated from the operations registry at `/`, standardizes runner sessions (`resume`, `stop`, `steer`, live streaming, usage/cost), adds store-backed users/roles/identities and human approvals, enforces tool restrictions natively per runner, adopts folder-based `SKILL.md` skills with progressive disclosure, and provides one-step personal assistant setup via `crewboss init`.

### Breaking changes

- **Single always-on `serve` process; `tick` and per-task/timer units removed.** `crewboss tick` and the systemd/launchd timer, tidy, and per-mod-service units are gone. `crewboss serve` runs the scheduler, daily tidy, and mod service/channel supervision in one process; `crewboss install` manages a single `serve` unit and removes older units matching `unit_prefix`.
- **Top-level `channel` config key and `task say --ref` removed.** Chat channels are now declared by mods (`crewboss-mod.json` `channels`), activated via `mods.<mod>.channels`, and supervised by `serve` over newline-delimited JSON on stdin/stdout.
- **Channel protocol requires `from: {id, name}` on every inbound `message` and `call`.** Core maps `<channel>:<from.id>` against `user_identities`, rejects unknown senders with the exact `crewboss user identity-add` command, records the mapped user's name as author, and enforces that user's role.
- **Top-level `ui` config key, `serve --ui`, and `/admin` routes removed.** The integrated web panel is served directly at `/`. Mod UIs are activated with `mods.<mod>.ui: true` and mounted at `/mods/<mod>/`.
- **`serve` CLI flags removed.** `--host`, `--port`, `--public-url`, `--ui`, and `--no-token` are gone; server binding and proxy settings live under `server` in `crewboss.json`.
- **Users and roles replace shared tokens and anonymous access.** `CREWBOSS_TOKEN`, `CREWBOSS_NO_TOKEN`, `--no-token`, auto-generated shared tokens, and anonymous loopback access are removed. Store-backed users (`read` < `operator` < `owner`) with hashed 32-byte API tokens authenticate all HTTP requests (except `GET /health` and login static assets). Existing workspaces must create an owner with `crewboss user add <name> --role owner`.
- **Skills are now folders (`<skills_dir>/<name>/SKILL.md`), not file paths.** Persona front matter `skills:` takes skill names (`<name>` or `<mod>/<skill>`), with no compatibility path for relative file paths. Prompts inject a progressive-disclosure `# Skills` index instead of inlining skill bodies.
- **Store migration 32 drops `messages.ref` and `messages.delivered_at`.** Outbound channel deliveries move to `message_deliveries`; prior external message refs are discarded so replies to pre-1.0.0 messages cannot be routed. Migrations 32–38 run automatically on startup and preserve all other data.

### Added

- **CLI version flag**: `crewboss --version` / `-v` prints the version from `package.json`.
- **One-step assistant setup (`crewboss init`)**: detects installed CLIs, creates `crewboss.json` (`tiers`, `server`, `skills_dir`), starter `assistant` and `dev` personas, `skills/remember/SKILL.md`, `logs_dir`, `.gitignore` entries, default `Assistant` team and lead, and initial `owner` user (printing its token and `/?token=` login URL once, skipped if users already exist). Supports `--dir`, `--team`, `--goal`, `--user`, `--channel`, `--install`, `--interactive`/`-i`, `--force`, and `--json`.
- **Store-backed users, roles, and external identities** (migration 37: `users`, `user_identities`): registry operations `user_add`, `user_list`, `user_update`, `user_remove`, `user_token_reset`, `user_identity_add`, `user_identity_remove`, and `whoami`. Minimum roles derive from `readOnlyHint` (`read` vs `operator`), with `config_set`, `mod_*`, and `user_*` restricted to `owner`, enforced across HTTP, MCP (`--user` / `--token`, `CREWBOSS_MCP_USER` / `CREWBOSS_MCP_TOKEN`), and channels.
- **HTTP auth pipeline with loopback-only trusted proxy identity**: authenticates via `Authorization: Bearer <token>`, per-user session cookie (`GET /?token=`, `POST /api/auth/login`, `POST /api/auth/logout`), or `server.trusted_identity_header` (`proxy:<value>`) only when the TCP peer is loopback. Authenticated writes record the user's name as author/decider.
- **Human approvals** (migration 38: `approvals` with SSE triggers, `members.approval`, `tasks.approval`): `approval` pattern lists on personas, members, tasks, and `policy.approval` (with `policy.approval_timeout_minutes`, default 30 min → denied by `system`); registry operations `approval_request` (long-poll), `approval_answer`, `approval_list`, `approval_show`; live `event: approval` SSE; outbound `approval_requested` channel events with `Yes`/`No` choices and `approval:<id>` reply routing.
- **Native runner tool restrictions and approval wiring**:
  - `claude`: `--allowedTools`, `--disallowedTools`, plus native `--mcp-config` (`crewboss mcp --permission-prompt`), `--permission-prompt-tool mcp__crewboss__permission_prompt`, and `--settings '{"permissions":{"ask":[...]}}'`.
  - `opencode`: `OPENCODE_CONFIG_CONTENT` permission rules (`allow`/`deny` per tool and `bash` globs); prompt-instruction approvals.
  - `agy`: `--mode accept-edits --settings '{"permissions":{"allow":[...],"deny":[...]}}'` (`command(...)`), or `--sandbox --mode plan` when `Edit`+`Write` are disallowed; prompt-instruction approvals.
  - `codex`: `-s read-only` (when `Edit`+`Write` disallowed), `-c features.shell_tool=false` (when `Bash` disallowed), and per-run `$CODEX_HOME/rules/crewboss.rules` Starlark `prefix_rule(...)` entries; prompt-instruction approvals.
- **Unified runner sessions, live output, stop, and steer** (migrations 34, 36: `runs.session_id`, `runs.runner_pgid`): every runner exports `CAPABILITIES`, `buildStartCommand`, `buildResumeCommand`, `extractSessionIdFromLine`, and `parseOutput`; runner stdout/stderr stream directly to `agent.log`; `run_log` supports incremental byte-offset reads (`--since` / `?since=`) backed by throttled `run_output` SSE events; `run_stop` interrupts and terminates the runner process group (`stopped by user`); `run_steer` stops the current turn and resumes the same session on the same run ID.
- **Per-run token usage and USD cost tracking** (migration 35: `input_tokens`, `output_tokens`, `cached_tokens`, `cost_usd`, `actual_model`): parsed from CLI output or computed from optional `prices` config (`{"tool:model": {"input", "output", "cached"?}}`); exposed via `usage_summary` (`GET /api/usage`, `crewboss usage summary`), `status` (`usage_today`), `run_show.accumulated_usage`, `team_show.usage`, and `team_overview.usage_today`, distinguishing known vs unknown costs.
- **Integrated web panel at `/`**: zero-dependency ES module app in `web/` generated from `GET /api/schema` and updated live over `GET /api/stream` (migration 33: `runs.ended_seq`, `message_deliveries.updated_seq`). Includes login/bootstrap flow, role-aware navigation, **Overview**, **Conversation** (replacing `crewboss-chat` with team/session threads, `team_overview` header, inline role proposal approve/reject, question Yes/No buttons, live approval banners, Stop buttons, Activity toggle, and `@Member`/`@Team`/`@persona`/`@persona#id` composer), **Approvals**, **Users** (owner), **Run** (live tail, Stop, Steer, usage/cost), **Usage**, **Config**, **Mods**, and embedded **Mod UI** iframes at `/mods/<mod>/`.
- **Folder-based skills with progressive disclosure**: `skills_dir` config key (default `skills`), mod manifest `skills` directory, `<mod>/<skill>` qualification, load-time validation, `# Skills` prompt index, registry operations `skill_list` and `skill_show`, `doctor` `skills` check, and skill bundling/conflict checks/`--rename` in `team export`/`team import`.
- **Registry observability and management operations**: `GET /api/schema`, `GET /api/stream`, `team_overview`, `config_get`/`config_set`, `run_log`, `doctor` (9 read-only workspace and serve checks), `mod_list`/`mod_search`/`mod_add`/`mod_update`/`mod_remove`/`mod_install` (with explicit `confirm: true`), optional `notify` on `agent_start`, and persisted `meta.serve_status` health snapshots in `status`.
- **Mod channel declarations and supervision**: `crewboss-mod.json` `channels` activated via `mods.<mod>.channels`, per-channel `message_deliveries` tracking with backoff, durable message/event/approval cursors initialized on first connect, and automatic supervision under `serve`.

### Changed

- `crewboss serve` runs the scheduler (every 60 s and on relevant writes), daily 07:00 tidy, 2 s channel delivery loop, and mod service/channel supervision in one process.
- `crewboss install|uninstall` manage a single `serve` unit (systemd or launchd), reconcile prefixed units, and capture unit-manager output so only crewboss status lines print on success.
- Server bind and proxy options (`host`, `port`, `public_url`, `trusted_identity_header`) live in the `server` block of `crewboss.json`.
- CLI `--help` separates CLI-only commands from shared registry commands; `mod` commands execute through the registry with `--yes` mapped to `confirm`.
- HTTP security headers set `frame-ancestors 'self'` and `X-Frame-Options: SAMEORIGIN` to allow same-origin `/mods/<mod>/` iframes inside the panel while blocking cross-origin framing.
- Panel messages and actions attribute authorship to the authenticated user instead of a browser `localStorage` display name.

### Removed

- `crewboss tick` command and timer, tidy, and per-mod-service units.
- `serve` CLI flags `--host`, `--port`, `--public-url`, `--ui`, and `--no-token`.
- `CREWBOSS_TOKEN`, `CREWBOSS_NO_TOKEN`, auto-generated shared tokens, and anonymous loopback API access.
- Top-level `channel` and `ui` config keys, `/admin` / `/admin/` routes, and `task say --ref`.
- The panel's `localStorage` "User" display-name setting.

### Fixed

- `GET /api/stream` flushes response headers immediately (`flushHeaders()`, `setNoDelay(true)`) and emits `retry: 3000` and `: connected` on open so SSE clients and the panel connect without stalling.
- `findBinary` no longer reads entire executable files into memory when resolving runner binaries on `PATH`.
- Codex temporary `CODEX_HOME` directories preserve session files across resumed turns.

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
