/**
 * Local store in SQLite (node:sqlite): tasks (one-off and recurring), teams, members,
 * mailbox messages, watches, memory, runs, reports, and sync state in <root>/.crewboss/crewboss.db.
 *
 * Schema changes are append-only migrations: `meta.schema_version` records the last
 * one applied, each pending migration runs in its own transaction, and a database
 * newer than this code is refused.
 */
import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';

import { StoreError } from './errors.js';
import {
  generateApiToken, hashToken, validateIdentity, validateRole, validateUserName, verifyTokenHash,
} from './auth.js';
import { isDue } from './due.js';
import { isLockHeld, processAlive } from './lock.js';
import { isoNow } from './rundir.js';
import { filterDoneSince } from './task-time.js';
import { roundUsd } from './usage.js';

export const STORE_DIR = '.crewboss';
export const STORE_FILE = 'crewboss.db';

/** Ordered schema migrations. Only ever append; never edit a released one. */
export const MIGRATIONS = [
  {
    version: 1,
    sql: `
      CREATE TABLE tasks (
        id TEXT PRIMARY KEY,
        project TEXT NOT NULL,
        title TEXT NOT NULL,
        notes TEXT NOT NULL DEFAULT '',
        status TEXT NOT NULL DEFAULT 'open' CHECK (status IN ('open', 'in_progress', 'done')),
        priority TEXT NOT NULL DEFAULT 'medium' CHECK (priority IN ('high', 'medium', 'low')),
        assignee TEXT NOT NULL DEFAULT '',
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );
      CREATE INDEX tasks_project_status ON tasks (project, status);

      CREATE TABLE runs (
        id INTEGER PRIMARY KEY,
        kind TEXT NOT NULL CHECK (kind IN ('agent', 'routine')),
        name TEXT NOT NULL,
        tool TEXT,
        model TEXT,
        status TEXT NOT NULL DEFAULT 'running' CHECK (status IN ('running', 'ok', 'issues', 'error', 'skipped')),
        exit_code INTEGER,
        dry_run INTEGER NOT NULL DEFAULT 0,
        started_at TEXT NOT NULL,
        ended_at TEXT,
        duration_ms INTEGER,
        log_dir TEXT,
        summary TEXT NOT NULL DEFAULT ''
      );
      CREATE INDEX runs_kind_name_started ON runs (kind, name, started_at);

      CREATE TABLE reports (
        id INTEGER PRIMARY KEY,
        run_id INTEGER REFERENCES runs (id) ON DELETE SET NULL,
        project TEXT NOT NULL,
        source TEXT NOT NULL,
        title TEXT NOT NULL,
        status TEXT NOT NULL CHECK (status IN ('ok', 'issues', 'error', 'skipped')),
        summary TEXT NOT NULL,
        body TEXT NOT NULL,
        created_at TEXT NOT NULL
      );
      CREATE INDEX reports_source_created ON reports (source, created_at);

      CREATE TABLE findings (
        id INTEGER PRIMARY KEY,
        report_id INTEGER NOT NULL REFERENCES reports (id) ON DELETE CASCADE,
        position INTEGER NOT NULL,
        severity TEXT NOT NULL CHECK (severity IN ('high', 'medium', 'low')),
        title TEXT NOT NULL,
        evidence TEXT NOT NULL,
        proposal TEXT NOT NULL,
        task_id TEXT
      );
      CREATE INDEX findings_report ON findings (report_id);
    `,
  },
  {
    version: 2,
    sql: `
      CREATE TABLE task_comments (
        id INTEGER PRIMARY KEY,
        task_id TEXT NOT NULL REFERENCES tasks (id) ON DELETE CASCADE,
        author TEXT NOT NULL DEFAULT '',
        body TEXT NOT NULL,
        created_at TEXT NOT NULL
      );
      CREATE INDEX task_comments_task ON task_comments (task_id, id);

      ALTER TABLE runs ADD COLUMN pid INTEGER;
    `,
  },
  {
    // The full-text index (memory_fts) is not part of the migration: it needs FTS5,
    // which some supported Node versions lack. ensureMemoryIndex() manages it.
    version: 3,
    sql: `
      CREATE TABLE memory (
        id INTEGER PRIMARY KEY,
        scope TEXT NOT NULL,
        text TEXT NOT NULL,
        author TEXT NOT NULL DEFAULT '',
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );
      CREATE INDEX memory_scope_created ON memory (scope, created_at);
    `,
  },
  {
    // The working directory of agent runs, exposed as a repository name by the API.
    version: 4,
    sql: 'ALTER TABLE runs ADD COLUMN work_dir TEXT;',
  },
  {
    // The channel between a run's agent and whoever launched it. `out` goes agent -> launcher,
    // `in` goes launcher -> agent (read_at is set when the agent reads it with `crewboss inbox`).
    version: 5,
    sql: `
      CREATE TABLE run_events (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        run_id INTEGER NOT NULL REFERENCES runs (id) ON DELETE CASCADE,
        at TEXT NOT NULL,
        direction TEXT NOT NULL CHECK (direction IN ('out', 'in')),
        kind TEXT NOT NULL CHECK (kind IN ('started', 'finished', 'blocked', 'question', 'note', 'reply')),
        message TEXT NOT NULL,
        read_at TEXT
      );
      CREATE INDEX run_events_run ON run_events (run_id, id);
    `,
  },
  {
    // Presence of main sessions, kept by `crewboss presence`
    // from Claude Code hooks, and the session each run was launched with --notify (runs.notify).
    version: 6,
    sql: `
      CREATE TABLE presence (
        session TEXT PRIMARY KEY,
        state TEXT NOT NULL CHECK (state IN ('busy', 'idle')),
        cwd TEXT NOT NULL DEFAULT '',
        updated_at TEXT NOT NULL,
        started_at TEXT NOT NULL
      );

      ALTER TABLE runs ADD COLUMN notify TEXT;
    `,
  },
  {
    // Display name of a presence (the session itself can be a socket address such as uds:/tmp/cc-socks/1.sock).
    version: 7,
    sql: `
      ALTER TABLE presence ADD COLUMN label TEXT NOT NULL DEFAULT '';
    `,
  },
  {
    version: 8,
    sql: 'ALTER TABLE tasks ADD COLUMN due TEXT;',
  },
  {
    version: 9,
    sql: `
      ALTER TABLE tasks ADD COLUMN done_at TEXT;
      UPDATE tasks SET done_at = NULLIF(updated_at, '') WHERE status = 'done';
      UPDATE tasks SET updated_at = COALESCE(NULLIF(updated_at, ''), NULLIF(created_at, ''), strftime('%Y-%m-%dT%H:%M:%S+00:00', 'now'));
    `,
  },
  {
    version: 10,
    sql: 'ALTER TABLE runs ADD COLUMN preflight_required INTEGER NOT NULL DEFAULT 0;',
  },
  {
    version: 11,
    sql: `
      CREATE TABLE duties (
        id TEXT PRIMARY KEY,
        title TEXT NOT NULL,
        goal TEXT NOT NULL,
        persona TEXT,
        size TEXT CHECK (size IN ('small', 'medium', 'large')),
        mode TEXT NOT NULL DEFAULT 'read' CHECK (mode IN ('read', 'write')),
        project TEXT,
        assignee TEXT,
        status TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'paused', 'done')),
        next_check_at TEXT NOT NULL,
        last_run_at TEXT,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );
      CREATE INDEX duties_due ON duties (status, next_check_at);
      CREATE TABLE duty_runs (
        id INTEGER PRIMARY KEY,
        duty_id TEXT NOT NULL REFERENCES duties (id) ON DELETE CASCADE,
        started_at TEXT NOT NULL,
        finished_at TEXT,
        status TEXT NOT NULL CHECK (status IN ('running', 'ok', 'issues', 'error', 'skipped')),
        summary TEXT NOT NULL DEFAULT '',
        actions TEXT NOT NULL DEFAULT '[]',
        next_check_at TEXT,
        log_dir TEXT
      );
      CREATE INDEX duty_runs_duty ON duty_runs (duty_id, id);
    `,
  },
  {
    version: 12,
    sql: `
      CREATE TABLE duties_v12 (
        id TEXT PRIMARY KEY,
        title TEXT NOT NULL,
        goal TEXT NOT NULL,
        persona TEXT,
        size TEXT CHECK (size IN ('small', 'medium', 'large')),
        mode TEXT NOT NULL DEFAULT 'read' CHECK (mode IN ('read', 'write')),
        project TEXT,
        assignee TEXT,
        status TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'paused', 'done')),
        next_check_at TEXT,
        last_run_at TEXT,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        awaiting_reply INTEGER NOT NULL DEFAULT 0
      );
      INSERT INTO duties_v12 (id, title, goal, persona, size, mode, project, assignee, status,
        next_check_at, last_run_at, created_at, updated_at)
        SELECT id, title, goal, persona, size, mode, project, assignee, status,
          next_check_at, last_run_at, created_at, updated_at FROM duties;
      CREATE TABLE duty_runs_v12 AS SELECT * FROM duty_runs;
      DROP TABLE duties;
      ALTER TABLE duties_v12 RENAME TO duties;
      CREATE INDEX duties_due ON duties (status, next_check_at);
      INSERT INTO duty_runs (id, duty_id, started_at, finished_at, status, summary, actions, next_check_at, log_dir)
        SELECT id, duty_id, started_at, finished_at, status, summary, actions, next_check_at, log_dir FROM duty_runs_v12;
      DROP TABLE duty_runs_v12;
      CREATE TABLE duty_messages (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        duty_id TEXT NOT NULL REFERENCES duties (id) ON DELETE CASCADE,
        at TEXT NOT NULL,
        direction TEXT NOT NULL CHECK (direction IN ('in', 'out')),
        kind TEXT NOT NULL CHECK (kind IN ('message', 'question', 'error')),
        text TEXT NOT NULL,
        ref TEXT,
        delivered_at TEXT,
        read_at TEXT
      );
      CREATE INDEX duty_messages_duty ON duty_messages (duty_id, id);
      CREATE INDEX duty_messages_ref ON duty_messages (ref);
      CREATE INDEX duty_messages_pending ON duty_messages (direction, delivered_at, id);
    `,
  },
  {
    version: 13,
    sql: `
      CREATE TABLE dots (
        id TEXT PRIMARY KEY,
        name TEXT NOT NULL UNIQUE,
        persona TEXT,
        size TEXT CHECK (size IN ('small', 'medium', 'large')),
        mode TEXT NOT NULL DEFAULT 'write' CHECK (mode IN ('read', 'write')),
        rules TEXT NOT NULL DEFAULT '',
        brief_at TEXT,
        last_brief_on TEXT,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );
      ALTER TABLE duties ADD COLUMN dot_id TEXT REFERENCES dots (id) ON DELETE SET NULL;
      ALTER TABLE duties ADD COLUMN role TEXT NOT NULL DEFAULT 'responsibility' CHECK (role IN ('responsibility', 'home'));
      CREATE INDEX duties_dot ON duties (dot_id, role);
    `,
  },
  {
    version: 14,
    sql: `
      ALTER TABLE duties ADD COLUMN session_id TEXT;
      ALTER TABLE duties ADD COLUMN session_started_at TEXT;
      ALTER TABLE duties ADD COLUMN wake_reasons TEXT NOT NULL DEFAULT '[]';
      ALTER TABLE duties ADD COLUMN timeout_minutes INTEGER;
    `,
  },
  {
    version: 15,
    sql: `
      CREATE TABLE duty_messages_v15 (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        duty_id TEXT NOT NULL REFERENCES duties (id) ON DELETE CASCADE,
        at TEXT NOT NULL,
        direction TEXT NOT NULL CHECK (direction IN ('in', 'out')),
        kind TEXT NOT NULL CHECK (kind IN ('message', 'update', 'question', 'error')),
        text TEXT NOT NULL,
        ref TEXT,
        delivered_at TEXT,
        read_at TEXT
      );
      INSERT INTO duty_messages_v15 (id, duty_id, at, direction, kind, text, ref, delivered_at, read_at)
        SELECT id, duty_id, at, direction, kind, text, ref, delivered_at, read_at FROM duty_messages;
      DROP TABLE duty_messages;
      ALTER TABLE duty_messages_v15 RENAME TO duty_messages;
      UPDATE duty_messages SET kind = 'update' WHERE direction = 'out' AND kind = 'message'
        AND delivered_at IS NULL AND duty_id IN
        (SELECT id FROM duties WHERE dot_id IS NOT NULL AND role = 'responsibility');
      CREATE INDEX duty_messages_duty ON duty_messages (duty_id, id);
      CREATE INDEX duty_messages_ref ON duty_messages (ref);
      CREATE INDEX duty_messages_pending ON duty_messages (direction, delivered_at, id);
    `,
  },
  {
    version: 16,
    sql: `
      ALTER TABLE duties ADD COLUMN deep_size TEXT CHECK (deep_size IN ('small', 'medium', 'large'));
      ALTER TABLE duties ADD COLUMN deep_allow_paid INTEGER NOT NULL DEFAULT 0;
      ALTER TABLE duties ADD COLUMN deep_max_per_hour INTEGER NOT NULL DEFAULT 4;
      ALTER TABLE duty_runs ADD COLUMN deep INTEGER NOT NULL DEFAULT 0;
      ALTER TABLE duty_runs ADD COLUMN tier TEXT;
      ALTER TABLE duty_runs ADD COLUMN model TEXT;
    `,
  },
  {
    version: 17,
    sql: `
      CREATE TABLE watches (
        id TEXT PRIMARY KEY,
        dot_id TEXT NOT NULL REFERENCES dots(id) ON DELETE CASCADE,
        name TEXT NOT NULL,
        command TEXT NOT NULL,
        every_minutes INTEGER NOT NULL DEFAULT 15 CHECK (every_minutes BETWEEN 5 AND 1440),
        last_output TEXT,
        last_hash TEXT,
        last_run_at TEXT,
        next_run_at TEXT,
        last_error TEXT,
        error_count INTEGER NOT NULL DEFAULT 0,
        failure_notified INTEGER NOT NULL DEFAULT 0,
        last_change_at TEXT,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        status TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'paused'))
      );
      CREATE INDEX watches_due ON watches (status, next_run_at);
      CREATE INDEX watches_dot ON watches (dot_id);
    `,
  },
  {
    version: 18,
    sql: 'ALTER TABLE duty_messages ADD COLUMN author TEXT;',
  },
  {
    version: 19,
    sql: 'ALTER TABLE duties ADD COLUMN digest TEXT;',
  },
  {
    version: 20,
    sql: 'ALTER TABLE dots ADD COLUMN paused_at TEXT;',
  },
  {
    version: 21,
    // Foreign keys are disabled around this transaction by migrate; child tables keep
    // pointing to runs while the parent is rebuilt with the wider kind constraint.
    rebuildRuns: true,
    sql: `
      CREATE TABLE runs_v21 (
        id INTEGER PRIMARY KEY,
        kind TEXT NOT NULL CHECK (kind IN ('agent', 'routine', 'duty')),
        name TEXT NOT NULL,
        tool TEXT,
        model TEXT,
        status TEXT NOT NULL DEFAULT 'running' CHECK (status IN ('running', 'ok', 'issues', 'error', 'skipped')),
        exit_code INTEGER,
        dry_run INTEGER NOT NULL DEFAULT 0,
        started_at TEXT NOT NULL,
        ended_at TEXT,
        duration_ms INTEGER,
        log_dir TEXT,
        summary TEXT NOT NULL DEFAULT '',
        pid INTEGER,
        work_dir TEXT,
        notify TEXT,
        preflight_required INTEGER NOT NULL DEFAULT 0,
        duty_id TEXT REFERENCES duties (id) ON DELETE CASCADE,
        actions TEXT NOT NULL DEFAULT '[]',
        next_check_at TEXT,
        deep INTEGER NOT NULL DEFAULT 0,
        tier TEXT
      );
      INSERT INTO runs_v21 (id, kind, name, tool, model, status, exit_code, dry_run,
        started_at, ended_at, duration_ms, log_dir, summary, pid, work_dir, notify, preflight_required)
        SELECT id, kind, name, tool, model, status, exit_code, dry_run,
          started_at, ended_at, duration_ms, log_dir, summary, pid, work_dir, notify, preflight_required FROM runs;
      INSERT INTO runs_v21 (kind, name, model, status, started_at, ended_at, duration_ms,
        log_dir, summary, duty_id, actions, next_check_at, deep, tier)
        SELECT 'duty', d.title, r.model, r.status, r.started_at, r.finished_at,
          CASE WHEN r.finished_at IS NOT NULL THEN ROUND((julianday(r.finished_at) - julianday(r.started_at)) * 86400000) END,
          r.log_dir, r.summary, r.duty_id, r.actions, r.next_check_at, r.deep, r.tier
          FROM duty_runs r JOIN duties d ON d.id = r.duty_id ORDER BY r.id;
      DROP TABLE runs;
      ALTER TABLE runs_v21 RENAME TO runs;
      CREATE INDEX runs_kind_name_started ON runs (kind, name, started_at);
      CREATE INDEX runs_duty_id ON runs (duty_id, id);
      DROP TABLE duty_runs;
    `,
  },
  {
    version: 22,
    // Replace dots + home duties with teams, and unify run_events, duty_messages and wake_reasons into messages.
    disableForeignKeys: true,
    sql: `
      CREATE TABLE teams (
        id TEXT PRIMARY KEY,
        name TEXT NOT NULL UNIQUE,
        goal TEXT NOT NULL DEFAULT '',
        persona TEXT,
        size TEXT CHECK (size IN ('small', 'medium', 'large')),
        mode TEXT NOT NULL DEFAULT 'write' CHECK (mode IN ('read', 'write')),
        rules TEXT NOT NULL DEFAULT '',
        brief_at TEXT,
        last_brief_on TEXT,
        paused_at TEXT,
        session_id TEXT,
        session_started_at TEXT,
        digest TEXT,
        next_check_at TEXT,
        timeout_minutes INTEGER,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );
      CREATE INDEX teams_due ON teams (paused_at, next_check_at);

      INSERT INTO teams (
        id, name, goal, persona, size, mode, rules, brief_at, last_brief_on, paused_at,
        session_id, session_started_at, digest, next_check_at, timeout_minutes, created_at, updated_at
      )
      SELECT
        d.id, d.name, '', d.persona, d.size, d.mode, d.rules, d.brief_at, d.last_brief_on, d.paused_at,
        h.session_id, h.session_started_at, h.digest, h.next_check_at, h.timeout_minutes, d.created_at, d.updated_at
      FROM dots d
      LEFT JOIN duties h ON h.dot_id = d.id AND h.role = 'home';

      CREATE TABLE messages (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        owner_kind TEXT NOT NULL CHECK (owner_kind IN ('run', 'duty', 'team')),
        owner_id TEXT NOT NULL,
        direction TEXT NOT NULL CHECK (direction IN ('in', 'out')),
        kind TEXT NOT NULL CHECK (kind IN ('started', 'finished', 'blocked', 'question', 'note', 'reply', 'message', 'error', 'update', 'wake')),
        text TEXT NOT NULL,
        author TEXT,
        ref TEXT,
        at TEXT NOT NULL,
        read_at TEXT,
        delivered_at TEXT
      );
      CREATE INDEX messages_owner ON messages (owner_kind, owner_id, id);
      CREATE INDEX messages_unread ON messages (owner_kind, owner_id, direction, read_at, id);
      CREATE INDEX messages_undelivered ON messages (direction, delivered_at, id);
      CREATE INDEX messages_ref ON messages (ref);

      INSERT INTO messages (owner_kind, owner_id, direction, kind, text, author, ref, at, read_at, delivered_at)
      SELECT 'run', CAST(run_id AS TEXT), direction, kind, message, NULL, NULL, at, read_at, NULL
      FROM run_events
      ORDER BY id;

      INSERT INTO messages (owner_kind, owner_id, direction, kind, text, author, ref, at, read_at, delivered_at)
      SELECT
        CASE WHEN d.role = 'home' AND d.dot_id IS NOT NULL THEN 'team' ELSE 'duty' END,
        CASE WHEN d.role = 'home' AND d.dot_id IS NOT NULL THEN d.dot_id ELSE m.duty_id END,
        m.direction, m.kind, m.text, m.author, m.ref, m.at, m.read_at, m.delivered_at
      FROM duty_messages m
      JOIN duties d ON d.id = m.duty_id
      ORDER BY m.id;

      INSERT INTO messages (owner_kind, owner_id, direction, kind, text, author, ref, at, read_at, delivered_at)
      SELECT
        CASE WHEN d.role = 'home' AND d.dot_id IS NOT NULL THEN 'team' ELSE 'duty' END,
        CASE WHEN d.role = 'home' AND d.dot_id IS NOT NULL THEN d.dot_id ELSE d.id END,
        'in', 'wake', j.value, NULL, NULL, COALESCE(d.updated_at, d.created_at), NULL, NULL
      FROM duties d
      JOIN json_each(d.wake_reasons) j
      WHERE json_valid(d.wake_reasons) AND json_type(d.wake_reasons) = 'array'
        AND typeof(j.value) = 'text' AND trim(j.value) <> ''
      ORDER BY d.id, CAST(j.key AS INTEGER);

      CREATE TABLE runs_v22 (
        id INTEGER PRIMARY KEY,
        kind TEXT NOT NULL CHECK (kind IN ('agent', 'routine', 'duty', 'team')),
        name TEXT NOT NULL,
        tool TEXT,
        model TEXT,
        status TEXT NOT NULL DEFAULT 'running' CHECK (status IN ('running', 'ok', 'issues', 'error', 'skipped')),
        exit_code INTEGER,
        dry_run INTEGER NOT NULL DEFAULT 0,
        started_at TEXT NOT NULL,
        ended_at TEXT,
        duration_ms INTEGER,
        log_dir TEXT,
        summary TEXT NOT NULL DEFAULT '',
        pid INTEGER,
        work_dir TEXT,
        notify TEXT,
        preflight_required INTEGER NOT NULL DEFAULT 0,
        duty_id TEXT REFERENCES duties (id) ON DELETE CASCADE,
        team_id TEXT REFERENCES teams (id) ON DELETE CASCADE,
        actions TEXT NOT NULL DEFAULT '[]',
        next_check_at TEXT,
        deep INTEGER NOT NULL DEFAULT 0,
        tier TEXT
      );

      INSERT INTO runs_v22 (
        id, kind, name, tool, model, status, exit_code, dry_run,
        started_at, ended_at, duration_ms, log_dir, summary, pid, work_dir, notify,
        preflight_required, duty_id, team_id, actions, next_check_at, deep, tier
      )
      SELECT
        r.id,
        CASE WHEN r.kind = 'duty' AND h.id IS NOT NULL THEN 'team' ELSE r.kind END,
        CASE WHEN r.kind = 'duty' AND h.id IS NOT NULL THEN COALESCE(t.name, r.name) ELSE r.name END,
        r.tool, r.model, r.status, r.exit_code, r.dry_run,
        r.started_at, r.ended_at, r.duration_ms, r.log_dir, r.summary, r.pid, r.work_dir,
        CASE WHEN r.notify LIKE 'duty:%' AND EXISTS (SELECT 1 FROM duties hd WHERE hd.id = substr(r.notify, 6) AND hd.role = 'home' AND hd.dot_id IS NOT NULL)
          THEN 'team:' || (SELECT hd.dot_id FROM duties hd WHERE hd.id = substr(r.notify, 6) AND hd.role = 'home' LIMIT 1)
          ELSE r.notify END,
        r.preflight_required,
        CASE WHEN r.kind = 'duty' AND h.id IS NOT NULL THEN NULL ELSE r.duty_id END,
        CASE WHEN r.kind = 'duty' AND h.id IS NOT NULL THEN h.dot_id ELSE NULL END,
        r.actions, r.next_check_at, r.deep, r.tier
      FROM runs r
      LEFT JOIN duties h ON h.id = r.duty_id AND h.role = 'home' AND h.dot_id IS NOT NULL
      LEFT JOIN teams t ON t.id = h.dot_id
      ORDER BY r.id;

      DROP TABLE runs;
      ALTER TABLE runs_v22 RENAME TO runs;
      CREATE INDEX runs_kind_name_started ON runs (kind, name, started_at);
      CREATE INDEX runs_duty_id ON runs (duty_id, id);
      CREATE INDEX runs_team_id ON runs (team_id, id);

      CREATE TABLE duties_v22 (
        id TEXT PRIMARY KEY,
        title TEXT NOT NULL,
        goal TEXT NOT NULL,
        persona TEXT,
        size TEXT CHECK (size IN ('small', 'medium', 'large')),
        mode TEXT NOT NULL DEFAULT 'read' CHECK (mode IN ('read', 'write')),
        project TEXT,
        assignee TEXT,
        status TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'paused', 'done')),
        next_check_at TEXT,
        last_run_at TEXT,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        awaiting_reply INTEGER NOT NULL DEFAULT 0,
        team_id TEXT REFERENCES teams (id) ON DELETE SET NULL,
        session_id TEXT,
        session_started_at TEXT,
        timeout_minutes INTEGER,
        deep_size TEXT CHECK (deep_size IN ('small', 'medium', 'large')),
        deep_allow_paid INTEGER NOT NULL DEFAULT 0,
        deep_max_per_hour INTEGER NOT NULL DEFAULT 4,
        digest TEXT
      );

      INSERT INTO duties_v22 (
        id, title, goal, persona, size, mode, project, assignee, status,
        next_check_at, last_run_at, created_at, updated_at, awaiting_reply,
        team_id, session_id, session_started_at, timeout_minutes,
        deep_size, deep_allow_paid, deep_max_per_hour, digest
      )
      SELECT
        id, title, goal, persona, size, mode, project, assignee, status,
        next_check_at, last_run_at, created_at, updated_at, awaiting_reply,
        dot_id, session_id, session_started_at, timeout_minutes,
        deep_size, deep_allow_paid, deep_max_per_hour, digest
      FROM duties
      WHERE role <> 'home';

      DROP TABLE duties;
      ALTER TABLE duties_v22 RENAME TO duties;
      CREATE INDEX duties_due ON duties (status, next_check_at);
      CREATE INDEX duties_team ON duties (team_id);

      CREATE TABLE watches_v22 (
        id TEXT PRIMARY KEY,
        team_id TEXT NOT NULL REFERENCES teams (id) ON DELETE CASCADE,
        name TEXT NOT NULL,
        command TEXT NOT NULL,
        every_minutes INTEGER NOT NULL DEFAULT 15 CHECK (every_minutes BETWEEN 5 AND 1440),
        last_output TEXT,
        last_hash TEXT,
        last_run_at TEXT,
        next_run_at TEXT,
        last_error TEXT,
        error_count INTEGER NOT NULL DEFAULT 0,
        failure_notified INTEGER NOT NULL DEFAULT 0,
        last_change_at TEXT,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        status TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'paused'))
      );

      INSERT INTO watches_v22 (
        id, team_id, name, command, every_minutes, last_output, last_hash, last_run_at,
        next_run_at, last_error, error_count, failure_notified, last_change_at,
        created_at, updated_at, status
      )
      SELECT
        id, dot_id, name, command, every_minutes, last_output, last_hash, last_run_at,
        next_run_at, last_error, error_count, failure_notified, last_change_at,
        created_at, updated_at, status
      FROM watches;

      DROP TABLE watches;
      ALTER TABLE watches_v22 RENAME TO watches;
      CREATE INDEX watches_due ON watches (status, next_run_at);
      CREATE INDEX watches_team ON watches (team_id);

      UPDATE memory SET scope = 'team:' || substr(scope, 5) WHERE scope LIKE 'dot:%';
      UPDATE memory SET author = 'team:' || substr(author, 5) WHERE author LIKE 'dot:%';

      DROP TABLE run_events;
      DROP TABLE duty_messages;
      DROP TABLE dots;

      CREATE TRIGGER messages_delete_run AFTER DELETE ON runs BEGIN
        DELETE FROM messages WHERE owner_kind = 'run' AND owner_id = CAST(old.id AS TEXT);
      END;
      CREATE TRIGGER messages_delete_duty AFTER DELETE ON duties BEGIN
        DELETE FROM messages WHERE owner_kind = 'duty' AND owner_id = old.id;
      END;
      CREATE TRIGGER messages_delete_team AFTER DELETE ON teams BEGIN
        DELETE FROM messages WHERE owner_kind = 'team' AND owner_id = old.id;
      END;
    `,
  },
  {
    version: 23,
    // Add persistent members (with at most one lead per team), attribute runs and duties to members,
    // allow mailbox owner kind 'member' and run kind 'member', and move team persona/size/mode onto the lead.
    disableForeignKeys: true,
    sql: `
      CREATE TABLE members (
        id TEXT PRIMARY KEY,
        name TEXT NOT NULL UNIQUE,
        team_id TEXT REFERENCES teams (id) ON DELETE SET NULL,
        role TEXT,
        lead INTEGER NOT NULL DEFAULT 0 CHECK (lead IN (0, 1)),
        size TEXT CHECK (size IN ('small', 'medium', 'large')),
        mode TEXT CHECK (mode IN ('read', 'write')),
        paused_at TEXT,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        CHECK (lead = 0 OR team_id IS NOT NULL)
      );
      CREATE INDEX members_team ON members (team_id);
      CREATE UNIQUE INDEX members_team_lead ON members (team_id) WHERE lead = 1 AND team_id IS NOT NULL;

      INSERT INTO members (id, name, team_id, role, lead, size, mode, paused_at, created_at, updated_at)
      SELECT
        lower(hex(randomblob(4))),
        t.name,
        t.id,
        t.persona,
        1,
        t.size,
        t.mode,
        NULL,
        t.created_at,
        t.updated_at
      FROM teams t;

      CREATE TABLE teams_v23 (
        id TEXT PRIMARY KEY,
        name TEXT NOT NULL UNIQUE,
        goal TEXT NOT NULL DEFAULT '',
        rules TEXT NOT NULL DEFAULT '',
        brief_at TEXT,
        last_brief_on TEXT,
        paused_at TEXT,
        session_id TEXT,
        session_started_at TEXT,
        digest TEXT,
        next_check_at TEXT,
        timeout_minutes INTEGER,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );

      INSERT INTO teams_v23 (
        id, name, goal, rules, brief_at, last_brief_on, paused_at,
        session_id, session_started_at, digest, next_check_at, timeout_minutes, created_at, updated_at
      )
      SELECT
        id, name, goal, rules, brief_at, last_brief_on, paused_at,
        session_id, session_started_at, digest, next_check_at, timeout_minutes, created_at, updated_at
      FROM teams;

      DROP TABLE teams;
      ALTER TABLE teams_v23 RENAME TO teams;
      CREATE INDEX teams_due ON teams (paused_at, next_check_at);

      CREATE TABLE duties_v23 (
        id TEXT PRIMARY KEY,
        title TEXT NOT NULL,
        goal TEXT NOT NULL,
        persona TEXT,
        size TEXT CHECK (size IN ('small', 'medium', 'large')),
        mode TEXT NOT NULL DEFAULT 'read' CHECK (mode IN ('read', 'write')),
        project TEXT,
        assignee TEXT,
        status TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'paused', 'done')),
        next_check_at TEXT,
        last_run_at TEXT,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        awaiting_reply INTEGER NOT NULL DEFAULT 0,
        member_id TEXT REFERENCES members (id) ON DELETE SET NULL,
        session_id TEXT,
        session_started_at TEXT,
        timeout_minutes INTEGER,
        deep_size TEXT CHECK (deep_size IN ('small', 'medium', 'large')),
        deep_allow_paid INTEGER NOT NULL DEFAULT 0,
        deep_max_per_hour INTEGER NOT NULL DEFAULT 4,
        digest TEXT
      );

      INSERT INTO duties_v23 (
        id, title, goal, persona, size, mode, project, assignee, status,
        next_check_at, last_run_at, created_at, updated_at, awaiting_reply,
        member_id, session_id, session_started_at, timeout_minutes,
        deep_size, deep_allow_paid, deep_max_per_hour, digest
      )
      SELECT
        d.id, d.title, d.goal, d.persona, d.size, d.mode, d.project, d.assignee, d.status,
        d.next_check_at, d.last_run_at, d.created_at, d.updated_at, d.awaiting_reply,
        m.id, d.session_id, d.session_started_at, d.timeout_minutes,
        d.deep_size, d.deep_allow_paid, d.deep_max_per_hour, d.digest
      FROM duties d
      LEFT JOIN members m ON m.team_id = d.team_id AND m.lead = 1;

      DROP TABLE duties;
      ALTER TABLE duties_v23 RENAME TO duties;
      CREATE INDEX duties_due ON duties (status, next_check_at);
      CREATE INDEX duties_member ON duties (member_id);

      CREATE TABLE runs_v23 (
        id INTEGER PRIMARY KEY,
        kind TEXT NOT NULL CHECK (kind IN ('agent', 'routine', 'duty', 'team', 'member')),
        name TEXT NOT NULL,
        tool TEXT,
        model TEXT,
        status TEXT NOT NULL DEFAULT 'running' CHECK (status IN ('running', 'ok', 'issues', 'error', 'skipped')),
        exit_code INTEGER,
        dry_run INTEGER NOT NULL DEFAULT 0,
        started_at TEXT NOT NULL,
        ended_at TEXT,
        duration_ms INTEGER,
        log_dir TEXT,
        summary TEXT NOT NULL DEFAULT '',
        pid INTEGER,
        work_dir TEXT,
        notify TEXT,
        preflight_required INTEGER NOT NULL DEFAULT 0,
        duty_id TEXT REFERENCES duties (id) ON DELETE CASCADE,
        team_id TEXT REFERENCES teams (id) ON DELETE CASCADE,
        member_id TEXT REFERENCES members (id) ON DELETE SET NULL,
        actions TEXT NOT NULL DEFAULT '[]',
        next_check_at TEXT,
        deep INTEGER NOT NULL DEFAULT 0,
        tier TEXT
      );

      INSERT INTO runs_v23 (
        id, kind, name, tool, model, status, exit_code, dry_run,
        started_at, ended_at, duration_ms, log_dir, summary, pid, work_dir, notify,
        preflight_required, duty_id, team_id, member_id, actions, next_check_at, deep, tier
      )
      SELECT
        r.id, r.kind, r.name, r.tool, r.model, r.status, r.exit_code, r.dry_run,
        r.started_at, r.ended_at, r.duration_ms, r.log_dir, r.summary, r.pid, r.work_dir, r.notify,
        r.preflight_required, r.duty_id, r.team_id,
        CASE WHEN r.kind = 'team' AND r.team_id IS NOT NULL THEN m.id ELSE NULL END,
        r.actions, r.next_check_at, r.deep, r.tier
      FROM runs r
      LEFT JOIN members m ON m.team_id = r.team_id AND m.lead = 1
      ORDER BY r.id;

      DROP TABLE runs;
      ALTER TABLE runs_v23 RENAME TO runs;
      CREATE INDEX runs_kind_name_started ON runs (kind, name, started_at);
      CREATE INDEX runs_duty_id ON runs (duty_id, id);
      CREATE INDEX runs_team_id ON runs (team_id, id);
      CREATE INDEX runs_member_id ON runs (member_id, id);

      CREATE TABLE messages_v23 (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        owner_kind TEXT NOT NULL CHECK (owner_kind IN ('run', 'duty', 'team', 'member')),
        owner_id TEXT NOT NULL,
        direction TEXT NOT NULL CHECK (direction IN ('in', 'out')),
        kind TEXT NOT NULL CHECK (kind IN ('started', 'finished', 'blocked', 'question', 'note', 'reply', 'message', 'error', 'update', 'wake')),
        text TEXT NOT NULL,
        author TEXT,
        ref TEXT,
        at TEXT NOT NULL,
        read_at TEXT,
        delivered_at TEXT
      );

      INSERT INTO messages_v23 (id, owner_kind, owner_id, direction, kind, text, author, ref, at, read_at, delivered_at)
      SELECT id, owner_kind, owner_id, direction, kind, text, author, ref, at, read_at, delivered_at
      FROM messages
      ORDER BY id;

      DROP TABLE messages;
      ALTER TABLE messages_v23 RENAME TO messages;
      CREATE INDEX messages_owner ON messages (owner_kind, owner_id, id);
      CREATE INDEX messages_unread ON messages (owner_kind, owner_id, direction, read_at, id);
      CREATE INDEX messages_undelivered ON messages (direction, delivered_at, id);
      CREATE INDEX messages_ref ON messages (ref);

      CREATE TRIGGER messages_delete_run AFTER DELETE ON runs BEGIN
        DELETE FROM messages WHERE owner_kind = 'run' AND owner_id = CAST(old.id AS TEXT);
      END;
      CREATE TRIGGER messages_delete_duty AFTER DELETE ON duties BEGIN
        DELETE FROM messages WHERE owner_kind = 'duty' AND owner_id = old.id;
      END;
      CREATE TRIGGER messages_delete_team AFTER DELETE ON teams BEGIN
        DELETE FROM messages WHERE owner_kind = 'team' AND owner_id = old.id;
      END;
      CREATE TRIGGER messages_delete_member AFTER DELETE ON members BEGIN
        DELETE FROM messages WHERE owner_kind = 'member' AND owner_id = old.id;
      END;
      CREATE TRIGGER members_clear_lead_on_team_delete BEFORE DELETE ON teams BEGIN
        UPDATE members SET lead = 0 WHERE team_id = old.id;
      END;
    `,
  },
  {
    version: 24,
    // Merge routines and duties into recurring_tasks (rt- IDs), unify runs kind 'task' with task_id,
    // mailbox owner 'task', and duty: memory/report references -> task:.
    disableForeignKeys: true,
    sql: `
      DROP TRIGGER IF EXISTS messages_delete_run;
      DROP TRIGGER IF EXISTS messages_delete_duty;
      DROP TRIGGER IF EXISTS messages_delete_team;
      DROP TRIGGER IF EXISTS messages_delete_member;

      CREATE TABLE recurring_tasks (
        id TEXT PRIMARY KEY,
        name TEXT UNIQUE,
        title TEXT NOT NULL,
        goal TEXT NOT NULL DEFAULT '',
        member_id TEXT REFERENCES members (id) ON DELETE SET NULL,
        persona TEXT,
        schedule TEXT,
        every_minutes INTEGER CHECK (every_minutes IS NULL OR every_minutes BETWEEN 1 AND 10080),
        collect TEXT,
        collect_timeout_minutes INTEGER,
        prompt_file TEXT,
        project TEXT,
        assignee TEXT,
        mode TEXT NOT NULL DEFAULT 'read' CHECK (mode IN ('read', 'write')),
        size TEXT CHECK (size IN ('small', 'medium', 'large')),
        tool TEXT,
        model TEXT,
        effort TEXT,
        allowed_tools TEXT NOT NULL DEFAULT '[]',
        disallowed_tools TEXT NOT NULL DEFAULT '[]',
        timeout_minutes INTEGER,
        deep_size TEXT CHECK (deep_size IN ('small', 'medium', 'large')),
        deep_allow_paid INTEGER NOT NULL DEFAULT 0,
        deep_max_per_hour INTEGER NOT NULL DEFAULT 4,
        status TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'paused', 'done', 'retired')),
        next_check_at TEXT,
        last_run_at TEXT,
        awaiting_reply INTEGER NOT NULL DEFAULT 0,
        session_id TEXT,
        session_started_at TEXT,
        digest TEXT,
        source TEXT NOT NULL DEFAULT 'store',
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );

      INSERT OR IGNORE INTO members (id, name, team_id, role, lead, created_at, updated_at)
      SELECT '00000000',
             CASE WHEN EXISTS (SELECT 1 FROM members WHERE name = 'Default') THEN 'Default migrated' ELSE 'Default' END,
             NULL, NULL, 0,
             COALESCE((SELECT MIN(created_at) FROM duties WHERE member_id IS NULL), strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
             COALESCE((SELECT MAX(updated_at) FROM duties WHERE member_id IS NULL), strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
      WHERE EXISTS (SELECT 1 FROM duties WHERE member_id IS NULL);

      INSERT INTO recurring_tasks (
        id, title, goal, member_id, persona, project, assignee, mode, size,
        timeout_minutes, deep_size, deep_allow_paid, deep_max_per_hour,
        status, next_check_at, last_run_at, awaiting_reply,
        session_id, session_started_at, digest, source, created_at, updated_at
      )
      SELECT
        CASE WHEN id LIKE 'rt-%' THEN id ELSE 'rt-' || id END,
        title, goal, COALESCE(member_id, '00000000'), persona, project, assignee, mode, size,
        timeout_minutes, deep_size, deep_allow_paid, deep_max_per_hour,
        status, next_check_at, last_run_at, awaiting_reply,
        session_id, session_started_at, digest, 'store', created_at, updated_at
      FROM duties;

      CREATE INDEX recurring_tasks_due ON recurring_tasks (status, next_check_at);
      CREATE INDEX recurring_tasks_member ON recurring_tasks (member_id);
      CREATE INDEX recurring_tasks_source ON recurring_tasks (source);

      CREATE TABLE runs_v24 (
        id INTEGER PRIMARY KEY,
        kind TEXT NOT NULL CHECK (kind IN ('agent', 'task', 'team', 'member')),
        name TEXT NOT NULL,
        tool TEXT,
        model TEXT,
        status TEXT NOT NULL DEFAULT 'running' CHECK (status IN ('running', 'ok', 'issues', 'error', 'skipped')),
        exit_code INTEGER,
        dry_run INTEGER NOT NULL DEFAULT 0,
        started_at TEXT NOT NULL,
        ended_at TEXT,
        duration_ms INTEGER,
        log_dir TEXT,
        summary TEXT NOT NULL DEFAULT '',
        pid INTEGER,
        work_dir TEXT,
        notify TEXT,
        preflight_required INTEGER NOT NULL DEFAULT 0,
        task_id TEXT REFERENCES recurring_tasks (id) ON DELETE CASCADE,
        team_id TEXT REFERENCES teams (id) ON DELETE CASCADE,
        member_id TEXT REFERENCES members (id) ON DELETE SET NULL,
        actions TEXT NOT NULL DEFAULT '[]',
        next_check_at TEXT,
        deep INTEGER NOT NULL DEFAULT 0,
        tier TEXT
      );

      INSERT INTO runs_v24 (
        id, kind, name, tool, model, status, exit_code, dry_run,
        started_at, ended_at, duration_ms, log_dir, summary, pid, work_dir, notify,
        preflight_required, task_id, team_id, member_id, actions, next_check_at, deep, tier
      )
      SELECT
        r.id,
        CASE WHEN r.kind IN ('routine', 'duty') THEN 'task' ELSE r.kind END,
        r.name, r.tool, r.model, r.status, r.exit_code, r.dry_run,
        r.started_at, r.ended_at, r.duration_ms, r.log_dir, r.summary, r.pid, r.work_dir,
        CASE WHEN r.notify LIKE 'duty:%'
          THEN 'task:' || CASE WHEN substr(r.notify, 6) LIKE 'rt-%' THEN substr(r.notify, 6) ELSE 'rt-' || substr(r.notify, 6) END
          ELSE r.notify END,
        r.preflight_required,
        CASE WHEN r.kind = 'duty' AND r.duty_id IS NOT NULL
          THEN CASE WHEN r.duty_id LIKE 'rt-%' THEN r.duty_id ELSE 'rt-' || r.duty_id END
          ELSE NULL END,
        r.team_id,
        COALESCE(r.member_id, CASE WHEN r.kind = 'duty' AND r.duty_id IS NOT NULL
          THEN (SELECT d.member_id FROM duties d WHERE d.id = r.duty_id) ELSE NULL END),
        r.actions, r.next_check_at, r.deep, r.tier
      FROM runs r
      ORDER BY r.id;

      DROP TABLE runs;
      ALTER TABLE runs_v24 RENAME TO runs;
      CREATE INDEX runs_kind_name_started ON runs (kind, name, started_at);
      CREATE INDEX runs_task_id ON runs (task_id, id);
      CREATE INDEX runs_team_id ON runs (team_id, id);
      CREATE INDEX runs_member_id ON runs (member_id, id);

      CREATE TABLE messages_v24 (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        owner_kind TEXT NOT NULL CHECK (owner_kind IN ('run', 'task', 'team', 'member')),
        owner_id TEXT NOT NULL,
        direction TEXT NOT NULL CHECK (direction IN ('in', 'out')),
        kind TEXT NOT NULL CHECK (kind IN ('started', 'finished', 'blocked', 'question', 'note', 'reply', 'message', 'error', 'update', 'wake')),
        text TEXT NOT NULL,
        author TEXT,
        ref TEXT,
        at TEXT NOT NULL,
        read_at TEXT,
        delivered_at TEXT
      );

      INSERT INTO messages_v24 (id, owner_kind, owner_id, direction, kind, text, author, ref, at, read_at, delivered_at)
      SELECT
        id,
        CASE WHEN owner_kind = 'duty' THEN 'task' ELSE owner_kind END,
        CASE WHEN owner_kind = 'duty'
          THEN CASE WHEN owner_id LIKE 'rt-%' THEN owner_id ELSE 'rt-' || owner_id END
          ELSE owner_id END,
        direction, kind, text, author, ref, at, read_at, delivered_at
      FROM messages
      ORDER BY id;

      DROP TABLE messages;
      ALTER TABLE messages_v24 RENAME TO messages;
      CREATE INDEX messages_owner ON messages (owner_kind, owner_id, id);
      CREATE INDEX messages_unread ON messages (owner_kind, owner_id, direction, read_at, id);
      CREATE INDEX messages_undelivered ON messages (direction, delivered_at, id);
      CREATE INDEX messages_ref ON messages (ref);

      UPDATE memory
        SET scope = 'task:' || CASE WHEN substr(scope, 6) LIKE 'rt-%' THEN substr(scope, 6) ELSE 'rt-' || substr(scope, 6) END
        WHERE scope LIKE 'duty:%';
      UPDATE memory
        SET author = 'task:' || CASE WHEN substr(author, 6) LIKE 'rt-%' THEN substr(author, 6) ELSE 'rt-' || substr(author, 6) END
        WHERE author LIKE 'duty:%';
      UPDATE reports
        SET source = 'task:' || CASE WHEN substr(source, 6) LIKE 'rt-%' THEN substr(source, 6) ELSE 'rt-' || substr(source, 6) END
        WHERE source LIKE 'duty:%';

      DROP TABLE duties;

      DROP TRIGGER IF EXISTS messages_delete_run;
      DROP TRIGGER IF EXISTS messages_delete_task;
      DROP TRIGGER IF EXISTS messages_delete_team;
      DROP TRIGGER IF EXISTS messages_delete_member;

      CREATE TRIGGER messages_delete_run AFTER DELETE ON runs BEGIN
        DELETE FROM messages WHERE owner_kind = 'run' AND owner_id = CAST(old.id AS TEXT);
      END;
      CREATE TRIGGER messages_delete_task AFTER DELETE ON recurring_tasks BEGIN
        DELETE FROM messages WHERE owner_kind = 'task' AND owner_id = old.id;
      END;
      CREATE TRIGGER messages_delete_team AFTER DELETE ON teams BEGIN
        DELETE FROM messages WHERE owner_kind = 'team' AND owner_id = old.id;
      END;
      CREATE TRIGGER messages_delete_member AFTER DELETE ON members BEGIN
        DELETE FROM messages WHERE owner_kind = 'member' AND owner_id = old.id;
      END;
    `,
  },
  {
    version: 25,
    // Merge recurring_tasks into tasks (one task model, optional recurrence, unified 8-hex IDs,
    // member_id FK assignee, unified status set open/in_progress/paused/done/retired), record
    // rt-* -> new id mapping in task_id_map, rewrite all references, and add sync tables
    // (task_refs, sync_outbox, sync_cursors).
    disableForeignKeys: true,
    run(db) {
      const nextHexId = (used) => {
        for (;;) {
          const candidate = randomUUID().replaceAll('-', '').slice(0, 8);
          if (!used.has(candidate)) { used.add(candidate); return candidate; }
        }
      };

      db.exec(`
        DROP TRIGGER IF EXISTS messages_delete_run;
        DROP TRIGGER IF EXISTS messages_delete_task;
        DROP TRIGGER IF EXISTS messages_delete_team;
        DROP TRIGGER IF EXISTS messages_delete_member;

        CREATE TABLE tasks_v25 (
          id TEXT PRIMARY KEY,
          name TEXT UNIQUE,
          project TEXT,
          title TEXT NOT NULL,
          notes TEXT NOT NULL DEFAULT '',
          goal TEXT NOT NULL DEFAULT '',
          status TEXT NOT NULL DEFAULT 'open' CHECK (status IN ('open', 'in_progress', 'paused', 'done', 'retired')),
          priority TEXT NOT NULL DEFAULT 'medium' CHECK (priority IN ('high', 'medium', 'low')),
          member_id TEXT REFERENCES members (id) ON DELETE SET NULL,
          due TEXT,
          done_at TEXT,
          recurrence TEXT CHECK (recurrence IS NULL OR recurrence IN ('schedule', 'every_minutes', 'adaptive')),
          schedule TEXT,
          every_minutes INTEGER CHECK (every_minutes IS NULL OR every_minutes BETWEEN 1 AND 10080),
          persona TEXT,
          collect TEXT,
          collect_timeout_minutes INTEGER,
          prompt_file TEXT,
          mode TEXT NOT NULL DEFAULT 'read' CHECK (mode IN ('read', 'write')),
          size TEXT CHECK (size IS NULL OR size IN ('small', 'medium', 'large')),
          tool TEXT,
          model TEXT,
          effort TEXT,
          allowed_tools TEXT NOT NULL DEFAULT '[]',
          disallowed_tools TEXT NOT NULL DEFAULT '[]',
          timeout_minutes INTEGER,
          deep_size TEXT CHECK (deep_size IS NULL OR deep_size IN ('small', 'medium', 'large')),
          deep_allow_paid INTEGER NOT NULL DEFAULT 0,
          deep_max_per_hour INTEGER NOT NULL DEFAULT 4,
          next_check_at TEXT,
          last_run_at TEXT,
          awaiting_reply INTEGER NOT NULL DEFAULT 0,
          session_id TEXT,
          session_started_at TEXT,
          digest TEXT,
          source TEXT NOT NULL DEFAULT 'store',
          created_at TEXT NOT NULL,
          updated_at TEXT NOT NULL,
          CHECK (
            (recurrence IS NULL AND schedule IS NULL AND every_minutes IS NULL)
            OR (recurrence = 'schedule' AND schedule IS NOT NULL AND every_minutes IS NULL)
            OR (recurrence = 'every_minutes' AND every_minutes IS NOT NULL AND schedule IS NULL)
            OR (recurrence = 'adaptive' AND schedule IS NULL AND every_minutes IS NULL)
          )
        );

        CREATE TABLE task_id_map (
          old_id TEXT PRIMARY KEY,
          task_id TEXT NOT NULL REFERENCES tasks (id) ON DELETE CASCADE
        );
        CREATE INDEX task_id_map_task ON task_id_map (task_id);

        CREATE TABLE task_refs (
          task_id TEXT NOT NULL REFERENCES tasks (id) ON DELETE CASCADE,
          extension TEXT NOT NULL,
          ref TEXT NOT NULL,
          updated_at TEXT NOT NULL,
          PRIMARY KEY (task_id, extension),
          UNIQUE (extension, ref)
        );
        CREATE INDEX task_refs_ext_ref ON task_refs (extension, ref);

        CREATE TABLE sync_outbox (
          id INTEGER PRIMARY KEY AUTOINCREMENT,
          extension TEXT NOT NULL,
          op TEXT NOT NULL CHECK (op IN ('upsert_task', 'comment_task', 'publish_report')),
          task_id TEXT REFERENCES tasks (id) ON DELETE CASCADE,
          payload TEXT NOT NULL DEFAULT '{}',
          attempts INTEGER NOT NULL DEFAULT 0,
          last_error TEXT,
          next_attempt_at TEXT NOT NULL,
          created_at TEXT NOT NULL,
          delivered_at TEXT
        );
        CREATE INDEX sync_outbox_pending ON sync_outbox (delivered_at, next_attempt_at, id);
        CREATE INDEX sync_outbox_ext_task ON sync_outbox (extension, task_id, delivered_at);

        CREATE TABLE sync_cursors (
          extension TEXT PRIMARY KEY,
          cursor TEXT,
          updated_at TEXT NOT NULL
        );
      `);

      const members = db.prepare('SELECT id, name FROM members').all();
      const memberById = new Set(members.map((m) => m.id));
      const memberByName = new Map(members.map((m) => [m.name, m.id]));
      const usedMemberIds = new Set(memberById);
      const insertMember = db.prepare(
        'INSERT INTO members (id, name, team_id, role, lead, created_at, updated_at) VALUES (?, ?, NULL, NULL, 0, ?, ?)',
      );

      const oldTasks = db.prepare('SELECT * FROM tasks ORDER BY created_at, rowid').all();
      const usedTaskIds = new Set(oldTasks.map((t) => t.id));
      const insertOneOff = db.prepare(`INSERT INTO tasks_v25
        (id, project, title, notes, status, priority, member_id, due, done_at, source, created_at, updated_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 'store', ?, ?)`);

      for (const row of oldTasks) {
        const assignee = typeof row.assignee === 'string' ? row.assignee.trim() : '';
        let memberId = null;
        if (assignee) {
          if (memberById.has(assignee)) memberId = assignee;
          else if (memberByName.has(assignee)) memberId = memberByName.get(assignee);
          else {
            memberId = nextHexId(usedMemberIds);
            insertMember.run(memberId, assignee, row.created_at, row.updated_at);
            memberById.add(memberId);
            memberByName.set(assignee, memberId);
          }
        }
        insertOneOff.run(
          row.id, row.project, row.title, row.notes ?? '', row.status, row.priority ?? 'medium',
          memberId, row.due ?? null, row.done_at ?? null, row.created_at, row.updated_at,
        );
      }

      const oldRecurring = db.prepare('SELECT * FROM recurring_tasks ORDER BY created_at, id').all();
      const insertRecurring = db.prepare(`INSERT INTO tasks_v25
        (id, name, project, title, notes, goal, status, priority, member_id, due, done_at,
         recurrence, schedule, every_minutes, persona, collect, collect_timeout_minutes, prompt_file,
         mode, size, tool, model, effort, allowed_tools, disallowed_tools, timeout_minutes,
         deep_size, deep_allow_paid, deep_max_per_hour, next_check_at, last_run_at,
         awaiting_reply, session_id, session_started_at, digest, source, created_at, updated_at)
        VALUES (?, ?, ?, ?, '', ?, ?, 'medium', ?, NULL, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`);
      const insertMap = db.prepare('INSERT INTO task_id_map (old_id, task_id) VALUES (?, ?)');

      for (const rt of oldRecurring) {
        const stripped = rt.id.startsWith('rt-') ? rt.id.slice(3) : rt.id;
        let newId;
        if (/^[a-f0-9]{8}$/.test(stripped) && !usedTaskIds.has(stripped)) {
          newId = stripped;
          usedTaskIds.add(newId);
        } else {
          newId = nextHexId(usedTaskIds);
        }
        const recurrence = rt.schedule ? 'schedule' : rt.every_minutes !== null ? 'every_minutes' : 'adaptive';
        const status = rt.status === 'active' ? 'open' : rt.status;
        const doneAt = status === 'done' ? rt.updated_at : null;
        insertRecurring.run(
          newId, rt.name ?? null, rt.project ?? null, rt.title, rt.goal ?? '', status,
          rt.member_id ?? null, doneAt, recurrence, rt.schedule ?? null, rt.every_minutes ?? null,
          rt.persona ?? null, rt.collect ?? null, rt.collect_timeout_minutes ?? null, rt.prompt_file ?? null,
          rt.mode ?? 'read', rt.size ?? null, rt.tool ?? null, rt.model ?? null, rt.effort ?? null,
          rt.allowed_tools ?? '[]', rt.disallowed_tools ?? '[]', rt.timeout_minutes ?? null,
          rt.deep_size ?? null, rt.deep_allow_paid ?? 0, rt.deep_max_per_hour ?? 4,
          rt.next_check_at ?? null, rt.last_run_at ?? null, rt.awaiting_reply ?? 0,
          rt.session_id ?? null, rt.session_started_at ?? null, rt.digest ?? null,
          rt.source ?? 'store', rt.created_at, rt.updated_at,
        );
        if (newId !== rt.id) insertMap.run(rt.id, newId);
      }

      db.exec(`
        UPDATE messages
          SET owner_id = (SELECT task_id FROM task_id_map WHERE old_id = messages.owner_id)
          WHERE owner_kind = 'task' AND owner_id IN (SELECT old_id FROM task_id_map);

        UPDATE memory
          SET scope = 'task:' || (SELECT task_id FROM task_id_map WHERE old_id = substr(memory.scope, 6))
          WHERE scope LIKE 'task:%' AND substr(scope, 6) IN (SELECT old_id FROM task_id_map);

        UPDATE memory
          SET author = 'task:' || (SELECT task_id FROM task_id_map WHERE old_id = substr(memory.author, 6))
          WHERE author LIKE 'task:%' AND substr(author, 6) IN (SELECT old_id FROM task_id_map);

        UPDATE reports
          SET source = 'task:' || (SELECT task_id FROM task_id_map WHERE old_id = substr(reports.source, 6))
          WHERE source LIKE 'task:%' AND substr(source, 6) IN (SELECT old_id FROM task_id_map);

        UPDATE findings
          SET task_id = (SELECT task_id FROM task_id_map WHERE old_id = findings.task_id)
          WHERE task_id IN (SELECT old_id FROM task_id_map);

        CREATE TABLE runs_v25 (
          id INTEGER PRIMARY KEY,
          kind TEXT NOT NULL CHECK (kind IN ('agent', 'task', 'team', 'member')),
          name TEXT NOT NULL,
          tool TEXT,
          model TEXT,
          status TEXT NOT NULL DEFAULT 'running' CHECK (status IN ('running', 'ok', 'issues', 'error', 'skipped')),
          exit_code INTEGER,
          dry_run INTEGER NOT NULL DEFAULT 0,
          started_at TEXT NOT NULL,
          ended_at TEXT,
          duration_ms INTEGER,
          log_dir TEXT,
          summary TEXT NOT NULL DEFAULT '',
          pid INTEGER,
          work_dir TEXT,
          notify TEXT,
          preflight_required INTEGER NOT NULL DEFAULT 0,
          task_id TEXT REFERENCES tasks (id) ON DELETE CASCADE,
          team_id TEXT REFERENCES teams (id) ON DELETE CASCADE,
          member_id TEXT REFERENCES members (id) ON DELETE SET NULL,
          actions TEXT NOT NULL DEFAULT '[]',
          next_check_at TEXT,
          deep INTEGER NOT NULL DEFAULT 0,
          tier TEXT
        );

        INSERT INTO runs_v25 (
          id, kind, name, tool, model, status, exit_code, dry_run,
          started_at, ended_at, duration_ms, log_dir, summary, pid, work_dir, notify,
          preflight_required, task_id, team_id, member_id, actions, next_check_at, deep, tier
        )
        SELECT
          r.id, r.kind, r.name, r.tool, r.model, r.status, r.exit_code, r.dry_run,
          r.started_at, r.ended_at, r.duration_ms, r.log_dir, r.summary, r.pid, r.work_dir,
          CASE WHEN r.notify LIKE 'task:%' AND EXISTS (SELECT 1 FROM task_id_map m WHERE m.old_id = substr(r.notify, 6))
            THEN 'task:' || (SELECT m.task_id FROM task_id_map m WHERE m.old_id = substr(r.notify, 6))
            ELSE r.notify END,
          r.preflight_required,
          COALESCE((SELECT m.task_id FROM task_id_map m WHERE m.old_id = r.task_id), r.task_id),
          r.team_id, r.member_id, r.actions, r.next_check_at, r.deep, r.tier
        FROM runs r
        ORDER BY r.id;

        DROP TABLE runs;
        ALTER TABLE runs_v25 RENAME TO runs;
        CREATE INDEX runs_kind_name_started ON runs (kind, name, started_at);
        CREATE INDEX runs_task_id ON runs (task_id, id);
        CREATE INDEX runs_team_id ON runs (team_id, id);
        CREATE INDEX runs_member_id ON runs (member_id, id);

        DROP TABLE recurring_tasks;
        DROP TABLE tasks;
        ALTER TABLE tasks_v25 RENAME TO tasks;
        CREATE INDEX tasks_project_status ON tasks (project, status);
        CREATE INDEX tasks_due ON tasks (recurrence, status, next_check_at);
        CREATE INDEX tasks_member ON tasks (member_id);
        CREATE INDEX tasks_source ON tasks (source);

        CREATE TRIGGER messages_delete_run AFTER DELETE ON runs BEGIN
          DELETE FROM messages WHERE owner_kind = 'run' AND owner_id = CAST(old.id AS TEXT);
        END;
        CREATE TRIGGER messages_delete_task AFTER DELETE ON tasks BEGIN
          DELETE FROM messages WHERE owner_kind = 'task' AND owner_id = old.id;
        END;
        CREATE TRIGGER messages_delete_team AFTER DELETE ON teams BEGIN
          DELETE FROM messages WHERE owner_kind = 'team' AND owner_id = old.id;
        END;
        CREATE TRIGGER messages_delete_member AFTER DELETE ON members BEGIN
          DELETE FROM messages WHERE owner_kind = 'member' AND owner_id = old.id;
        END;
      `);
    },
  },
  {
    // One optional team metric watch (its value before the latest change kept alongside the latest),
    // and pending role-improvement proposals a member may return for the lead or the user to decide on.
    version: 26,
    sql: `
      ALTER TABLE watches ADD COLUMN metric INTEGER NOT NULL DEFAULT 0;
      ALTER TABLE watches ADD COLUMN previous_output TEXT;
      CREATE UNIQUE INDEX watches_team_metric ON watches (team_id) WHERE metric = 1;

      CREATE TABLE role_proposals (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        member_id TEXT NOT NULL REFERENCES members (id) ON DELETE CASCADE,
        text TEXT NOT NULL,
        status TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'approved', 'rejected')),
        created_at TEXT NOT NULL,
        decided_at TEXT,
        decided_by TEXT
      );
      CREATE INDEX role_proposals_member ON role_proposals (member_id, status);
    `,
  },
  {
    // Existing teams gain the built-in daily lead review; an explicit later update may disable it.
    version: 27,
    sql: "UPDATE teams SET brief_at = '09:00' WHERE brief_at IS NULL;",
  },
  {
    // Keep the exact review boundary for activity summaries in the next daily review.
    version: 28,
    sql: 'ALTER TABLE teams ADD COLUMN last_brief_at TEXT;',
  },
  {
    // Distinguish proactive channel messages from replies when enforcing the daily limit.
    version: 29,
    sql: 'ALTER TABLE messages ADD COLUMN proactive INTEGER NOT NULL DEFAULT 0;',
  },
  {
    // Arguments and dispatch state for agent requests queued by another agent.
    version: 30,
    sql: `CREATE TABLE queued_agents (
      run_id INTEGER PRIMARY KEY REFERENCES runs (id) ON DELETE CASCADE,
      task TEXT NOT NULL,
      options TEXT NOT NULL,
      created_at TEXT NOT NULL,
      launched_at TEXT,
      claimed_at TEXT
    );
    CREATE INDEX queued_agents_pending ON queued_agents (launched_at, run_id);`,
  },
  {
    // Record whether messages came from the user, an agent, or internal routing.
    version: 31,
    sql: "ALTER TABLE messages ADD COLUMN origin TEXT NOT NULL DEFAULT 'system' CHECK (origin IN ('user', 'agent', 'system'));",
  },
  {
    // Track outbound deliveries per channel in message_deliveries instead of single-channel columns on messages.
    // Old refs are discarded: replies to messages sent before this version cannot be routed.
    version: 32,
    sql: `CREATE TABLE message_deliveries (
      message_id INTEGER NOT NULL REFERENCES messages(id) ON DELETE CASCADE,
      channel TEXT NOT NULL,
      ref TEXT,
      delivered_at TEXT,
      attempts INTEGER NOT NULL DEFAULT 0,
      last_error TEXT,
      last_attempt_at TEXT,
      PRIMARY KEY (message_id, channel)
    );
    CREATE INDEX message_deliveries_ref ON message_deliveries (channel, ref);
    CREATE INDEX message_deliveries_pending ON message_deliveries (channel, delivered_at, last_attempt_at);
    DROP INDEX messages_ref;
    DROP INDEX messages_undelivered;
    ALTER TABLE messages DROP COLUMN ref;
    ALTER TABLE messages DROP COLUMN delivered_at;
    CREATE INDEX messages_outbound ON messages (direction, owner_kind, kind, id);
    CREATE INDEX messages_run_events ON messages (owner_kind, direction, id);`,
  },
  {
    // Add monotonic change sequences on runs (finishes) and message_deliveries for indexed SSE polling.
    version: 33,
    sql: `ALTER TABLE runs ADD COLUMN ended_seq INTEGER NOT NULL DEFAULT 0;
    UPDATE runs SET ended_seq = id WHERE ended_at IS NOT NULL;
    CREATE INDEX runs_ended_seq ON runs (ended_seq);
    CREATE TRIGGER runs_ended_seq_au AFTER UPDATE OF ended_at ON runs
    WHEN NEW.ended_at IS NOT NULL AND (OLD.ended_at IS NULL OR NEW.ended_at != OLD.ended_at)
    BEGIN
      UPDATE runs SET ended_seq = (SELECT COALESCE(MAX(ended_seq), 0) + 1 FROM runs) WHERE id = NEW.id;
    END;
    CREATE TRIGGER runs_ended_seq_ai AFTER INSERT ON runs
    WHEN NEW.ended_at IS NOT NULL AND NEW.ended_seq = 0
    BEGIN
      UPDATE runs SET ended_seq = (SELECT COALESCE(MAX(ended_seq), 0) + 1 FROM runs) WHERE id = NEW.id;
    END;
    ALTER TABLE message_deliveries ADD COLUMN updated_seq INTEGER NOT NULL DEFAULT 0;
    UPDATE message_deliveries SET updated_seq = rowid;
    CREATE INDEX message_deliveries_seq ON message_deliveries (updated_seq);
    CREATE TRIGGER message_deliveries_seq_ai AFTER INSERT ON message_deliveries
    WHEN NEW.updated_seq = 0
    BEGIN
      UPDATE message_deliveries SET updated_seq = (SELECT COALESCE(MAX(updated_seq), 0) + 1 FROM message_deliveries)
      WHERE message_id = NEW.message_id AND channel = NEW.channel;
    END;
    CREATE TRIGGER message_deliveries_seq_au AFTER UPDATE OF ref, delivered_at, attempts, last_error, last_attempt_at ON message_deliveries
    BEGIN
      UPDATE message_deliveries SET updated_seq = (SELECT COALESCE(MAX(updated_seq), 0) + 1 FROM message_deliveries)
      WHERE message_id = NEW.message_id AND channel = NEW.channel;
    END;`,
  },
  {
    // Store the runner session ID on every run (for all runners with session resume support).
    version: 34,
    sql: `ALTER TABLE runs ADD COLUMN session_id TEXT;
    CREATE INDEX runs_session_id ON runs (session_id) WHERE session_id IS NOT NULL;`,
  },
  {
    // Record per-run token usage, USD cost, and actual model reported by the CLI.
    version: 35,
    sql: `ALTER TABLE runs ADD COLUMN input_tokens INTEGER;
    ALTER TABLE runs ADD COLUMN output_tokens INTEGER;
    ALTER TABLE runs ADD COLUMN cached_tokens INTEGER;
    ALTER TABLE runs ADD COLUMN cost_usd REAL;
    ALTER TABLE runs ADD COLUMN actual_model TEXT;`,
  },
  {
    // Record the runner child's own process group ID (detached spawn) so run_stop/run_steer can signal it directly.
    version: 36,
    sql: 'ALTER TABLE runs ADD COLUMN runner_pgid INTEGER;',
  },
  {
    // Store-backed users, roles, hashed API tokens, and external identities (<provider>:<id>).
    version: 37,
    sql: `CREATE TABLE users (
      name TEXT PRIMARY KEY,
      role TEXT NOT NULL CHECK (role IN ('read', 'operator', 'owner')),
      token_hash TEXT NOT NULL,
      created_at TEXT NOT NULL
    );
    CREATE TABLE user_identities (
      identity TEXT PRIMARY KEY,
      user_name TEXT NOT NULL REFERENCES users (name) ON DELETE CASCADE,
      created_at TEXT NOT NULL
    );
    CREATE INDEX user_identities_user ON user_identities (user_name);`,
  },
  {
    // Store-backed approval requests for risky actions (with updated_seq triggers for SSE)
    // and per-member / per-task approval pattern lists.
    version: 38,
    sql: `CREATE TABLE approvals (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      run_id INTEGER REFERENCES runs (id) ON DELETE SET NULL,
      action TEXT NOT NULL,
      detail TEXT NOT NULL DEFAULT '',
      status TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'approved', 'denied')),
      note TEXT NOT NULL DEFAULT '',
      decided_by TEXT,
      created_at TEXT NOT NULL,
      expires_at TEXT NOT NULL,
      decided_at TEXT,
      updated_seq INTEGER NOT NULL DEFAULT 0
    );
    CREATE INDEX approvals_status ON approvals (status, id);
    CREATE INDEX approvals_run ON approvals (run_id, id);
    CREATE INDEX approvals_updated_seq ON approvals (updated_seq);
    CREATE TRIGGER approvals_seq_ai AFTER INSERT ON approvals
    WHEN NEW.updated_seq = 0
    BEGIN
      UPDATE approvals SET updated_seq = (SELECT COALESCE(MAX(updated_seq), 0) + 1 FROM approvals) WHERE id = NEW.id;
    END;
    CREATE TRIGGER approvals_seq_au AFTER UPDATE OF status, note, decided_by, decided_at ON approvals
    BEGIN
      UPDATE approvals SET updated_seq = (SELECT COALESCE(MAX(updated_seq), 0) + 1 FROM approvals) WHERE id = NEW.id;
    END;
    ALTER TABLE members ADD COLUMN approval TEXT NOT NULL DEFAULT '[]';
    ALTER TABLE tasks ADD COLUMN approval TEXT NOT NULL DEFAULT '[]';`,
  },
];

export const LATEST_SCHEMA_VERSION = MIGRATIONS.at(-1).version;

export const PRESENCE_STATES = ['busy', 'idle'];

export const MESSAGE_OWNER_KINDS = ['run', 'task', 'team', 'member'];
export const MESSAGE_DIRECTIONS = ['out', 'in'];
export const MESSAGE_KINDS = ['started', 'finished', 'blocked', 'question', 'note', 'reply', 'message', 'error', 'update', 'wake'];
/** Kinds an agent can send with `crewboss notify` (started and finished are crewboss's own). */
export const NOTIFY_KINDS = ['blocked', 'question', 'note'];

const MEMORY_TRIGGERS = {
  memory_ai: `CREATE TRIGGER IF NOT EXISTS memory_ai AFTER INSERT ON memory BEGIN
      INSERT INTO memory_fts (rowid, text) VALUES (new.id, new.text); END`,
  memory_ad: `CREATE TRIGGER IF NOT EXISTS memory_ad AFTER DELETE ON memory BEGIN
      INSERT INTO memory_fts (memory_fts, rowid, text) VALUES ('delete', old.id, old.text); END`,
  memory_au: `CREATE TRIGGER IF NOT EXISTS memory_au AFTER UPDATE ON memory BEGIN
      INSERT INTO memory_fts (memory_fts, rowid, text) VALUES ('delete', old.id, old.text);
      INSERT INTO memory_fts (rowid, text) VALUES (new.id, new.text); END`,
};

/** True if this SQLite build has the FTS5 module (Node 22.13 does not). */
export function hasFts5(db) {
  try {
    db.exec('CREATE VIRTUAL TABLE temp.crewboss_fts5_probe USING fts5(x); DROP TABLE temp.crewboss_fts5_probe;');
    return true;
  } catch {
    return false;
  }
}

/**
 * Keep the FTS5 index of memory in step with this SQLite build. With FTS5, create
 * memory_fts and its triggers if missing and rebuild it from memory. Without FTS5,
 * drop the triggers (they would make every write fail) and leave search to LIKE.
 * Returns whether full-text search is available.
 */
export function ensureMemoryIndex(db, available = hasFts5(db)) {
  const names = Object.keys(MEMORY_TRIGGERS);
  const existing = new Set(db.prepare(`SELECT name FROM sqlite_master WHERE name IN (${['memory_fts', ...names].map(() => '?').join(', ')})`)
    .all('memory_fts', ...names).map((row) => row.name));
  if (!available) {
    for (const name of names) if (existing.has(name)) db.exec(`DROP TRIGGER IF EXISTS ${name}`);
    return false;
  }
  if (existing.has('memory_fts') && names.every((name) => existing.has(name))) return true;
  inTransaction(db, () => {
    db.exec("CREATE VIRTUAL TABLE IF NOT EXISTS memory_fts USING fts5 (text, content = 'memory', content_rowid = 'id')");
    for (const sql of Object.values(MEMORY_TRIGGERS)) db.exec(sql);
    db.exec("INSERT INTO memory_fts (memory_fts) VALUES ('rebuild')");
  });
  return true;
}

const NOTE_COLUMNS = 'memory.id, memory.scope, memory.text, memory.author, memory.created_at, memory.updated_at';

export const TASK_STATUSES = ['open', 'in_progress', 'paused', 'done', 'retired'];
export const TASK_PRIORITIES = ['high', 'medium', 'low'];
export const TASK_RECURRENCES = ['schedule', 'every_minutes', 'adaptive'];
export const APPROVAL_STATUSES = ['pending', 'approved', 'denied'];
export const isRecurringTask = (task) => Boolean(task?.recurrence);

const TASK_UPDATE_COLUMNS = [
  'name', 'project', 'title', 'notes', 'goal', 'status', 'priority', 'member_id', 'due',
  'recurrence', 'schedule', 'every_minutes', 'persona', 'collect', 'collect_timeout_minutes',
  'prompt_file', 'mode', 'size', 'tool', 'model', 'effort', 'allowed_tools', 'disallowed_tools', 'approval',
  'timeout_minutes', 'deep_size', 'deep_allow_paid', 'deep_max_per_hour', 'next_check_at', 'source',
];

const TASK_SELECT = `SELECT t.*,
  m.name AS member_name, m.team_id AS team_id, m.lead AS member_lead, m.paused_at AS member_paused_at,
  tm.name AS team_name, tm.paused_at AS team_paused_at,
  EXISTS (SELECT 1 FROM messages msg WHERE msg.owner_kind = 'task' AND msg.owner_id = t.id AND msg.direction = 'in' AND msg.read_at IS NULL) AS has_unread
  FROM tasks t
  LEFT JOIN members m ON m.id = t.member_id
  LEFT JOIN teams tm ON tm.id = m.team_id`;

function taskRow(row, wakeReasons = []) {
  if (!row) return null;
  const { member_lead, has_unread, ...rest } = row;
  return {
    ...rest,
    wake_reasons: wakeReasons,
    has_unread: Boolean(has_unread),
    ...(member_lead !== undefined ? { member_lead: Boolean(member_lead) } : {}),
    allowed_tools: typeof row.allowed_tools === 'string' ? JSON.parse(row.allowed_tools) : (row.allowed_tools ?? []),
    disallowed_tools: typeof row.disallowed_tools === 'string' ? JSON.parse(row.disallowed_tools) : (row.disallowed_tools ?? []),
    approval: typeof row.approval === 'string' ? JSON.parse(row.approval) : (row.approval ?? []),
    ...('deep_allow_paid' in row ? { deep_allow_paid: Boolean(row.deep_allow_paid) } : {}),
  };
}

/** Task, team, and member rounds carry actions as JSON text and deep as 0/1; callers get an array and a boolean. */
function roundRow(row) {
  return { ...row, actions: JSON.parse(row.actions), deep: Boolean(row.deep) };
}

const TEAM_SELECT = `SELECT t.*, latest.summary AS status, latest.ended_at AS status_at,
  (SELECT MAX(id) FROM messages WHERE owner_kind = 'team' AND owner_id = t.id AND kind <> 'wake') AS last_message_id,
  (SELECT at FROM messages WHERE owner_kind = 'team' AND owner_id = t.id AND kind <> 'wake' ORDER BY id DESC LIMIT 1) AS last_message_at,
  l.id AS lead_id, l.name AS lead_name, l.role AS lead_role, l.size AS lead_size, l.mode AS lead_mode, l.paused_at AS lead_paused_at
  FROM teams t
  LEFT JOIN members l ON l.team_id = t.id AND l.lead = 1
  LEFT JOIN runs latest ON latest.id = (
    SELECT id FROM runs WHERE kind = 'team' AND team_id = t.id AND ended_at IS NOT NULL ORDER BY id DESC LIMIT 1)`;
function teamRow(row) {
  if (!row) return null;
  const { lead_id, lead_name, lead_role, lead_size, lead_mode, lead_paused_at, ...team } = row;
  return {
    ...team,
    status: team.status === null ? null : team.status.replace(/\s+/g, ' ').trim().slice(0, 200),
    lead: lead_id ? { id: lead_id, name: lead_name, role: lead_role, size: lead_size, mode: lead_mode, paused_at: lead_paused_at } : null,
  };
}
const TEAM_FIELDS = ['name', 'goal', 'rules', 'brief_at', 'timeout_minutes'];
const MEMBER_SELECT = 'SELECT m.*, t.name AS team_name FROM members m LEFT JOIN teams t ON t.id = m.team_id';
function memberRow(row) {
  if (!row) return null;
  return {
    ...row,
    lead: Boolean(row.lead),
    approval: typeof row.approval === 'string' ? JSON.parse(row.approval) : (row.approval ?? []),
  };
}
const MEMBER_FIELDS = ['name', 'team_id', 'role', 'lead', 'size', 'mode', 'approval'];
export const ORPHAN_SUMMARY = 'process gone';

function runEventRow(row) {
  return {
    id: row.id,
    run_id: Number(row.owner_id),
    at: row.at,
    direction: row.direction,
    kind: row.kind,
    message: row.text,
    origin: row.origin,
    read_at: row.read_at,
  };
}

function readVersion(db) {
  const row = db.prepare("SELECT value FROM meta WHERE key = 'schema_version'").get();
  return row ? Number(row.value) : 0;
}

/** Run fn inside BEGIN IMMEDIATE ... COMMIT, rolling back on error. */
export function inTransaction(db, fn) {
  db.exec('BEGIN IMMEDIATE');
  try {
    const result = fn();
    db.exec('COMMIT');
    return result;
  } catch (err) {
    db.exec('ROLLBACK');
    throw err;
  }
}

/**
 * Bring the schema up to the last migration. Each pending migration and its version
 * bump share one transaction; the version is re-read inside it so that concurrent
 * processes never apply a migration twice. Returns the resulting version.
 */
export function migrate(db, migrations = MIGRATIONS) {
  db.exec('CREATE TABLE IF NOT EXISTS meta (key TEXT PRIMARY KEY, value TEXT NOT NULL)');
  const latest = migrations.length ? migrations.at(-1).version : 0;
  const current = readVersion(db);
  if (current > latest) {
    throw new StoreError(`database schema version ${current} is newer than this crewboss supports (${latest}); upgrade crewboss`);
  }
  for (const migration of migrations) {
    if (migration.version <= current) continue;
    const disableFk = Boolean(migration.rebuildRuns || migration.disableForeignKeys);
    try {
      if (disableFk) db.exec('PRAGMA foreign_keys = OFF');
      inTransaction(db, () => {
        if (readVersion(db) >= migration.version) return;
        if (migration.sql) db.exec(migration.sql);
        if (migration.run) migration.run(db);
        if (disableFk && db.prepare('PRAGMA foreign_key_check').all().length) throw new Error('foreign key check failed');
        db.prepare("INSERT INTO meta (key, value) VALUES ('schema_version', ?) ON CONFLICT (key) DO UPDATE SET value = excluded.value")
          .run(String(migration.version));
      });
    } catch (err) {
      throw new StoreError(`schema migration ${migration.version} failed: ${err.message}`);
    } finally {
      if (disableFk) db.exec('PRAGMA foreign_keys = ON');
    }
  }
  return readVersion(db);
}

function scopeFilter(scopes) {
  if (scopes === null) return ['', []];
  if (!scopes.length) return ['0', []];
  return [`memory.scope IN (${scopes.map(() => '?').join(', ')})`, scopes];
}

export function storePath(root) {
  return path.join(root, STORE_DIR, STORE_FILE);
}

const OPEN_STATUSES = ['open', 'in_progress'];

export class Store {
  /**
   * Open (creating it if needed) and migrate the database at `file`, then mark as
   * errors the runs left `running` by processes that no longer exist.
   */
  constructor(file, { migrations = MIGRATIONS, pid = process.pid, isAlive = processAlive, fts5 = undefined,
    reap = true } = {}) {
    this.pid = pid;
    this.file = file;
    fs.mkdirSync(path.dirname(file), { recursive: true });
    try {
      this.db = new DatabaseSync(file);
      this.db.exec('PRAGMA busy_timeout = 5000;');
      this.db.exec('PRAGMA journal_mode = WAL; PRAGMA foreign_keys = ON;');
    } catch (err) {
      try { this.db?.close(); } catch {}
      throw new StoreError(`cannot open ${file}: ${err.message}`);
    }
    this.closed = false;
    try {
      this.version = migrate(this.db, migrations);
      if (reap && !process.env.CREWBOSS_RUN_ID && this.version >= 2) this.reapOrphanRuns(isAlive);
      if (reap && !process.env.CREWBOSS_RUN_ID && this.version >= 21) this.reapOrphanRounds();
      this.fts = this.version >= 3 ? ensureMemoryIndex(this.db, fts5 ?? hasFts5(this.db)) : false;
    } catch (err) {
      this.close();
      throw err;
    }
    this.runStarts = new Map();
  }

  getMeta(key) {
    return this.db.prepare('SELECT value FROM meta WHERE key = ?').get(key)?.value;
  }

  setMeta(key, value) {
    this.db.prepare('INSERT INTO meta (key, value) VALUES (?, ?) ON CONFLICT (key) DO UPDATE SET value = excluded.value')
      .run(key, String(value));
  }

  /** Runs still `running` whose process is gone become errors. Returns how many. */
  reapOrphanRuns(isAlive = processAlive) {
    const orphans = this.db.prepare("SELECT id, pid FROM runs WHERE status = 'running' AND pid IS NOT NULL").all()
      .filter((row) => !isAlive(Number(row.pid)));
    const mark = this.db.prepare("UPDATE runs SET status = 'error', summary = ?, ended_at = ? WHERE id = ? AND status = 'running'");
    for (const row of orphans) mark.run(ORPHAN_SUMMARY, isoNow(), row.id);
    return orphans.length;
  }

  /** Mark interrupted task, team, or member rounds whose per-owner lock is no longer held. */
  reapOrphanRounds(logsDir = null, lock = {}) {
    const withTask = this.version >= 24;
    const withMember = this.version >= 23;
    const withTeam = this.version >= 22;
    const running = this.db.prepare(withTask
      ? "SELECT id, kind, task_id, team_id, member_id, log_dir FROM runs WHERE kind IN ('task', 'team', 'member') AND status = 'running'"
      : withMember
        ? "SELECT id, kind, duty_id, team_id, member_id, log_dir FROM runs WHERE kind IN ('duty', 'team', 'member') AND status = 'running'"
        : withTeam
          ? "SELECT id, kind, duty_id, team_id, log_dir FROM runs WHERE kind IN ('duty', 'team') AND status = 'running'"
          : "SELECT id, kind, duty_id, log_dir FROM runs WHERE kind = 'duty' AND status = 'running'").all();
    const mark = this.db.prepare("UPDATE runs SET status = 'error', summary = ?, ended_at = ? WHERE id = ? AND status = 'running'");
    let reaped = 0;
    for (const row of running) {
      if (!logsDir && !row.log_dir) continue;
      const dirName = row.kind === 'team' ? 'teams' : row.kind === 'member' ? 'members' : withTask ? 'tasks' : 'duties';
      const ownerId = row.kind === 'team' ? row.team_id : row.kind === 'member' ? row.member_id : withTask ? row.task_id : row.duty_id;
      if (!ownerId) continue;
      const base = logsDir ? path.join(logsDir, dirName) : path.dirname(path.dirname(row.log_dir));
      if (isLockHeld(path.join(base, `${ownerId}.lock`), lock)) continue;
      reaped += mark.run(ORPHAN_SUMMARY, isoNow(), row.id).changes;
    }
    return reaped;
  }

  close() {
    if (this.closed) return;
    this.db.close();
    this.closed = true;
  }

  // Unified mailbox (run events, duty conversations, team conversations, and wake signals).

  /** Deliver a message to a run, task, team, or member. Waking an owner is delivering an `in` message. */
  deliver(ownerKind, ownerId, { direction = 'in', kind = 'message', text = '', author = null, origin = 'system',
    at = isoNow(), readAt = null, proactive = false, proactiveCap = null, proactiveDay = null } = {}) {
    if (!MESSAGE_OWNER_KINDS.includes(ownerKind)) throw new StoreError(`invalid message owner kind: ${ownerKind}`);
    if (!MESSAGE_DIRECTIONS.includes(direction)) throw new StoreError(`invalid message direction: ${direction}`);
    if (!MESSAGE_KINDS.includes(kind)) throw new StoreError(`invalid message kind: ${kind}`);
    if (!['user', 'agent', 'system'].includes(origin)) throw new StoreError(`invalid message origin: ${origin}`);
    let idStr = String(ownerId);
    return inTransaction(this.db, () => {
      if (ownerKind === 'run') {
        if (!this.db.prepare('SELECT 1 FROM runs WHERE id = ?').get(Number(ownerId))) {
          throw new StoreError(`cannot add message: run not found: ${ownerId}`);
        }
      } else if (ownerKind === 'task') {
        const canonical = this.resolveTaskId(idStr);
        const task = canonical ? this.db.prepare('SELECT id, status, recurrence FROM tasks WHERE id = ?').get(canonical) : null;
        if (!task) throw new StoreError(`task not found: ${idStr}`);
        idStr = task.id;
        if (direction === 'in' && kind === 'wake') {
          if (task.status !== 'open') throw new StoreError(`task ${idStr} is ${task.status}; only open tasks can be woken`);
          this.db.prepare('UPDATE tasks SET awaiting_reply = 0, next_check_at = ?, updated_at = ? WHERE id = ?')
            .run(at, at, idStr);
        } else if (direction === 'in') {
          this.db.prepare(`UPDATE tasks SET awaiting_reply = 0,
            status = CASE WHEN status = 'done' THEN 'open' ELSE status END,
            done_at = CASE WHEN status = 'done' THEN NULL ELSE done_at END,
            next_check_at = CASE WHEN status IN ('paused', 'retired') THEN next_check_at ELSE ? END,
            updated_at = ? WHERE id = ?`).run(at, at, idStr);
        }
      } else if (ownerKind === 'team') {
        if (!this.db.prepare('SELECT 1 FROM teams WHERE id = ?').get(idStr)) {
          throw new StoreError(`team not found: ${idStr}`);
        }
        if (direction === 'in') {
          this.db.prepare('UPDATE teams SET next_check_at = ?, updated_at = ? WHERE id = ?').run(at, at, idStr);
        }
      } else if (ownerKind === 'member') {
        if (!this.db.prepare('SELECT 1 FROM members WHERE id = ?').get(idStr)) {
          throw new StoreError(`member not found: ${idStr}`);
        }
      }
      const storedKind = proactive && ownerKind === 'team' && direction === 'out' && kind === 'message' &&
        proactiveCap !== null && this.countProactiveTeamMessages(idStr, proactiveDay) >= proactiveCap
        ? 'update' : kind;
      const { lastInsertRowid } = this.db.prepare(`INSERT INTO messages
        (owner_kind, owner_id, direction, kind, text, author, at, read_at, proactive, origin) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`)
        .run(ownerKind, idStr, direction, storedKind, text, author, at, readAt, proactive ? 1 : 0, origin);
      return { ...this.db.prepare('SELECT * FROM messages WHERE id = ?').get(Number(lastInsertRowid)) };
    });
  }

  listMessages(ownerKind, ownerId, { limit = 50, after = null, direction = null, conversationOnly = false } = {}) {
    const where = ['owner_kind = ?', 'owner_id = ?'];
    const params = [ownerKind, String(ownerId)];
    if (direction !== null) { where.push('direction = ?'); params.push(direction); }
    if (conversationOnly) where.push("kind <> 'wake'");
    if (after !== null) {
      where.push('id > ?');
      params.push(after);
      return this.db.prepare(`SELECT * FROM messages WHERE ${where.join(' AND ')} ORDER BY id LIMIT ?`)
        .all(...params, limit).map((row) => ({ ...row }));
    }
    return this.db.prepare(`SELECT * FROM (SELECT * FROM messages WHERE ${where.join(' AND ')} ORDER BY id DESC LIMIT ?) ORDER BY id`)
      .all(...params, limit).map((row) => ({ ...row }));
  }

  listPendingUserQuestions(ownerKind, ownerId, { since = null } = {}) {
    const where = ["q.owner_kind = ?", 'q.owner_id = ?', "q.direction = 'out'", "q.kind = 'question'"];
    const params = [ownerKind, String(ownerId)];
    if (since !== null) {
      where.push('julianday(q.at) >= julianday(?)');
      params.push(since);
    }
    return this.db.prepare(`SELECT q.* FROM messages q
      WHERE ${where.join(' AND ')}
        AND NOT EXISTS (
          SELECT 1 FROM messages reply WHERE reply.owner_kind = q.owner_kind AND reply.owner_id = q.owner_id
            AND reply.direction = 'in' AND reply.origin = 'user' AND reply.id > q.id
        )
      ORDER BY q.id`).all(...params).map((row) => ({ ...row }));
  }

  listQuestionsInMinute(ownerKind, ownerId, minuteStart, minuteEnd) {
    return this.db.prepare(`SELECT * FROM messages
      WHERE owner_kind = ? AND owner_id = ? AND direction = 'out' AND kind = 'question'
        AND julianday(at) >= julianday(?) AND julianday(at) < julianday(?)
      ORDER BY id`).all(ownerKind, String(ownerId), minuteStart, minuteEnd).map((row) => ({ ...row }));
  }

  countProactiveTeamMessages(teamId, localDay) {
    return this.db.prepare(`SELECT COUNT(*) AS count FROM messages
      WHERE owner_kind = 'team' AND owner_id = ? AND direction = 'out'
        AND kind = 'message' AND proactive = 1 AND date(at, 'localtime') = ?`)
      .get(teamId, localDay).count;
  }

  heldTeamMessages(teamId) {
    return this.db.prepare(`SELECT * FROM messages WHERE owner_kind = 'team' AND owner_id = ?
      AND direction = 'out' AND kind = 'update' AND proactive = 1
      AND read_at IS NULL ORDER BY id`).all(teamId);
  }

  markHeldTeamMessagesRead(teamId, ids, now) {
    const mark = this.db.prepare(`UPDATE messages SET read_at = ? WHERE id = ? AND owner_kind = 'team' AND owner_id = ?
      AND direction = 'out' AND kind = 'update' AND proactive = 1 AND read_at IS NULL`);
    inTransaction(this.db, () => { for (const id of ids) mark.run(now, id, teamId); });
  }

  unreadMessages(ownerKind, ownerId, { kind = null, excludeKind = null } = {}) {
    const where = ['owner_kind = ?', 'owner_id = ?', "direction = 'in'", 'read_at IS NULL'];
    const params = [ownerKind, String(ownerId)];
    if (kind !== null) { where.push('kind = ?'); params.push(kind); }
    if (excludeKind !== null) { where.push('kind <> ?'); params.push(excludeKind); }
    return this.db.prepare(`SELECT * FROM messages WHERE ${where.join(' AND ')} ORDER BY id`)
      .all(...params).map((row) => ({ ...row }));
  }

  pendingWakeReasons(ownerKind, ownerId) {
    return this.db.prepare(`SELECT text FROM messages
      WHERE owner_kind = ? AND owner_id = ? AND direction = 'in' AND kind = 'wake' AND read_at IS NULL AND trim(text) <> ''
      ORDER BY id`).all(ownerKind, String(ownerId)).map((row) => row.text.trim());
  }

  pendingWakeReasonsBatch(ownerKind, ownerIds) {
    const byOwner = new Map();
    if (!ownerIds.length) return byOwner;
    const placeholders = ownerIds.map(() => '?').join(', ');
    const rows = this.db.prepare(`SELECT owner_id, text FROM messages
      WHERE owner_kind = ? AND owner_id IN (${placeholders}) AND direction = 'in' AND kind = 'wake'
        AND read_at IS NULL AND trim(text) <> ''
      ORDER BY id`).all(ownerKind, ...ownerIds.map(String));
    for (const row of rows) {
      const list = byOwner.get(row.owner_id) ?? [];
      list.push(row.text.trim());
      byOwner.set(row.owner_id, list);
    }
    return byOwner;
  }

  unreadTeamUpdates(teamId) {
    return this.db.prepare(`SELECT m.*, t.title AS task_title FROM messages m
      JOIN tasks t ON t.id = m.owner_id
      JOIN members mem ON mem.id = t.member_id
      WHERE m.owner_kind = 'task' AND mem.team_id = ? AND m.direction = 'out'
        AND m.kind = 'update' AND m.read_at IS NULL ORDER BY m.id`)
      .all(teamId).map((row) => ({ ...row }));
  }

  markMessagesRead(ids, now = new Date().toISOString()) {
    const mark = this.db.prepare("UPDATE messages SET read_at = ? WHERE id = ? AND direction = 'in' AND read_at IS NULL");
    inTransaction(this.db, () => { for (const id of ids) mark.run(now, id); });
  }

  /** Unread `in` messages of an owner, oldest first, marking them read atomically. */
  takeInbox(ownerKind, ownerId) {
    return inTransaction(this.db, () => {
      const rows = this.db.prepare("SELECT * FROM messages WHERE owner_kind = ? AND owner_id = ? AND direction = 'in' AND read_at IS NULL ORDER BY id")
        .all(ownerKind, String(ownerId)).map((row) => ({ ...row }));
      const readAt = isoNow();
      const mark = this.db.prepare('UPDATE messages SET read_at = ? WHERE id = ?');
      for (const row of rows) mark.run(readAt, row.id);
      return rows.map((row) => ({ ...row, read_at: readAt }));
    });
  }

  ownerForRef(channel, ref) {
    const row = this.db.prepare(`SELECT m.owner_kind, m.owner_id FROM message_deliveries d
      JOIN messages m ON m.id = d.message_id
      WHERE d.channel = ? AND d.ref = ? AND m.direction = 'out' ORDER BY m.id DESC LIMIT 1`).get(channel, ref);
    return row ? { owner_kind: row.owner_kind, owner_id: row.owner_id } : null;
  }

  /** Initialize per-channel cursors on first attach so historical messages, events, and approvals are not replayed. */
  initChannel(channel) {
    return inTransaction(this.db, () => {
      const startKey = `channel_message_start:${channel}`;
      const eventKey = `channel_event_cursor:${channel}`;
      const approvalKey = `channel_approval_cursor:${channel}`;
      let messageStart = this.getMeta(startKey);
      if (messageStart === undefined) {
        messageStart = String(this.lastMessageId());
        this.setMeta(startKey, messageStart);
      }
      let eventCursor = this.getMeta(eventKey);
      if (eventCursor === undefined) {
        eventCursor = String(this.lastRunEventId());
        this.setMeta(eventKey, eventCursor);
      }
      let approvalCursor = this.getMeta(approvalKey);
      if (approvalCursor === undefined) {
        approvalCursor = String(this.lastApprovalId());
        this.setMeta(approvalKey, approvalCursor);
      }
      return {
        messageStart: Number(messageStart),
        eventCursor: Number(eventCursor),
        approvalCursor: Number(approvalCursor),
      };
    });
  }

  undeliveredMessages(channel = null, now = Date.now()) {
    const start = channel ? Number(this.getMeta(`channel_message_start:${channel}`) ?? 0) : 0;
    const rows = this.db.prepare(`SELECT m.*, d.attempts, d.last_error, d.last_attempt_at,
      tk.title AS task_title,
      COALESCE(t.id, dt.id) AS team_id,
      COALESCE(t.name, dt.name) AS team_name
      FROM messages m
      LEFT JOIN message_deliveries d ON d.message_id = m.id AND d.channel = ?
      LEFT JOIN teams t ON m.owner_kind = 'team' AND t.id = m.owner_id
      LEFT JOIN tasks tk ON m.owner_kind = 'task' AND tk.id = m.owner_id
      LEFT JOIN members dm ON dm.id = tk.member_id
      LEFT JOIN teams dt ON dt.id = dm.team_id
      WHERE m.owner_kind IN ('team', 'task')
        AND m.direction = 'out'
        AND m.id > ?
        AND d.delivered_at IS NULL
        AND m.kind IN ('message', 'question')
        AND NOT (m.owner_kind = 'task' AND dm.team_id IS NOT NULL)
        AND ((m.owner_kind = 'team' AND t.id IS NOT NULL) OR (m.owner_kind = 'task' AND tk.id IS NOT NULL))
      ORDER BY m.id`).all(channel ?? '', start).filter((row) => {
        if (!channel || !row.last_attempt_at) return true;
        const delay = Math.min(300_000, 2_000 * 2 ** Math.max(0, row.attempts - 1));
        return now - Date.parse(row.last_attempt_at) >= delay;
      }).slice(0, 500);
    return rows.map((row) => ({ ...row }));
  }

  recordMessageDelivery(id, channel, { ref = null, error = null, now = new Date().toISOString() } = {}) {
    this.db.prepare(`INSERT INTO message_deliveries (message_id, channel, ref, delivered_at, attempts, last_error, last_attempt_at)
      VALUES (?, ?, ?, ?, 1, ?, ?)
      ON CONFLICT (message_id, channel) DO UPDATE SET
        ref = excluded.ref, delivered_at = excluded.delivered_at, attempts = attempts + 1,
        last_error = excluded.last_error, last_attempt_at = excluded.last_attempt_at`)
      .run(id, channel, error ? null : ref, error ? null : now, error, now);
  }

  /** Run events with id > `since`, oldest first, optionally filtered by run, direction, or launcher session. */
  listRunEvents({ since = 0, runId = null, direction = null, limit = null, notify = null } = {}) {
    const where = ["owner_kind = 'run'", 'id > ?'];
    const params = [since];
    if (runId !== null) { where.push('owner_id = ?'); params.push(String(runId)); }
    if (direction !== null) { where.push('direction = ?'); params.push(direction); }
    if (notify !== null) { where.push('owner_id IN (SELECT CAST(id AS TEXT) FROM runs WHERE notify = ?)'); params.push(notify); }
    const sql = `SELECT * FROM messages WHERE ${where.join(' AND ')}`;
    const rows = limit === null
      ? this.db.prepare(`${sql} ORDER BY id`).all(...params)
      : this.db.prepare(`SELECT * FROM (${sql} ORDER BY id DESC LIMIT ?) ORDER BY id`).all(...params, limit);
    return rows.map(runEventRow);
  }

  /** Id of the newest message (0 when there are none). */
  lastMessageId() {
    return Number(this.db.prepare('SELECT COALESCE(MAX(id), 0) AS id FROM messages').get().id);
  }

  /** Id of the newest run event (0 when there are none). */
  lastRunEventId() {
    return Number(this.db.prepare("SELECT COALESCE(MAX(id), 0) AS id FROM messages WHERE owner_kind = 'run'").get().id);
  }

  /** Current tail cursors for the SSE poller (all indexed MAX lookups). */
  streamCursor() {
    return {
      message: this.lastMessageId(),
      runStart: Number(this.db.prepare('SELECT COALESCE(MAX(id), 0) AS id FROM runs').get().id),
      runEnd: this.version >= 33
        ? Number(this.db.prepare('SELECT COALESCE(MAX(ended_seq), 0) AS seq FROM runs').get().seq)
        : 0,
      delivery: this.version >= 33
        ? Number(this.db.prepare('SELECT COALESCE(MAX(updated_seq), 0) AS seq FROM message_deliveries').get().seq)
        : 0,
      approval: this.version >= 38
        ? Number(this.db.prepare('SELECT COALESCE(MAX(updated_seq), 0) AS seq FROM approvals').get().seq)
        : 0,
    };
  }

  listStreamMessages(sinceId, limit = 200) {
    return this.db.prepare(`SELECT id, owner_kind, owner_id, direction, kind, origin, author, text, at
      FROM messages WHERE id > ? ORDER BY id ASC LIMIT ?`).all(sinceId, limit).map((row) => ({ ...row }));
  }

  listStreamRunStarts(sinceId, limit = 200) {
    return this.db.prepare(`SELECT id, kind, name, status, task_id, team_id, member_id, notify, tool, model,
      started_at, ended_at, exit_code, duration_ms, summary, ended_seq
      FROM runs WHERE id > ? ORDER BY id ASC LIMIT ?`).all(sinceId, limit).map((row) => ({ ...row }));
  }

  listStreamRunEnds(sinceSeq, limit = 200) {
    if (this.version < 33) return [];
    return this.db.prepare(`SELECT id, kind, name, status, task_id, team_id, member_id, notify, tool, model,
      started_at, ended_at, exit_code, duration_ms, summary, ended_seq
      FROM runs WHERE ended_seq > ? ORDER BY ended_seq ASC LIMIT ?`).all(sinceSeq, limit).map((row) => ({ ...row }));
  }

  listStreamDeliveries(sinceSeq, limit = 200) {
    if (this.version < 33) return [];
    return this.db.prepare(`SELECT message_id, channel, ref, delivered_at, attempts, last_error, last_attempt_at, updated_seq
      FROM message_deliveries WHERE updated_seq > ? ORDER BY updated_seq ASC LIMIT ?`).all(sinceSeq, limit).map((row) => ({ ...row }));
  }

  /** Pending outbound delivery counts and latest failure per channel. */
  channelDeliverySummary(configuredChannels = []) {
    if (this.version < 32) return [];
    const names = new Set(configuredChannels);
    for (const row of this.db.prepare("SELECT key FROM meta WHERE key LIKE 'channel_message_start:%'").all()) {
      names.add(row.key.slice('channel_message_start:'.length));
    }
    for (const row of this.db.prepare('SELECT DISTINCT channel FROM message_deliveries').all()) {
      names.add(row.channel);
    }
    return [...names].sort().map((channel) => {
      const start = Number(this.getMeta(`channel_message_start:${channel}`) ?? 0);
      const pending = Number(this.db.prepare(`SELECT COUNT(*) AS n
        FROM messages m
        LEFT JOIN message_deliveries d ON d.message_id = m.id AND d.channel = ?
        LEFT JOIN teams t ON m.owner_kind = 'team' AND t.id = m.owner_id
        LEFT JOIN tasks tk ON m.owner_kind = 'task' AND tk.id = m.owner_id
        LEFT JOIN members dm ON dm.id = tk.member_id
        WHERE m.owner_kind IN ('team', 'task')
          AND m.direction = 'out'
          AND m.id > ?
          AND d.delivered_at IS NULL
          AND m.kind IN ('message', 'question')
          AND NOT (m.owner_kind = 'task' AND dm.team_id IS NOT NULL)
          AND ((m.owner_kind = 'team' AND t.id IS NOT NULL) OR (m.owner_kind = 'task' AND tk.id IS NOT NULL))`)
        .get(channel, start).n);
      const errRow = this.db.prepare(`SELECT last_error, last_attempt_at FROM message_deliveries
        WHERE channel = ? AND delivered_at IS NULL AND last_error IS NOT NULL
        ORDER BY last_attempt_at DESC, message_id DESC LIMIT 1`).get(channel);
      return {
        channel,
        pending,
        last_error: errRow?.last_error ?? null,
        last_attempt_at: errRow?.last_attempt_at ?? null,
      };
    });
  }

  /** Pending sync_outbox counts and latest error overall and per extension. */
  syncOutboxSummary() {
    if (this.version < 25) return { pending: 0, last_error: null, by_extension: [] };
    const rows = this.db.prepare(`SELECT extension, COUNT(*) AS pending FROM sync_outbox
      WHERE delivered_at IS NULL GROUP BY extension ORDER BY extension`).all();
    const byExtension = rows.map((row) => {
      const err = this.db.prepare(`SELECT last_error FROM sync_outbox
        WHERE extension = ? AND delivered_at IS NULL AND last_error IS NOT NULL
        ORDER BY id DESC LIMIT 1`).get(row.extension);
      return { extension: row.extension, pending: Number(row.pending), last_error: err?.last_error ?? null };
    });
    const latestErr = this.db.prepare(`SELECT last_error FROM sync_outbox
      WHERE delivered_at IS NULL AND last_error IS NOT NULL ORDER BY id DESC LIMIT 1`).get();
    return {
      pending: byExtension.reduce((sum, item) => sum + item.pending, 0),
      last_error: latestErr?.last_error ?? null,
      by_extension: byExtension,
    };
  }

  /** Currently running (non-dry-run) rounds, oldest first. */
  listRunningRounds() {
    const withSession = this.version >= 34;
    return this.db.prepare(`SELECT id, kind, name, task_id, team_id, member_id, notify, pid, log_dir, tool, model${withSession ? ', session_id' : ''}, started_at
      FROM runs WHERE status = 'running' AND dry_run = 0 ORDER BY id ASC`).all().map((row) => ({ ...row }));
  }

  // Unified tasks (one-off and recurring; crewboss store is always the source of truth).

  /** Resolve a task by current ID, config/mod name, or pre-migration ID (task_id_map). */
  resolveTaskId(idOrName) {
    if (idOrName === null || idOrName === undefined) return null;
    const key = String(idOrName);
    const direct = this.db.prepare('SELECT id FROM tasks WHERE id = ?').get(key);
    if (direct) return direct.id;
    if (this.version >= 25) {
      const byName = this.db.prepare('SELECT id FROM tasks WHERE name = ?').get(key);
      if (byName) return byName.id;
      const mapped = this.db.prepare('SELECT task_id FROM task_id_map WHERE old_id = ?').get(key);
      if (mapped) return mapped.task_id;
    }
    return null;
  }

  #assertMemberExists(memberId) {
    if (memberId === null || memberId === undefined) return;
    if (!this.db.prepare('SELECT 1 FROM members WHERE id = ?').get(memberId)) {
      throw new StoreError(`member not found: ${memberId}`);
    }
  }

  #enqueueSyncTx(extensions, op, { taskId = null, payload = {} }, now) {
    if (!extensions?.length || this.version < 25) return;
    const insert = this.db.prepare(`INSERT INTO sync_outbox
      (extension, op, task_id, payload, attempts, last_error, next_attempt_at, created_at)
      VALUES (?, ?, ?, ?, 0, NULL, ?, ?)`);
    const encoded = JSON.stringify(payload);
    for (const extension of extensions) {
      insert.run(extension, op, taskId, encoded, now, now);
    }
  }

  #notifyTaskAssignedTx(memberId, taskId, title, at) {
    if (!memberId || this.version < 23) return;
    this.db.prepare(`INSERT INTO messages
      (owner_kind, owner_id, direction, kind, text, author, at, read_at)
      VALUES ('member', ?, 'in', 'message', ?, NULL, ?, NULL)`)
      .run(memberId, `New task assigned: ${title} (${taskId})`, at);
  }

  /**
   * Create a one-off or recurring task. One-off tasks have `recurrence = null` and enqueue
   * `upsert_task` into `sync_outbox` for each extension in `syncExtensions` in the same transaction.
   * Returns the created task row.
   */
  createTask({
    title, project = null, notes = '', goal = '', status = 'open', priority = 'medium',
    member_id = null, due = null, recurrence = undefined, schedule = null, every_minutes = null,
    name = null, persona = null, collect = null, collect_timeout_minutes = null, prompt_file = null,
    mode = 'read', size = null, tool = null, model = null, effort = null,
    allowed_tools = [], disallowed_tools = [], approval = [], timeout_minutes = null,
    deep_size = null, deep_allow_paid = false, deep_max_per_hour = 4,
    next_check_at = undefined, source = 'store', created_at = undefined, updated_at = undefined,
    done_at = undefined,
  }, { now = isoNow(), syncExtensions = [] } = {}) {
    if (!isDue(due)) throw new StoreError('invalid due date; expected YYYY-MM-DD or null');
    if (this.version < 25) {
      const withDue = this.version >= 8;
      const insert = this.db.prepare(`INSERT INTO tasks (id, project, title, notes, priority, assignee${withDue ? ', due' : ''}, created_at, updated_at)
        VALUES (?, ?, ?, ?, ?, ?${withDue ? ', ?' : ''}, ?, ?)`);
      for (;;) {
        const id = randomUUID().replaceAll('-', '').slice(0, 8);
        try {
          insert.run(id, project ?? '', title, notes, priority, '', ...(withDue ? [due] : []), now, now);
          return this.getTask(id);
        } catch (err) {
          if (!/UNIQUE constraint failed: tasks\.id/.test(err.message)) throw new StoreError(`cannot create task: ${err.message}`);
        }
      }
    }
    const resolvedRecurrence = recurrence !== undefined
      ? recurrence
      : schedule ? 'schedule' : every_minutes !== null && every_minutes !== undefined ? 'every_minutes' : null;
    if (resolvedRecurrence !== null && !TASK_RECURRENCES.includes(resolvedRecurrence)) {
      throw new StoreError(`invalid task recurrence: ${resolvedRecurrence}`);
    }
    if (resolvedRecurrence && !member_id) throw new StoreError('recurring task requires a member');
    if (!TASK_STATUSES.includes(status)) throw new StoreError(`invalid task status: ${status}`);
    if (!TASK_PRIORITIES.includes(priority)) throw new StoreError(`invalid task priority: ${priority}`);
    const createdAt = created_at ?? now;
    const updatedAt = updated_at ?? createdAt;
    const doneAt = done_at !== undefined ? done_at : status === 'done' ? updatedAt : null;
    const nextCheck = resolvedRecurrence ? (next_check_at === undefined ? now : next_check_at) : null;
    return inTransaction(this.db, () => {
      this.#assertMemberExists(member_id);
      const withApproval = this.version >= 38;
      const insert = this.db.prepare(`INSERT INTO tasks
        (id, name, project, title, notes, goal, status, priority, member_id, due, done_at,
         recurrence, schedule, every_minutes, persona, collect, collect_timeout_minutes, prompt_file,
         mode, size, tool, model, effort, allowed_tools, disallowed_tools${withApproval ? ', approval' : ''}, timeout_minutes,
         deep_size, deep_allow_paid, deep_max_per_hour, next_check_at, source, created_at, updated_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?${withApproval ? ', ?' : ''}, ?, ?, ?, ?, ?, ?, ?, ?)`);
      let id;
      for (;;) {
        id = randomUUID().replaceAll('-', '').slice(0, 8);
        try {
          insert.run(
            id, name, project, title, notes, goal, status, priority, member_id, due, doneAt,
            resolvedRecurrence, schedule, every_minutes, persona, collect, collect_timeout_minutes, prompt_file,
            mode, size, tool, model, effort, JSON.stringify(allowed_tools ?? []), JSON.stringify(disallowed_tools ?? []),
            ...(withApproval ? [JSON.stringify(approval ?? [])] : []),
            timeout_minutes, deep_size, deep_allow_paid ? 1 : 0, deep_max_per_hour,
            nextCheck, source, createdAt, updatedAt,
          );
          break;
        } catch (err) {
          if (!/UNIQUE constraint failed: tasks\.id/.test(err.message)) throw new StoreError(`cannot create task: ${err.message}`);
        }
      }
      if (!resolvedRecurrence) {
        this.#enqueueSyncTx(syncExtensions, 'upsert_task', { taskId: id }, now);
        if (member_id && OPEN_STATUSES.includes(status)) {
          this.#notifyTaskAssignedTx(member_id, id, title, now);
        }
      }
      return this.getTask(id);
    });
  }

  getTask(idOrName) {
    if (this.version < 25) {
      const row = this.db.prepare('SELECT * FROM tasks WHERE id = ?').get(idOrName);
      return row ? { ...row } : null;
    }
    const id = this.resolveTaskId(idOrName);
    if (!id) return null;
    const row = this.db.prepare(`${TASK_SELECT} WHERE t.id = ?`).get(id);
    if (!row) return null;
    return taskRow(row, this.pendingWakeReasons('task', row.id));
  }

  /** Open one-off tasks (status open or in_progress) of a project, oldest first. */
  openTasks(project) {
    return this.db.prepare(`SELECT t.id, t.title, t.member_id, COALESCE(m.name, '') AS assignee
      FROM tasks t
      LEFT JOIN members m ON m.id = t.member_id
      WHERE t.recurrence IS NULL AND t.project = ? AND t.status IN (${OPEN_STATUSES.map(() => '?').join(', ')})
      ORDER BY t.created_at, t.rowid`).all(project, ...OPEN_STATUSES).map((row) => ({ ...row }));
  }

  /** Distinct non-empty project IDs from stored tasks. */
  listProjects() {
    return this.db.prepare("SELECT DISTINCT project FROM tasks WHERE project IS NOT NULL AND trim(project) <> '' ORDER BY project")
      .all().map(({ project }) => ({ id: project, name: project }));
  }

  /**
   * List tasks filtered by recurrence, project, status, member, team, ids, source, and doneSince.
   * `recurring`: true (recurring only), false (one-off only), or null (all).
   * `status`: a TASK_STATUS, 'all', or null (excludes done and retired when doneSince is null).
   */
  listTasks({
    recurring = false, project = null, status = null, memberId = null, teamId = null,
    ids = null, source = null, includeRetired = false, doneSince = null,
  } = {}) {
    const where = [];
    const params = [];
    if (recurring === true) where.push('t.recurrence IS NOT NULL');
    else if (recurring === false) where.push('t.recurrence IS NULL');
    if (project !== null) { where.push('t.project = ?'); params.push(project); }
    if (memberId !== null) { where.push('t.member_id = ?'); params.push(memberId); }
    if (teamId !== null) { where.push('m.team_id = ?'); params.push(teamId); }
    if (source !== null) { where.push('t.source = ?'); params.push(source); }
    if (status === null && doneSince === null) {
      where.push("t.status NOT IN ('done', 'retired')");
    } else if (status !== null && status !== 'all') {
      where.push('t.status = ?');
      params.push(status);
    } else if (!includeRetired) {
      where.push("t.status <> 'retired'");
    }
    if (ids !== null) {
      if (!ids.length) return [];
      const resolved = [...new Set(ids.map((item) => this.resolveTaskId(item) ?? String(item)))];
      where.push(`t.id IN (${resolved.map(() => '?').join(', ')})`);
      params.push(...resolved);
    }
    const order = recurring === true ? 't.next_check_at, t.created_at, t.id' : 't.created_at, t.rowid';
    const sql = `${TASK_SELECT} ${where.length ? `WHERE ${where.join(' AND ')}` : ''} ORDER BY ${order}`;
    const raw = this.db.prepare(sql).all(...params);
    const wakes = this.pendingWakeReasonsBatch('task', raw.map((r) => r.id));
    const rows = raw.map((row) => taskRow(row, wakes.get(row.id) ?? []));
    return doneSince === null ? rows : filterDoneSince(rows, doneSince);
  }

  /** Update task fields. One-off updates enqueue `upsert_task` in the same transaction. */
  updateTask(idOrName, changes, { now = isoNow(), syncExtensions = [] } = {}) {
    if (changes.due !== undefined && !isDue(changes.due)) throw new StoreError('invalid due date; expected YYYY-MM-DD or null');
    if (changes.status !== undefined && !TASK_STATUSES.includes(changes.status)) {
      throw new StoreError(`invalid task status: ${changes.status}`);
    }
    if (changes.priority !== undefined && !TASK_PRIORITIES.includes(changes.priority)) {
      throw new StoreError(`invalid task priority: ${changes.priority}`);
    }
    const existing = this.getTask(idOrName);
    if (!existing) return null;
    const fields = TASK_UPDATE_COLUMNS.filter((field) => changes[field] !== undefined);
    if (!fields.length) return existing;
    const encode = (f) => {
      if (f === 'deep_allow_paid') return changes[f] ? 1 : 0;
      if (f === 'allowed_tools' || f === 'disallowed_tools' || f === 'approval') {
        return typeof changes[f] === 'string' ? changes[f] : JSON.stringify(changes[f] ?? []);
      }
      return changes[f];
    };
    const doneAt = changes.status === 'done' && existing.status !== 'done' ? now
      : changes.status !== undefined && changes.status !== 'done' ? null : existing.done_at;
    return inTransaction(this.db, () => {
      if (changes.member_id !== undefined) this.#assertMemberExists(changes.member_id);
      this.db.prepare(`UPDATE tasks SET ${fields.map((f) => `${f} = ?`).join(', ')}, done_at = ?, updated_at = ? WHERE id = ?`)
        .run(...fields.map(encode), doneAt, now, existing.id);
      if (!existing.recurrence) {
        this.#enqueueSyncTx(syncExtensions, 'upsert_task', { taskId: existing.id }, now);
        const nextStatus = changes.status ?? existing.status;
        const nextMemberId = changes.member_id !== undefined ? changes.member_id : existing.member_id;
        if (changes.member_id !== undefined && nextMemberId && nextMemberId !== existing.member_id && OPEN_STATUSES.includes(nextStatus)) {
          this.#notifyTaskAssignedTx(nextMemberId, existing.id, changes.title ?? existing.title, now);
        }
      }
      return this.getTask(existing.id);
    });
  }

  setTaskStatus(idOrName, status, { now = isoNow(), nextCheckAt = undefined, syncExtensions = [] } = {}) {
    if (!TASK_STATUSES.includes(status)) throw new StoreError(`invalid task status: ${status}`);
    const existing = this.getTask(idOrName);
    if (!existing) return null;
    const doneAt = status === 'done' && existing.status !== 'done' ? now
      : status !== 'done' ? null : existing.done_at;
    const next = existing.recurrence
      ? (nextCheckAt !== undefined
        ? nextCheckAt
        : status === 'open'
          ? (existing.schedule || existing.every_minutes ? existing.next_check_at : now)
          : existing.next_check_at)
      : null;
    return inTransaction(this.db, () => {
      this.db.prepare('UPDATE tasks SET status = ?, done_at = ?, next_check_at = ?, updated_at = ? WHERE id = ?')
        .run(status, doneAt, existing.recurrence ? (next ?? now) : null, now, existing.id);
      if (!existing.recurrence) {
        this.#enqueueSyncTx(syncExtensions, 'upsert_task', { taskId: existing.id }, now);
      }
      return this.getTask(existing.id);
    });
  }

  /** Wake an open recurring task by delivering an `in` wake message to its mailbox. */
  wakeTask(idOrName, reason = null, now = isoNow()) {
    const id = this.resolveTaskId(idOrName);
    if (!id) throw new StoreError(`task not found: ${idOrName}`);
    const text = typeof reason === 'string' ? reason.trim() : '';
    this.deliver('task', id, { direction: 'in', kind: 'wake', text, at: now });
    return this.getTask(id);
  }

  setTaskSession(idOrName, sessionId, startedAt) {
    const id = this.resolveTaskId(idOrName) ?? idOrName;
    this.db.prepare('UPDATE tasks SET session_id = ?, session_started_at = ? WHERE id = ?').run(sessionId, startedAt, id);
  }

  setTaskAwaitingReply(idOrName, awaiting, now = isoNow()) {
    const id = this.resolveTaskId(idOrName) ?? idOrName;
    this.db.prepare('UPDATE tasks SET awaiting_reply = ?, next_check_at = CASE WHEN ? THEN NULL ELSE ? END, updated_at = ? WHERE id = ?')
      .run(awaiting ? 1 : 0, awaiting ? 1 : 0, now, now, id);
  }

  removeTask(idOrName) {
    const id = this.resolveTaskId(idOrName);
    if (!id) return false;
    return this.db.prepare('DELETE FROM tasks WHERE id = ?').run(id).changes > 0;
  }

  /** Add a comment to a task. Enqueues `comment_task` for one-off tasks in the same transaction. */
  addComment(taskIdOrName, { author = '', body }, { now = isoNow(), syncExtensions = [] } = {}) {
    const task = this.getTask(taskIdOrName);
    if (!task) return null;
    return inTransaction(this.db, () => {
      const { lastInsertRowid } = this.db.prepare('INSERT INTO task_comments (task_id, author, body, created_at) VALUES (?, ?, ?, ?)')
        .run(task.id, author, body, now);
      const commentId = Number(lastInsertRowid);
      this.db.prepare('UPDATE tasks SET updated_at = ? WHERE id = ?').run(now, task.id);
      if (!task.recurrence) {
        this.#enqueueSyncTx(syncExtensions, 'comment_task', {
          taskId: task.id,
          payload: { comment_id: commentId, author, body, created_at: now },
        }, now);
      }
      return { id: commentId, task_id: task.id, author, body, created_at: now };
    });
  }

  comments(taskIdOrName) {
    const id = this.resolveTaskId(taskIdOrName);
    if (!id) return [];
    return this.db.prepare('SELECT * FROM task_comments WHERE task_id = ? ORDER BY id').all(id).map((row) => ({ ...row }));
  }

  /** Map legacy routine runs (kind='task', task_id IS NULL, name=X) and routine:<name> memory to the synced task ID. */
  remapLegacyRoutine(name, taskId, memberId) {
    inTransaction(this.db, () => {
      this.db.prepare("UPDATE runs SET task_id = ?, member_id = COALESCE(member_id, ?) WHERE kind = 'task' AND task_id IS NULL AND name = ?")
        .run(taskId, memberId, name);
      this.db.prepare('UPDATE memory SET scope = ? WHERE scope = ?').run(`task:${taskId}`, `routine:${name}`);
      this.db.prepare('UPDATE memory SET author = ? WHERE author = ?').run(`task:${taskId}`, `routine:${name}`);
    });
  }

  /** Retire config/mod tasks whose name is no longer in `activeNames`. Returns retired IDs. */
  retireMissingConfigTasks(activeNames, now = isoNow()) {
    const rows = this.db.prepare("SELECT id, name FROM tasks WHERE source <> 'store' AND status <> 'retired'").all();
    const retired = [];
    const stmt = this.db.prepare("UPDATE tasks SET status = 'retired', updated_at = ? WHERE id = ?");
    inTransaction(this.db, () => {
      for (const row of rows) {
        if (!activeNames.has(row.name)) {
          stmt.run(now, row.id);
          retired.push(row.id);
        }
      }
    });
    return retired;
  }

  // Sync extensions: external refs, durable outbox, pull cursors, and conflict-safe import.

  getTaskRef(taskId, extension) {
    const id = this.resolveTaskId(taskId);
    if (!id) return null;
    const row = this.db.prepare('SELECT ref FROM task_refs WHERE task_id = ? AND extension = ?').get(id, extension);
    return row ? row.ref : null;
  }

  getTaskRefs(taskId) {
    const id = this.resolveTaskId(taskId);
    if (!id) return {};
    const rows = this.db.prepare('SELECT extension, ref FROM task_refs WHERE task_id = ? ORDER BY extension').all(id);
    return Object.fromEntries(rows.map((r) => [r.extension, r.ref]));
  }

  findTaskByRef(extension, ref) {
    const row = this.db.prepare('SELECT task_id FROM task_refs WHERE extension = ? AND ref = ?').get(extension, String(ref));
    return row ? this.getTask(row.task_id) : null;
  }

  setTaskRef(taskId, extension, ref, now = isoNow()) {
    const id = this.resolveTaskId(taskId);
    if (!id) throw new StoreError(`task not found: ${taskId}`);
    this.db.prepare(`INSERT INTO task_refs (task_id, extension, ref, updated_at) VALUES (?, ?, ?, ?)
      ON CONFLICT (task_id, extension) DO UPDATE SET ref = excluded.ref, updated_at = excluded.updated_at`)
      .run(id, extension, String(ref), now);
  }

  enqueueSync(extension, op, { taskId = null, payload = {} } = {}, now = isoNow()) {
    const { lastInsertRowid } = this.db.prepare(`INSERT INTO sync_outbox
      (extension, op, task_id, payload, attempts, last_error, next_attempt_at, created_at)
      VALUES (?, ?, ?, ?, 0, NULL, ?, ?)`).run(extension, op, taskId, JSON.stringify(payload), now, now);
    return Number(lastInsertRowid);
  }

  listPendingOutbox({ extension = null, due = null } = {}) {
    const where = ['delivered_at IS NULL'];
    const params = [];
    if (extension !== null) { where.push('extension = ?'); params.push(extension); }
    if (due !== null) { where.push('julianday(next_attempt_at) <= julianday(?)'); params.push(due); }
    return this.db.prepare(`SELECT * FROM sync_outbox WHERE ${where.join(' AND ')} ORDER BY id ASC`)
      .all(...params).map((row) => ({ ...row, payload: JSON.parse(row.payload) }));
  }

  hasPendingUpsert(extension, taskId) {
    return Boolean(this.db.prepare(
      "SELECT 1 FROM sync_outbox WHERE extension = ? AND task_id = ? AND op = 'upsert_task' AND delivered_at IS NULL LIMIT 1",
    ).get(extension, taskId));
  }

  markOutboxDelivered(id, now = isoNow()) {
    this.db.prepare('UPDATE sync_outbox SET delivered_at = ?, last_error = NULL WHERE id = ?').run(now, id);
  }

  recordOutboxError(id, error, { nextAttemptAt }) {
    this.db.prepare('UPDATE sync_outbox SET attempts = attempts + 1, last_error = ?, next_attempt_at = ? WHERE id = ?')
      .run(String(error), nextAttemptAt, id);
  }

  getSyncCursor(extension) {
    const row = this.db.prepare('SELECT cursor FROM sync_cursors WHERE extension = ?').get(extension);
    return row ? row.cursor : null;
  }

  setSyncCursor(extension, cursor, now = isoNow()) {
    this.db.prepare(`INSERT INTO sync_cursors (extension, cursor, updated_at) VALUES (?, ?, ?)
      ON CONFLICT (extension) DO UPDATE SET cursor = excluded.cursor, updated_at = excluded.updated_at`)
      .run(extension, cursor ?? null, now);
  }

  /**
   * Import one task pulled from `extension` by external `ref`.
   * New refs create a one-off task in the store; existing refs update only if remote `updated_at`
   * is strictly newer than the stored `updated_at` (newest updated_at wins).
   * Never echoes back to `extension`; enqueues `upsert_task` for `otherExtensions`.
   */
  applyPulledTask(extension, remote, { now = isoNow(), otherExtensions = [], warn = () => {} } = {}) {
    const ref = String(remote.ref);
    const updatedAt = remote.updated_at && !Number.isNaN(Date.parse(remote.updated_at)) ? remote.updated_at : now;
    const status = TASK_STATUSES.includes(remote.status) ? remote.status : 'open';
    const priority = TASK_PRIORITIES.includes(remote.priority) ? remote.priority : 'medium';
    const due = remote.due !== undefined && isDue(remote.due) ? remote.due : null;
    const project = typeof remote.project === 'string' ? remote.project : '';
    const notes = typeof remote.notes === 'string' ? remote.notes : '';
    const title = String(remote.title).trim();

    let memberId = null;
    if (remote.assignee !== undefined && remote.assignee !== null && String(remote.assignee).trim() !== '') {
      const member = this.getMember(String(remote.assignee).trim());
      if (member) memberId = member.id;
      else warn(`unknown assignee '${remote.assignee}' for ref ${ref}; leaving unassigned`);
    }

    return inTransaction(this.db, () => {
      const existing = this.findTaskByRef(extension, ref);
      if (!existing) {
        const doneAt = status === 'done' ? updatedAt : null;
        let id;
        const insert = this.db.prepare(`INSERT INTO tasks
          (id, project, title, notes, status, priority, member_id, due, done_at, source, created_at, updated_at)
          VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 'store', ?, ?)`);
        for (;;) {
          id = randomUUID().replaceAll('-', '').slice(0, 8);
          try {
            insert.run(id, project, title, notes, status, priority, memberId, due, doneAt, updatedAt, updatedAt);
            break;
          } catch (err) {
            if (!/UNIQUE constraint failed: tasks\.id/.test(err.message)) throw err;
          }
        }
        this.setTaskRef(id, extension, ref, now);
        this.#enqueueSyncTx(otherExtensions, 'upsert_task', { taskId: id }, now);
        if (memberId && OPEN_STATUSES.includes(status)) {
          this.#notifyTaskAssignedTx(memberId, id, title, now);
        }
        return { action: 'created', task: this.getTask(id) };
      }

      const remoteMs = Date.parse(updatedAt);
      const localMs = Date.parse(existing.updated_at);
      if (!Number.isFinite(remoteMs) || (Number.isFinite(localMs) && remoteMs <= localMs)) {
        return { action: 'skipped', task: existing };
      }
      const doneAt = status === 'done' && existing.status !== 'done' ? updatedAt
        : status !== 'done' ? null : existing.done_at;
      const nextMemberId = remote.assignee === undefined ? existing.member_id : memberId;
      this.db.prepare(`UPDATE tasks SET project = ?, title = ?, notes = ?, status = ?, priority = ?,
        member_id = ?, due = ?, done_at = ?, updated_at = ? WHERE id = ?`)
        .run(project || existing.project, title, notes, status, priority, nextMemberId,
          remote.due === undefined ? existing.due : due, doneAt, updatedAt, existing.id);
      this.#enqueueSyncTx(otherExtensions, 'upsert_task', { taskId: existing.id }, now);
      if (nextMemberId && nextMemberId !== existing.member_id && OPEN_STATUSES.includes(status)) {
        this.#notifyTaskAssignedTx(nextMemberId, existing.id, title, now);
      }
      return { action: 'updated', task: this.getTask(existing.id) };
    });
  }

  // Teams (departments owning a conversation thread, a lead member, members, responsibilities, and watches).

  createTeam({ name, goal = '', rules = '', brief_at = '09:00', timeout_minutes = null,
    lead = undefined, lead_role = null, lead_size = null, lead_mode = null }, now = new Date().toISOString()) {
    const insertTeam = this.db.prepare(`INSERT INTO teams
      (id, name, goal, rules, brief_at, timeout_minutes, created_at, updated_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?)`);
    const insertLead = this.db.prepare(`INSERT INTO members
      (id, name, team_id, role, lead, size, mode, created_at, updated_at)
      VALUES (?, ?, ?, ?, 1, ?, ?, ?, ?)`);
    return inTransaction(this.db, () => {
      let teamId;
      for (;;) {
        teamId = randomUUID().replaceAll('-', '').slice(0, 8);
        try {
          insertTeam.run(teamId, name, goal, rules, brief_at, timeout_minutes, now, now);
          break;
        } catch (err) {
          if (/UNIQUE constraint failed: teams\.name/.test(err.message)) throw new StoreError(`team already exists: ${name}`);
          if (!/UNIQUE constraint failed: teams\.id/.test(err.message)) throw err;
        }
      }
      const leadName = lead ?? name;
      for (;;) {
        const memberId = randomUUID().replaceAll('-', '').slice(0, 8);
        try {
          insertLead.run(memberId, leadName, teamId, lead_role, lead_size, lead_mode, now, now);
          break;
        } catch (err) {
          if (/UNIQUE constraint failed: members\.name/.test(err.message)) throw new StoreError(`member already exists: ${leadName}`);
          if (!/UNIQUE constraint failed: members\.id/.test(err.message)) throw err;
        }
      }
      return this.getTeam(teamId);
    });
  }

  getTeam(idOrName) {
    const row = this.db.prepare(`${TEAM_SELECT} WHERE t.id = ?`).get(idOrName)
      ?? this.db.prepare(`${TEAM_SELECT} WHERE t.name = ?`).get(idOrName);
    return teamRow(row);
  }

  listTeams() {
    return this.db.prepare(`${TEAM_SELECT} ORDER BY t.created_at, t.id`).all().map(teamRow);
  }

  /**
   * True when an owner has an unread incoming user message (optionally strictly after a timestamp).
   * For a team, also checks its lead member's inbox because team rounds consume both.
   */
  hasUnreadUserMessage(kind, ownerId, { after = null } = {}) {
    const id = String(ownerId);
    const afterIso = after instanceof Date ? after.toISOString() : after;
    const afterClause = afterIso !== null ? ' AND julianday(at) > julianday(?)' : '';
    const params = afterIso !== null ? [kind, id, afterIso] : [kind, id];
    const direct = this.db.prepare(`SELECT 1 FROM messages WHERE owner_kind = ? AND owner_id = ?
      AND direction = 'in' AND origin = 'user' AND read_at IS NULL${afterClause} LIMIT 1`).get(...params);
    if (direct) return true;
    if (kind !== 'team') return false;
    const leadAfterClause = afterIso !== null ? ' AND julianday(msg.at) > julianday(?)' : '';
    const leadParams = afterIso !== null ? [id, afterIso] : [id];
    return Boolean(this.db.prepare(`SELECT 1 FROM messages msg
      JOIN members lead ON lead.id = msg.owner_id AND lead.team_id = ? AND lead.lead = 1
      WHERE msg.owner_kind = 'member' AND msg.direction = 'in' AND msg.origin = 'user' AND msg.read_at IS NULL${leadAfterClause}
      LIMIT 1`).get(...leadParams));
  }

  /**
   * Details when an owner (kind 'team' | 'member' | 'task') is backing off after failed rounds,
   * or null if not currently backing off.
   */
  errorBackoffInfo(kind, ownerId, { now = isoNow(), baseMinutes = 30 } = {}) {
    if (this.version < 24) return null;
    const col = { team: 'team_id', member: 'member_id', task: 'task_id' }[kind];
    if (!col) return null;
    const rows = this.db.prepare(`SELECT status, started_at, ended_at FROM runs
      WHERE kind = ? AND ${col} = ? AND dry_run = 0 AND status IN ('ok', 'issues', 'error', 'skipped')
      ORDER BY id DESC LIMIT 12`).all(kind, ownerId);
    if (!rows.length || !['error', 'skipped'].includes(rows[0].status)) return null;
    let failures = 0;
    while (failures < rows.length && ['error', 'skipped'].includes(rows[failures].status)) failures += 1;
    const base = Number(baseMinutes);
    const minutes = Math.min(base * 2 ** (failures - 1), Math.max(240, base));
    const failedAt = rows[0].ended_at ?? rows[0].started_at;
    const nowIso = now instanceof Date ? now.toISOString() : now;
    const failedMs = Date.parse(failedAt);
    if (Date.parse(nowIso) - failedMs >= minutes * 60_000) return null;
    if (this.hasUnreadUserMessage(kind, ownerId, { after: failedAt })) return null;
    return {
      kind,
      id: ownerId,
      failures,
      status: rows[0].status,
      failed_at: failedAt,
      retry_at: new Date(failedMs + minutes * 60_000).toISOString(),
    };
  }

  /**
   * True while an owner (kind 'team' | 'member' | 'task') is backing off after failed rounds:
   * its latest finished round ended in error/skipped and fewer than base * 2^(n-1) minutes
   * (capped at 240, n = consecutive failures) have passed, unless a user-origin message
   * arrived after that failure (which wakes it once).
   */
  isInErrorBackoff(kind, ownerId, options = {}) {
    return Boolean(this.errorBackoffInfo(kind, ownerId, options));
  }

  /** List active teams, members, and recurring tasks currently in error backoff. */
  listErrorBackoff({ now = isoNow(), baseMinutes = 30 } = {}) {
    if (this.version < 24) return [];
    const results = [];
    for (const team of this.listTeams()) {
      if (team.paused_at) continue;
      const info = this.errorBackoffInfo('team', team.id, { now, baseMinutes });
      if (info) results.push({ ...info, name: team.name });
    }
    for (const member of this.listMembers()) {
      if (member.paused_at || member.lead) continue;
      const info = this.errorBackoffInfo('member', member.id, { now, baseMinutes });
      if (info) results.push({ ...info, name: member.name });
    }
    for (const task of this.listTasks({ recurring: true, status: 'open', includeRetired: false })) {
      const info = this.errorBackoffInfo('task', task.id, { now, baseMinutes });
      if (info) results.push({ ...info, name: task.name ?? task.title });
    }
    return results;
  }

  listDueTeams(due, { errorBackoffMinutes = 30, workIntervalMinutes = 60 } = {}) {
    const nowIso = due instanceof Date ? due.toISOString() : due;
    const interval = Number(workIntervalMinutes);
    const params = [nowIso];
    let leadInboxDue = `EXISTS (
      SELECT 1 FROM messages msg
      JOIN members lead ON lead.id = msg.owner_id AND lead.team_id = t.id AND lead.lead = 1
      WHERE msg.owner_kind = 'member' AND msg.direction = 'in' AND msg.read_at IS NULL
    )`;
    let leadTasksDue = '0';
    if (Number.isFinite(interval) && interval > 0) {
      const cutoff = new Date(Date.parse(nowIso) - interval * 60_000).toISOString();
      params.push(cutoff);
      leadTasksDue = `EXISTS (
        SELECT 1 FROM tasks tk
        JOIN members lead ON lead.id = tk.member_id AND lead.team_id = t.id AND lead.lead = 1
        WHERE tk.recurrence IS NULL AND tk.status IN ('open', 'in_progress')
      ) AND NOT EXISTS (
        SELECT 1 FROM runs r WHERE r.kind = 'team' AND r.team_id = t.id AND r.dry_run = 0
          AND julianday(r.started_at) > julianday(?)
      )`;
    }
    return this.db.prepare(`${TEAM_SELECT}
      WHERE t.paused_at IS NULL AND (
        EXISTS (SELECT 1 FROM messages m WHERE m.owner_kind = 'team' AND m.owner_id = t.id AND m.direction = 'in' AND m.read_at IS NULL)
        OR (t.next_check_at IS NOT NULL AND julianday(t.next_check_at) <= julianday(?))
        OR ${leadInboxDue}
        OR (${leadTasksDue})
      )
      ORDER BY t.next_check_at, t.created_at, t.id`).all(...params).map(teamRow)
      .filter((team) => !this.isInErrorBackoff('team', team.id, { now: due, baseMinutes: errorBackoffMinutes }));
  }

  setTeamPaused(idOrName, paused, now = new Date().toISOString()) {
    const team = this.getTeam(idOrName);
    if (!team) return null;
    if (Boolean(team.paused_at) === paused) return team;
    this.db.prepare('UPDATE teams SET paused_at = ?, updated_at = ? WHERE id = ?')
      .run(paused ? now : null, now, team.id);
    return this.getTeam(team.id);
  }

  setTeamSession(id, sessionId, startedAt) {
    this.db.prepare('UPDATE teams SET session_id = ?, session_started_at = ? WHERE id = ?').run(sessionId, startedAt, id);
  }

  clearTeamNextCheck(id, now = new Date().toISOString()) {
    this.db.prepare('UPDATE teams SET next_check_at = NULL, updated_at = ? WHERE id = ?').run(now, id);
  }

  updateTeam(idOrName, changes, now = new Date().toISOString()) {
    const existing = this.getTeam(idOrName);
    if (!existing) return null;
    const fields = TEAM_FIELDS.filter((field) => changes[field] !== undefined);
    if (!fields.length) return existing;
    try {
      this.db.prepare(`UPDATE teams SET ${fields.map((f) => `${f} = ?`).join(', ')}, updated_at = ? WHERE id = ?`)
        .run(...fields.map((f) => changes[f]), now, existing.id);
    } catch (err) {
      if (/UNIQUE constraint failed: teams\.name/.test(err.message)) throw new StoreError(`team already exists: ${changes.name}`);
      throw err;
    }
    return this.getTeam(existing.id);
  }

  setTeamLastBrief(teamId, dateStr, now = new Date().toISOString()) {
    this.db.prepare('UPDATE teams SET last_brief_on = ?, last_brief_at = ?, updated_at = ? WHERE id = ?')
      .run(dateStr, now, now, teamId);
    return this.getTeam(teamId);
  }

  removeTeam(idOrName, { withTasks = false } = {}) {
    const existing = this.getTeam(idOrName);
    if (!existing) return null;
    return inTransaction(this.db, () => {
      const active = this.db.prepare(`SELECT COUNT(*) AS n FROM tasks
        WHERE recurrence IS NOT NULL AND member_id IN (SELECT id FROM members WHERE team_id = ?) AND status = 'open'`).get(existing.id).n;
      if (active > 0 && !withTasks) {
        throw new StoreError(`team '${existing.name}' owns ${active} active recurring ${active === 1 ? 'task' : 'tasks'}; pause or remove them first, or pass --with-tasks`);
      }
      if (withTasks) {
        this.db.prepare('DELETE FROM tasks WHERE recurrence IS NOT NULL AND member_id IN (SELECT id FROM members WHERE team_id = ?)').run(existing.id);
      }
      this.db.prepare('DELETE FROM teams WHERE id = ?').run(existing.id);
      return existing;
    });
  }

  // Members (persistent employees belonging to a team; at most one lead per team).

  createMember({ name, team_id = null, role = null, lead = false, size = null, mode = null, approval = [] }, now = new Date().toISOString()) {
    if (lead && !team_id) throw new StoreError('a lead member must belong to a team');
    const withApproval = this.version >= 38;
    const insert = this.db.prepare(`INSERT INTO members
      (id, name, team_id, role, lead, size, mode${withApproval ? ', approval' : ''}, created_at, updated_at)
      VALUES (?, ?, ?, ?, ?, ?, ?${withApproval ? ', ?' : ''}, ?, ?)`);
    for (;;) {
      const id = randomUUID().replaceAll('-', '').slice(0, 8);
      try {
        insert.run(id, name, team_id, role, lead ? 1 : 0, size, mode, ...(withApproval ? [JSON.stringify(approval ?? [])] : []), now, now);
        return this.getMember(id);
      } catch (err) {
        if (/UNIQUE constraint failed: members\.name/.test(err.message)) throw new StoreError(`member already exists: ${name}`);
        if (/UNIQUE constraint failed: members\.team_id/.test(err.message)) throw new StoreError('team already has a lead');
        if (!/UNIQUE constraint failed: members\.id/.test(err.message)) throw err;
      }
    }
  }

  getMember(idOrName) {
    const row = this.db.prepare(`${MEMBER_SELECT} WHERE m.id = ?`).get(idOrName)
      ?? this.db.prepare(`${MEMBER_SELECT} WHERE m.name = ?`).get(idOrName);
    return memberRow(row);
  }

  getTeamLead(teamId) {
    return memberRow(this.db.prepare(`${MEMBER_SELECT} WHERE m.team_id = ? AND m.lead = 1`).get(teamId));
  }

  listMembers({ teamId = null } = {}) {
    return this.db.prepare(`${MEMBER_SELECT}
      WHERE (? IS NULL OR m.team_id = ?)
      ORDER BY m.lead DESC, m.created_at, m.id`).all(teamId, teamId).map(memberRow);
  }

  listDueMembers({ now = isoNow(), workIntervalMinutes = 60, errorBackoffMinutes = 30 } = {}) {
    const due = this.#listDueMembersRaw({ now, workIntervalMinutes });
    return due.filter((m) => !this.isInErrorBackoff('member', m.id, { now, baseMinutes: errorBackoffMinutes }));
  }

  #listDueMembersRaw({ now, workIntervalMinutes }) {
    const nowIso = now instanceof Date ? now.toISOString() : now;
    const interval = Number(workIntervalMinutes);
    const inboxDue = `EXISTS (
      SELECT 1 FROM messages msg
      WHERE msg.owner_kind = 'member' AND msg.owner_id = m.id
        AND msg.direction = 'in' AND msg.read_at IS NULL
        AND NOT (m.lead = 1 AND msg.kind = 'update')
    )`;
    if (!Number.isFinite(interval) || interval <= 0) {
      return this.db.prepare(`${MEMBER_SELECT}
        WHERE m.lead = 0 AND m.paused_at IS NULL
          AND (m.team_id IS NULL OR t.paused_at IS NULL)
          AND ${inboxDue}
        ORDER BY m.created_at, m.id`).all().map(memberRow);
    }
    const cutoff = new Date(Date.parse(nowIso) - interval * 60_000).toISOString();
    return this.db.prepare(`${MEMBER_SELECT}
      WHERE m.lead = 0 AND m.paused_at IS NULL
        AND (m.team_id IS NULL OR t.paused_at IS NULL)
        AND (
          ${inboxDue}
          OR (
            EXISTS (
              SELECT 1 FROM tasks tk
              WHERE tk.member_id = m.id
                AND tk.recurrence IS NULL
                AND tk.status IN ('open', 'in_progress')
            )
            AND NOT EXISTS (
              SELECT 1 FROM runs r
              WHERE r.kind = 'member' AND r.member_id = m.id AND r.dry_run = 0
                AND julianday(r.started_at) > julianday(?)
            )
          )
        )
      ORDER BY m.created_at, m.id`).all(cutoff).map(memberRow);
  }

  setMemberPaused(idOrName, paused, now = new Date().toISOString()) {
    const member = this.getMember(idOrName);
    if (!member) return null;
    if (Boolean(member.paused_at) === paused) return member;
    this.db.prepare('UPDATE members SET paused_at = ?, updated_at = ? WHERE id = ?')
      .run(paused ? now : null, now, member.id);
    return this.getMember(member.id);
  }

  updateMember(idOrName, changes, now = new Date().toISOString()) {
    const existing = this.getMember(idOrName);
    if (!existing) return null;
    const next = { ...changes };
    if (next.team_id === null && next.lead === true) {
      throw new StoreError('a lead member must belong to a team');
    }
    if (next.team_id === null && next.lead === undefined && existing.lead) {
      next.lead = false;
    }
    const effectiveTeamId = next.team_id !== undefined ? next.team_id : existing.team_id;
    const effectiveLead = next.lead !== undefined ? Boolean(next.lead) : existing.lead;
    if (effectiveLead && !effectiveTeamId) {
      throw new StoreError('a lead member must belong to a team');
    }
    const fields = MEMBER_FIELDS.filter((field) => next[field] !== undefined && (field !== 'approval' || this.version >= 38));
    if (!fields.length) return existing;
    try {
      this.db.prepare(`UPDATE members SET ${fields.map((f) => `${f} = ?`).join(', ')}, updated_at = ? WHERE id = ?`)
        .run(...fields.map((f) => {
          if (f === 'lead') return next[f] ? 1 : 0;
          if (f === 'approval') return typeof next[f] === 'string' ? next[f] : JSON.stringify(next[f] ?? []);
          return next[f];
        }), now, existing.id);
    } catch (err) {
      if (/UNIQUE constraint failed: members\.name/.test(err.message)) throw new StoreError(`member already exists: ${next.name}`);
      if (/UNIQUE constraint failed: members\.team_id/.test(err.message)) throw new StoreError('team already has a lead');
      throw err;
    }
    return this.getMember(existing.id);
  }

  removeMember(idOrName) {
    const existing = this.getMember(idOrName);
    if (!existing) return null;
    this.db.prepare('DELETE FROM members WHERE id = ?').run(existing.id);
    return existing;
  }

  listLatestRunsByMember(memberIds) {
    if (!memberIds.length) return new Map();
    const placeholders = memberIds.map(() => '?').join(', ');
    const rows = this.db.prepare(`SELECT r.* FROM runs r
      INNER JOIN (SELECT member_id, MAX(id) AS max_id FROM runs WHERE member_id IN (${placeholders}) AND ended_at IS NOT NULL GROUP BY member_id) latest
      ON r.id = latest.max_id`).all(...memberIds);
    return new Map(rows.map((row) => [row.member_id, this.runView(row)]));
  }

  listRunsByMemberBatch(memberIds, { since = null, limitPerMember = 5 } = {}) {
    if (!memberIds.length) return new Map();
    const placeholders = memberIds.map(() => '?').join(', ');
    const rows = this.db.prepare(`SELECT * FROM runs WHERE member_id IN (${placeholders}) AND ended_at IS NOT NULL
      ${since ? 'AND ended_at >= ?' : ''} ORDER BY id DESC`).all(...memberIds, ...(since ? [since] : []));
    const byMember = new Map();
    for (const row of rows) {
      const list = byMember.get(row.member_id) ?? [];
      if (list.length < limitPerMember) {
        list.push(this.runView(row));
        byMember.set(row.member_id, list);
      }
    }
    return byMember;
  }

  // Watches (cheap read-only shell signals owned by teams).

  createWatch({ team_id, name, command, every_minutes = 15, metric = false }, now = new Date().toISOString()) {
    const insert = this.db.prepare(`INSERT INTO watches
      (id, team_id, name, command, every_minutes, metric, next_run_at, created_at, updated_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`);
    return inTransaction(this.db, () => {
      if (metric) this.db.prepare('UPDATE watches SET metric = 0 WHERE team_id = ? AND metric = 1').run(team_id);
      for (;;) {
        const id = randomUUID().replaceAll('-', '').slice(0, 8);
        try {
          insert.run(id, team_id, name, command, every_minutes, metric ? 1 : 0, now, now, now);
          return this.getWatch(id);
        } catch (err) {
          if (!/UNIQUE constraint failed: watches\.id/.test(err.message)) throw err;
        }
      }
    });
  }

  getWatch(id) { return this.db.prepare('SELECT * FROM watches WHERE id = ?').get(id) ?? null; }

  listWatches({ teamId = null, due = null } = {}) {
    return this.db.prepare(`SELECT * FROM watches WHERE (? IS NULL OR team_id = ?)
      AND (? IS NULL OR (status = 'active' AND julianday(next_run_at) <= julianday(?)))
      ORDER BY created_at, id`).all(teamId, teamId, due, due);
  }

  updateWatch(id, changes, now = new Date().toISOString()) {
    const existing = this.getWatch(id);
    if (!existing) return null;
    const fields = ['name', 'command', 'every_minutes', 'status', 'metric'].filter((f) => changes[f] !== undefined);
    if (!fields.length) return existing;
    const resume = changes.status === 'active' ? ', next_run_at = ?' : '';
    return inTransaction(this.db, () => {
      if (changes.metric === true) this.db.prepare('UPDATE watches SET metric = 0 WHERE team_id = ? AND metric = 1 AND id <> ?').run(existing.team_id, id);
      this.db.prepare(`UPDATE watches SET ${fields.map((f) => `${f} = ?`).join(', ')}${resume}, updated_at = ? WHERE id = ?`)
        .run(...fields.map((f) => (f === 'metric' ? (changes[f] ? 1 : 0) : changes[f])), ...(resume ? [now] : []), now, id);
      return this.getWatch(id);
    });
  }

  recordWatchRun(id, { output, hash, error = null, changed = false }, now = new Date().toISOString()) {
    const watch = this.getWatch(id);
    if (!watch) return null;
    const count = error ? watch.error_count + 1 : 0;
    this.db.prepare(`UPDATE watches SET last_output = ?, last_hash = ?, previous_output = ?, last_run_at = ?, next_run_at = ?,
      last_error = ?, error_count = ?, failure_notified = ?, last_change_at = ?, updated_at = ? WHERE id = ?`)
      .run(error ? watch.last_output : output, error ? watch.last_hash : hash,
        changed ? watch.last_output : watch.previous_output, now,
        new Date(Date.parse(now) + watch.every_minutes * 60_000).toISOString(), error, count,
        error ? watch.failure_notified : 0, changed ? now : watch.last_change_at, now, id);
    return this.getWatch(id);
  }

  markWatchFailureNotified(id) {
    this.db.prepare('UPDATE watches SET failure_notified = 1 WHERE id = ?').run(id);
  }

  removeWatch(id) { return this.db.prepare('DELETE FROM watches WHERE id = ?').run(id).changes > 0; }

  // Role improvement proposals (a member proposes new text for its own role file; never applied automatically).

  createRoleProposal({ member_id, text }, now = isoNow()) {
    const { lastInsertRowid } = this.db.prepare(
      "INSERT INTO role_proposals (member_id, text, status, created_at) VALUES (?, ?, 'pending', ?)",
    ).run(member_id, text, now);
    return this.getRoleProposal(Number(lastInsertRowid));
  }

  getRoleProposal(id) {
    return this.db.prepare(`SELECT rp.*, m.name AS member_name FROM role_proposals rp
      LEFT JOIN members m ON m.id = rp.member_id WHERE rp.id = ?`).get(id) ?? null;
  }

  listRoleProposals({ memberId = null, teamId = null, status = null } = {}) {
    return this.db.prepare(`SELECT rp.*, m.name AS member_name FROM role_proposals rp
      LEFT JOIN members m ON m.id = rp.member_id
      WHERE (? IS NULL OR rp.member_id = ?) AND (? IS NULL OR m.team_id = ?)
      AND (? IS NULL OR rp.status = ?) ORDER BY rp.id`).all(memberId, memberId, teamId, teamId, status, status);
  }

  decideRoleProposal(id, status, { decidedBy = null, now = isoNow() } = {}) {
    if (!this.getRoleProposal(id)) return null;
    this.db.prepare('UPDATE role_proposals SET status = ?, decided_at = ?, decided_by = ? WHERE id = ?')
      .run(status, now, decidedBy, id);
    return this.getRoleProposal(id);
  }

  listLatestRunsByTask(taskIds) {
    if (!taskIds.length) return new Map();
    const placeholders = taskIds.map(() => '?').join(', ');
    const rows = this.db.prepare(`SELECT r.* FROM runs r
      INNER JOIN (SELECT task_id, MAX(id) AS max_id FROM runs WHERE kind = 'task' AND task_id IN (${placeholders}) GROUP BY task_id) latest
      ON r.id = latest.max_id`).all(...taskIds);
    return new Map(rows.map((row) => [row.task_id, roundRow(row)]));
  }

  listRunsByTaskBatch(taskIds, { since = null, limitPerTask = 5 } = {}) {
    if (!taskIds.length) return new Map();
    const placeholders = taskIds.map(() => '?').join(', ');
    const whereSince = since ? 'AND started_at >= ?' : '';
    const params = since ? [...taskIds, since] : [...taskIds];
    const rows = this.db.prepare(`SELECT * FROM runs WHERE kind = 'task' AND task_id IN (${placeholders}) ${whereSince} ORDER BY id DESC`).all(...params);
    const byTask = new Map();
    for (const row of rows) {
      const list = byTask.get(row.task_id) ?? [];
      if (list.length < limitPerTask) {
        list.push(roundRow(row));
        byTask.set(row.task_id, list);
      }
    }
    return byTask;
  }

  listWaitingTaskQuestions(taskIds) {
    if (!taskIds.length) return new Map();
    const placeholders = taskIds.map(() => '?').join(', ');
    const rows = this.db.prepare(`SELECT m.* FROM messages m
      INNER JOIN (SELECT owner_id, MAX(id) AS max_id FROM messages
        WHERE owner_kind = 'task' AND owner_id IN (${placeholders}) AND direction = 'out' AND kind = 'question' GROUP BY owner_id) latest
      ON m.id = latest.max_id`).all(...taskIds);
    return new Map(rows.map((row) => [row.owner_id, { ...row }]));
  }

  #updateTaskAfterRun(taskId, { status, digest, nextCheckAt, readMessageIds = [] }, now) {
    if (digest !== undefined) this.db.prepare('UPDATE tasks SET digest = ? WHERE id = ?').run(digest, taskId);
    const markRead = this.db.prepare("UPDATE messages SET read_at = ? WHERE id = ? AND owner_kind = 'task' AND owner_id = ? AND direction = 'in' AND read_at IS NULL");
    for (const id of readMessageIds) markRead.run(now, id, taskId);
    this.db.prepare(`UPDATE tasks SET last_run_at = ?,
      next_check_at = CASE WHEN EXISTS (SELECT 1 FROM messages WHERE owner_kind = 'task' AND owner_id = ? AND direction = 'in' AND read_at IS NULL)
        THEN ? ELSE ? END,
      awaiting_reply = CASE WHEN EXISTS (SELECT 1 FROM messages WHERE owner_kind = 'task' AND owner_id = ? AND direction = 'in' AND read_at IS NULL)
        THEN 0 ELSE awaiting_reply END,
      status = CASE WHEN ? = 'done' THEN 'done' ELSE status END,
      done_at = CASE WHEN ? = 'done' THEN ? ELSE done_at END,
      updated_at = ? WHERE id = ?`).run(now, taskId, now, nextCheckAt ?? null, taskId, status, status, now, now, taskId);
  }

  #updateTeamAfterRun(teamId, { digest, nextCheckAt, readMessageIds = [], readUpdateIds = [], readLeadMessageIds = [] }, now) {
    if (digest !== undefined) this.db.prepare('UPDATE teams SET digest = ? WHERE id = ?').run(digest, teamId);
    const markRead = this.db.prepare("UPDATE messages SET read_at = ? WHERE id = ? AND owner_kind = 'team' AND owner_id = ? AND direction = 'in' AND read_at IS NULL");
    for (const id of readMessageIds) markRead.run(now, id, teamId);
    if (readUpdateIds.length) {
      const markUpdateRead = this.db.prepare(`UPDATE messages SET read_at = ? WHERE id = ? AND owner_kind = 'task'
        AND direction = 'out' AND kind = 'update' AND read_at IS NULL
        AND owner_id IN (SELECT t.id FROM tasks t JOIN members m ON m.id = t.member_id WHERE m.team_id = ?)`);
      for (const id of readUpdateIds) markUpdateRead.run(now, id, teamId);
    }
    if (readLeadMessageIds.length) {
      const markLeadMessageRead = this.db.prepare(`UPDATE messages SET read_at = ? WHERE id = ? AND owner_kind = 'member'
        AND direction = 'in' AND read_at IS NULL
        AND owner_id IN (SELECT id FROM members WHERE team_id = ? AND lead = 1)`);
      for (const id of readLeadMessageIds) markLeadMessageRead.run(now, id, teamId);
    }
    this.db.prepare(`UPDATE teams SET
      next_check_at = CASE WHEN EXISTS (SELECT 1 FROM messages WHERE owner_kind = 'team' AND owner_id = ? AND direction = 'in' AND read_at IS NULL)
        THEN ? ELSE ? END,
      updated_at = ? WHERE id = ?`).run(teamId, now, nextCheckAt ?? null, now, teamId);
  }

  #updateMemberAfterRun(memberId, { readMessageIds = [] }, now) {
    const markRead = this.db.prepare("UPDATE messages SET read_at = ? WHERE id = ? AND owner_kind = 'member' AND owner_id = ? AND direction = 'in' AND read_at IS NULL");
    for (const id of readMessageIds) markRead.run(now, id, memberId);
  }

  listRunsFeed({ after = null, taskId = null, teamId = null, memberId = null, limit = 100, changedSince = null } = {}) {
    const where = ["r.kind IN ('task', 'team', 'member')"];
    const params = [];
    if (after !== null) { where.push('r.id > ?'); params.push(after); }
    if (taskId !== null) { where.push('r.task_id = ?'); params.push(taskId); }
    if (teamId !== null) { where.push('COALESCE(t.id, mt.id) = ?'); params.push(teamId); }
    if (memberId !== null) { where.push('COALESCE(r.member_id, tk.member_id) = ?'); params.push(memberId); }
    if (changedSince !== null) {
      where.push('(r.started_at >= ? OR r.ended_at >= ?)');
      params.push(changedSince, changedSince);
    }
    const rows = this.db.prepare(`SELECT r.*, tk.title AS task_title, tk.name AS task_name, tk.persona AS task_persona, tk.source AS task_source,
      m.id AS member_meta_id, m.name AS member_name,
      COALESCE(t.id, mt.id) AS team_meta_id, COALESCE(t.name, mt.name) AS team_name
      FROM runs r
      LEFT JOIN tasks tk ON r.kind = 'task' AND tk.id = r.task_id
      LEFT JOIN members m ON m.id = COALESCE(r.member_id, tk.member_id)
      LEFT JOIN teams t ON r.kind = 'team' AND t.id = r.team_id
      LEFT JOIN teams mt ON mt.id = m.team_id
      WHERE ${where.join(' AND ')}
      ORDER BY r.id ${after === null ? 'DESC' : 'ASC'} LIMIT ?`).all(...params, limit);
    if (after === null) rows.reverse();
    return rows.map(({ task_title, task_name, task_persona, task_source, member_meta_id, member_name, team_meta_id, team_name, ...row }) => ({
      ...roundRow(row),
      task: row.task_id === null ? null : { id: row.task_id, title: task_title, name: task_name, persona: task_persona, source: task_source },
      member: member_meta_id === null ? null : { id: member_meta_id, name: member_name },
      team: team_meta_id === null ? null : { id: team_meta_id, name: team_name },
    }));
  }

  /** Record how a round runs: whether it is deep, and the tier and model chosen for it. */
  setRunPlan(runId, { deep, tier, model }) {
    this.db.prepare("UPDATE runs SET deep = ?, tier = ?, model = ? WHERE id = ? AND kind IN ('task', 'team', 'member')")
      .run(deep ? 1 : 0, tier, model, runId);
  }

  /** Deep rounds of a recurring task started at or after `since`. */
  countDeepRuns(id, since) {
    return Number(this.db.prepare("SELECT COUNT(*) AS n FROM runs WHERE kind = 'task' AND task_id = ? AND deep = 1 AND julianday(started_at) >= julianday(?)")
      .get(id, since).n);
  }

  /** True if the recurring task has a round other than `exceptRunId` started at or after `since`. */
  hasRunSince(id, since, exceptRunId = null) {
    return Boolean(this.db.prepare("SELECT 1 FROM runs WHERE kind = 'task' AND task_id = ? AND id IS NOT ? AND julianday(started_at) >= julianday(?) LIMIT 1")
      .get(id, exceptRunId, since));
  }

  // Memory notes.

  addMemory({ scope, text, author = '' }) {
    const now = isoNow();
    const { lastInsertRowid } = this.db.prepare('INSERT INTO memory (scope, text, author, created_at, updated_at) VALUES (?, ?, ?, ?, ?)')
      .run(scope, text, author, now, now);
    return this.getMemory(Number(lastInsertRowid));
  }

  getMemory(id) {
    const row = this.db.prepare(`SELECT ${NOTE_COLUMNS} FROM memory WHERE id = ?`).get(id);
    return row ? { ...row } : null;
  }

  /** Notes of the given scopes (all if null), newest first. */
  listMemory({ scopes = null, limit = 50 } = {}) {
    const [where, params] = scopeFilter(scopes);
    return this.db.prepare(`SELECT ${NOTE_COLUMNS} FROM memory ${where ? `WHERE ${where}` : ''} ORDER BY memory.id DESC LIMIT ?`)
      .all(...params, limit).map((row) => ({ ...row }));
  }

  /** All standing rules for the prompt scopes, newest first, regardless of ordinary-note limits. */
  listDurableMemory({ scopes = null } = {}) {
    const [where, params] = scopeFilter(scopes);
    const prefix = "(substr(text, 1, 5) = 'RULE:' OR substr(text, 1, 11) = 'PREFERENCE:' OR substr(text, 1, 9) = 'APPROVED:' OR substr(text, 1, 7) = 'DENIED:')";
    return this.db.prepare(`SELECT ${NOTE_COLUMNS} FROM memory WHERE ${where ? `${where} AND ` : ''}${prefix} ORDER BY memory.id DESC`)
      .all(...params).map((row) => ({ ...row }));
  }

  /**
   * Notes containing every word of `query`: ranked by FTS5 when available, otherwise
   * matched with LIKE (newest first).
   */
  searchMemory(query, { scopes = null, limit = 20 } = {}) {
    const words = query.split(/\s+/).filter(Boolean);
    if (!words.length) return [];
    const [scopeWhere, scopeParams] = scopeFilter(scopes);
    if (this.fts) {
      const match = words.map((w) => `"${w.replaceAll('"', '""')}"`).join(' ');
      return this.db.prepare(`SELECT ${NOTE_COLUMNS} FROM memory_fts JOIN memory ON memory.id = memory_fts.rowid
        WHERE memory_fts MATCH ? ${scopeWhere ? `AND ${scopeWhere}` : ''} ORDER BY bm25(memory_fts), memory.id DESC LIMIT ?`)
        .all(match, ...scopeParams, limit).map((row) => ({ ...row }));
    }
    const likes = words.map(() => "memory.text LIKE ? ESCAPE '\\'");
    const patterns = words.map((w) => `%${w.replace(/[\\%_]/g, (c) => `\\${c}`)}%`);
    return this.db.prepare(`SELECT ${NOTE_COLUMNS} FROM memory WHERE ${[...likes, scopeWhere].filter(Boolean).join(' AND ')}
      ORDER BY memory.id DESC LIMIT ?`).all(...patterns, ...scopeParams, limit).map((row) => ({ ...row }));
  }

  /** Delete a note. Returns whether it existed. */
  removeMemory(id) {
    return this.db.prepare('DELETE FROM memory WHERE id = ?').run(id).changes > 0;
  }

  // History of runs and reports.

  startRun({ kind, name, dryRun = false, logDir = null, workDir = null, notify = null, preflightRequired = false,
    reserved = false, pid = undefined, sessionId = null, taskId = null, teamId = null, memberId = null, startedAt = isoNow() }) {
    // `notify` needs migration 6; a database opened with older migrations (tests) simply lacks it.
    const withNotify = this.version >= 6;
    const withPreflight = this.version >= 10;
    const withTaskCol = this.version >= 24;
    const withDutyCol = !withTaskCol && this.version >= 21;
    const withTeam = this.version >= 22;
    const withMember = this.version >= 23;
    const withSession = this.version >= 34;
    const roundKind = kind === 'task' || kind === 'duty' || kind === 'team' || kind === 'member';
    const resolvedPid = pid !== undefined ? pid : (roundKind || reserved ? null : this.pid);
    const { lastInsertRowid } = this.db.prepare(`INSERT INTO runs (kind, name, dry_run, started_at, log_dir, pid, work_dir${withNotify ? ', notify' : ''}${withPreflight ? ', preflight_required' : ''}${withTaskCol ? ', task_id' : withDutyCol ? ', duty_id' : ''}${withTeam ? ', team_id' : ''}${withMember ? ', member_id' : ''}${withSession ? ', session_id' : ''})
      VALUES (?, ?, ?, ?, ?, ?, ?${withNotify ? ', ?' : ''}${withPreflight ? ', ?' : ''}${withTaskCol || withDutyCol ? ', ?' : ''}${withTeam ? ', ?' : ''}${withMember ? ', ?' : ''}${withSession ? ', ?' : ''})`)
      .run(kind, name, dryRun ? 1 : 0, startedAt, logDir, resolvedPid, workDir,
        ...(withNotify ? [notify] : []), ...(withPreflight ? [preflightRequired ? 1 : 0] : []),
        ...(withTaskCol || withDutyCol ? [taskId] : []), ...(withTeam ? [teamId] : []), ...(withMember ? [memberId] : []),
        ...(withSession ? [sessionId] : []));
    const id = Number(lastInsertRowid);
    this.runStarts.set(id, Date.now());
    return id;
  }

  /** Record active execution metadata (tool, model, optional session_id, optional pid, optional runner_pgid) while a run is running. */
  setRunExecution(id, { tool = undefined, model = undefined, sessionId = undefined, pid = undefined, runnerPgid = undefined } = {}) {
    const sets = [];
    const params = [];
    if (tool !== undefined) { sets.push('tool = ?'); params.push(tool); }
    if (model !== undefined) { sets.push('model = ?'); params.push(model); }
    if (sessionId !== undefined && this.version >= 34) { sets.push('session_id = ?'); params.push(sessionId); }
    if (pid !== undefined) { sets.push('pid = ?'); params.push(pid); }
    if (runnerPgid !== undefined && this.version >= 36) { sets.push('runner_pgid = ?'); params.push(runnerPgid); }
    if (!sets.length) return;
    this.db.prepare(`UPDATE runs SET ${sets.join(', ')} WHERE id = ?`).run(...params, id);
  }

  /** Update a run's runner session_id once reported by the CLI. */
  setRunSession(id, sessionId) {
    if (this.version < 34) return;
    this.db.prepare('UPDATE runs SET session_id = ? WHERE id = ?').run(sessionId ?? null, id);
  }

  /** Record the detached runner child's process group ID (pgid === child.pid) on a running run. */
  setRunPgid(id, pgid) {
    if (this.version < 36) return;
    this.db.prepare("UPDATE runs SET runner_pgid = ? WHERE id = ? AND status = 'running'").run(pgid ?? null, id);
  }

  /** Mark a running run with a stop reason before signalling so the exiting parent preserves it. */
  markRunStopping(id, summary = 'stopped by user') {
    this.db.prepare("UPDATE runs SET summary = ? WHERE id = ? AND status = 'running'").run(summary, id);
  }

  /** Update a run's PID (e.g. when a detached steer continuation takes over the run). */
  setRunPid(id, pid) {
    this.db.prepare('UPDATE runs SET pid = ? WHERE id = ?').run(pid ?? null, id);
  }

  /** Clear a run's PID and runner_pgid before stopping a steered turn so the dying process will not finalize it. */
  clearRunPid(id) {
    const pgidSql = this.version >= 36 ? ', runner_pgid = NULL' : '';
    this.db.prepare(`UPDATE runs SET pid = NULL${pgidSql} WHERE id = ? AND status = 'running'`).run(id);
  }

  /** Re-attach a steered continuation process to an existing running run without replacing its log_dir. */
  claimSteerRun(id) {
    const row = this.getRun(id);
    if (!row || row.status !== 'running') {
      throw new StoreError(`run ${id} is not a running run`);
    }
    const pgidSql = this.version >= 36 ? ', runner_pgid = NULL' : '';
    this.db.prepare(`UPDATE runs SET pid = ?${pgidSql} WHERE id = ? AND status = 'running'`).run(this.pid, id);
    if (!this.runStarts.has(id)) {
      const startedMs = Date.parse(row.started_at);
      this.runStarts.set(id, Number.isFinite(startedMs) ? startedMs : Date.now());
    }
    return row;
  }

  /** Atomically attach this agent process to an MCP-reserved run. */
  claimAgentRun(id, name, { dryRun = false, logDir = null, workDir = null, notify = null, preflightRequired = false, memberId = null } = {}) {
    const row = this.getRun(id);
    const queued = this.version >= 30 ? this.db.prepare('SELECT claimed_at FROM queued_agents WHERE run_id = ?').get(id) : null;
    if (!row || row.kind !== 'agent' || row.name !== name || row.status !== 'running'
      || (row.pid !== null && (row.pid !== this.pid || !queued || queued.claimed_at !== null))) {
      throw new StoreError(`run ${id} is not an unclaimed agent run for ${name}`);
    }
    const withNotify = this.version >= 6;
    const withPreflight = this.version >= 10;
    const withMember = this.version >= 23;
    const pidCondition = this.version >= 30 ? `(pid IS NULL OR
      (pid = ? AND EXISTS (SELECT 1 FROM queued_agents WHERE run_id = runs.id AND claimed_at IS NULL)))` : 'pid IS NULL';
    const result = this.db.prepare(`UPDATE runs SET pid = ?, dry_run = ?, log_dir = ?, work_dir = ?${withNotify ? ', notify = ?' : ''}${withPreflight ? ', preflight_required = ?' : ''}${withMember ? ', member_id = COALESCE(member_id, ?)' : ''}
      WHERE id = ? AND kind = 'agent' AND name = ? AND status = 'running' AND ${pidCondition}`)
      .run(this.pid, dryRun ? 1 : 0, logDir, workDir, ...(withNotify ? [notify] : []),
        ...(withPreflight ? [preflightRequired ? 1 : 0] : []), ...(withMember ? [memberId] : []), id, name,
        ...(this.version >= 30 ? [this.pid] : []));
    if (result.changes !== 1) throw new StoreError(`run ${id} was already claimed`);
    if (queued) this.db.prepare('UPDATE queued_agents SET claimed_at = ? WHERE run_id = ? AND claimed_at IS NULL').run(isoNow(), id);
    this.runStarts.set(id, Date.now());
    return id;
  }

  /** Reserve a child-agent run and persist its CLI inputs until the scheduler dispatches it. */
  reserveQueuedAgent({ name, task, options = {}, notify = null, workDir = null, dryRun = false, preflightRequired = false, memberId = null }) {
    const id = this.startRun({ kind: 'agent', name, reserved: true, notify, workDir, dryRun, preflightRequired, memberId });
    this.db.prepare('INSERT INTO queued_agents (run_id, task, options, created_at) VALUES (?, ?, ?, ?)')
      .run(id, task, JSON.stringify(options), isoNow());
    return id;
  }

  /** Oldest queued child-agent runs, including their persisted invocation arguments. */
  listQueuedAgents({ limit = 100 } = {}) {
    return this.db.prepare(`SELECT q.run_id, r.name, r.notify, q.task, q.options, q.created_at
      FROM queued_agents q JOIN runs r ON r.id = q.run_id
      WHERE q.launched_at IS NULL AND r.status = 'running' AND r.pid IS NULL
      ORDER BY q.run_id ASC LIMIT ?`).all(limit).map((row) => ({ ...row, options: JSON.parse(row.options) }));
  }

  /** Number of dispatched queued agents that have not finished. */
  countLaunchedQueuedAgents() {
    return Number(this.db.prepare(`SELECT COUNT(*) AS count FROM queued_agents q JOIN runs r ON r.id = q.run_id
      WHERE q.launched_at IS NOT NULL AND r.status = 'running'`).get().count);
  }

  markQueuedAgentLaunched(id, pid, launchedAt = isoNow()) {
    return inTransaction(this.db, () => {
      const changed = this.db.prepare(`UPDATE queued_agents SET launched_at = ? WHERE run_id = ? AND launched_at IS NULL
        AND EXISTS (SELECT 1 FROM runs WHERE id = ? AND status = 'running' AND (pid IS NULL OR pid = ?))`)
        .run(launchedAt, id, id, pid).changes;
      if (changed !== 1) return false;
      this.db.prepare("UPDATE runs SET pid = ? WHERE id = ? AND status = 'running' AND (pid IS NULL OR pid = ?)")
        .run(pid, id, pid);
      return true;
    });
  }

  finishRun(id, { status, tool = null, model = undefined, exitCode = null, summary = '', logDir = undefined,
    actions = undefined, nextCheckAt = undefined, endedAt = isoNow(), digest = undefined,
    sessionId = undefined, inputTokens = undefined, outputTokens = undefined, cachedTokens = undefined,
    costUsd = undefined, actualModel = undefined, force = false,
    readMessageIds = [], readUpdateIds = [], readLeadMessageIds = [] }) {
    const started = this.runStarts.get(id);
    this.runStarts.delete(id);
    const duration = started === undefined ? null : Date.now() - started;
    const current = this.db.prepare('SELECT status, summary FROM runs WHERE id = ?').get(id);
    if (!force && current && current.status !== 'running' && current.summary === 'stopped by user') {
      return false;
    }
    if (!force && current && current.status === 'running' && current.summary === 'stopped by user') {
      status = 'error';
      summary = 'stopped by user';
    }
    const owner = this.version >= 24
      ? this.db.prepare('SELECT kind, task_id, team_id, member_id FROM runs WHERE id = ?').get(id)
      : this.version >= 23
        ? this.db.prepare('SELECT kind, duty_id, team_id, member_id FROM runs WHERE id = ?').get(id)
        : this.version >= 22
          ? this.db.prepare('SELECT kind, duty_id, team_id FROM runs WHERE id = ?').get(id)
          : this.version >= 21 ? this.db.prepare('SELECT kind, duty_id FROM runs WHERE id = ?').get(id) : null;
    const taskId = owner?.kind === 'task' ? (owner.task_id ?? null) : null;
    const teamId = owner?.kind === 'team' ? (owner.team_id ?? null) : null;
    const memberId = owner?.kind === 'member' ? (owner.member_id ?? null) : null;
    // A failed round has no report that acknowledges its inbox. Keep those messages
    // unread so the owner stays due and the next round receives them again.
    const reported = status === 'ok' || status === 'issues';
    if (!reported) {
      readMessageIds = [];
      readUpdateIds = [];
      readLeadMessageIds = [];
    }
    const withSession = this.version >= 34;
    const withUsage = this.version >= 35;
    const withPgid = this.version >= 36;
    const finish = () => {
      this.db.prepare(`UPDATE runs SET status = ?, tool = COALESCE(?, tool), model = COALESCE(?, model), exit_code = ?, summary = ?, ended_at = ?, duration_ms = ?,
        log_dir = COALESCE(?, log_dir)${this.version >= 21 ? ', actions = COALESCE(?, actions), next_check_at = ?' : ''}${withSession ? ', session_id = COALESCE(?, session_id)' : ''}${withUsage ? ', input_tokens = CASE WHEN ? IS NOT NULL THEN COALESCE(input_tokens, 0) + ? ELSE input_tokens END, output_tokens = CASE WHEN ? IS NOT NULL THEN COALESCE(output_tokens, 0) + ? ELSE output_tokens END, cached_tokens = CASE WHEN ? IS NOT NULL THEN COALESCE(cached_tokens, 0) + ? ELSE cached_tokens END, cost_usd = CASE WHEN ? IS NOT NULL THEN COALESCE(cost_usd, 0) + ? ELSE cost_usd END, actual_model = COALESCE(?, actual_model)' : ''}${withPgid ? ', runner_pgid = NULL' : ''} WHERE id = ?`)
        .run(
          status, tool ?? null, model ?? null, exitCode, summary, endedAt, duration, logDir ?? null,
          ...(this.version >= 21 ? [actions === undefined ? null : JSON.stringify(actions), nextCheckAt ?? null] : []),
          ...(withSession ? [sessionId ?? null] : []),
          ...(withUsage ? [
            inputTokens ?? null, inputTokens ?? null,
            outputTokens ?? null, outputTokens ?? null,
            cachedTokens ?? null, cachedTokens ?? null,
            costUsd ?? null, costUsd ?? null,
            actualModel ?? null,
          ] : []),
          id,
        );
      if (taskId) this.#updateTaskAfterRun(taskId, { status, digest, nextCheckAt, readMessageIds }, endedAt);
      if (teamId) this.#updateTeamAfterRun(teamId, { digest, nextCheckAt, readMessageIds, readUpdateIds, readLeadMessageIds }, endedAt);
      if (memberId) this.#updateMemberAfterRun(memberId, { readMessageIds }, endedAt);
    };
    if (taskId || teamId || memberId) inTransaction(this.db, finish);
    else finish();
    return true;
  }

  /** Shape a usage SQL aggregate row with null-safe cost_usd and known/unknown cost run counts. */
  #usageAggregate(row) {
    const runs = Number(row?.runs ?? 0);
    const knownCostRuns = Number(row?.known_cost_runs ?? 0);
    const unknownCostRuns = Number(row?.unknown_cost_runs ?? 0);
    const hasCost = knownCostRuns > 0 && row?.cost_usd !== null && row?.cost_usd !== undefined;
    return {
      runs,
      input_tokens: Number(row?.input_tokens ?? 0),
      output_tokens: Number(row?.output_tokens ?? 0),
      cached_tokens: Number(row?.cached_tokens ?? 0),
      cost_usd: hasCost ? roundUsd(Number(row.cost_usd)) : null,
      known_cost_runs: knownCostRuns,
      unknown_cost_runs: unknownCostRuns,
    };
  }

  /**
   * Usage and cost summary across non-dry-run runs, optionally bounded by `[since, until]`
   * and grouped by `tool`, `model`, `member`, `team`, or `persona`.
   */
  usageSummary({ since = null, until = null, groupBy = null } = {}) {
    if (this.version < 35) {
      return {
        since,
        until,
        group_by: groupBy,
        totals: this.#usageAggregate(null),
        groups: [],
      };
    }
    const where = ['r.dry_run = 0'];
    const params = [];
    if (since !== null) {
      where.push('julianday(r.started_at) >= julianday(?)');
      params.push(since);
    }
    if (until !== null) {
      where.push('julianday(r.started_at) <= julianday(?)');
      params.push(until);
    }
    const whereSql = where.join(' AND ');
    const aggCols = `COUNT(*) AS runs,
      COALESCE(SUM(r.input_tokens), 0) AS input_tokens,
      COALESCE(SUM(r.output_tokens), 0) AS output_tokens,
      COALESCE(SUM(r.cached_tokens), 0) AS cached_tokens,
      SUM(r.cost_usd) AS cost_usd,
      COALESCE(SUM(CASE WHEN r.cost_usd IS NOT NULL THEN 1 ELSE 0 END), 0) AS known_cost_runs,
      COALESCE(SUM(CASE WHEN r.cost_usd IS NULL THEN 1 ELSE 0 END), 0) AS unknown_cost_runs`;
    const aggRow = this.db.prepare(`SELECT ${aggCols} FROM runs r WHERE ${whereSql}`).get(...params);
    const totals = this.#usageAggregate(aggRow);

    let groups = [];
    if (groupBy === 'tool') {
      groups = this.db.prepare(`SELECT
        COALESCE(r.tool, 'unknown') AS key,
        COALESCE(r.tool, 'unknown') AS label,
        ${aggCols}
        FROM runs r WHERE ${whereSql}
        GROUP BY COALESCE(r.tool, 'unknown')
        ORDER BY (cost_usd IS NULL) ASC, cost_usd DESC, runs DESC, key ASC`).all(...params);
    } else if (groupBy === 'model') {
      groups = this.db.prepare(`SELECT
        COALESCE(r.actual_model, r.model, 'unknown') AS key,
        COALESCE(r.actual_model, r.model, 'unknown') AS label,
        ${aggCols}
        FROM runs r WHERE ${whereSql}
        GROUP BY COALESCE(r.actual_model, r.model, 'unknown')
        ORDER BY (cost_usd IS NULL) ASC, cost_usd DESC, runs DESC, key ASC`).all(...params);
    } else if (groupBy === 'member') {
      groups = this.db.prepare(`SELECT
        COALESCE(m.id, 'unassigned') AS key,
        COALESCE(m.name, 'Unassigned') AS label,
        ${aggCols}
        FROM runs r
        LEFT JOIN tasks tk ON r.kind = 'task' AND tk.id = r.task_id
        LEFT JOIN members m ON m.id = COALESCE(r.member_id, tk.member_id)
        WHERE ${whereSql}
        GROUP BY COALESCE(m.id, 'unassigned'), COALESCE(m.name, 'Unassigned')
        ORDER BY (cost_usd IS NULL) ASC, cost_usd DESC, runs DESC, label ASC`).all(...params);
    } else if (groupBy === 'team') {
      groups = this.db.prepare(`SELECT
        COALESCE(tm.id, 'none') AS key,
        COALESCE(tm.name, 'No team') AS label,
        ${aggCols}
        FROM runs r
        LEFT JOIN tasks tk ON r.kind = 'task' AND tk.id = r.task_id
        LEFT JOIN members m ON m.id = COALESCE(r.member_id, tk.member_id)
        LEFT JOIN teams tm ON tm.id = COALESCE(
          r.team_id,
          m.team_id,
          CASE WHEN r.notify LIKE 'team:%' THEN substr(r.notify, 6) ELSE NULL END
        )
        WHERE ${whereSql}
        GROUP BY COALESCE(tm.id, 'none'), COALESCE(tm.name, 'No team')
        ORDER BY (cost_usd IS NULL) ASC, cost_usd DESC, runs DESC, label ASC`).all(...params);
    } else if (groupBy === 'persona') {
      groups = this.db.prepare(`SELECT
        COALESCE(
          CASE
            WHEN r.kind = 'agent' THEN COALESCE(m.role, r.name)
            WHEN r.kind = 'task' THEN COALESCE(tk.persona, m.role, r.name)
            WHEN r.kind = 'member' THEN COALESCE(m.role, r.name)
            WHEN r.kind = 'team' THEN COALESCE(m.role, r.name)
            ELSE r.name
          END,
          'unknown'
        ) AS key,
        COALESCE(
          CASE
            WHEN r.kind = 'agent' THEN COALESCE(m.role, r.name)
            WHEN r.kind = 'task' THEN COALESCE(tk.persona, m.role, r.name)
            WHEN r.kind = 'member' THEN COALESCE(m.role, r.name)
            WHEN r.kind = 'team' THEN COALESCE(m.role, r.name)
            ELSE r.name
          END,
          'unknown'
        ) AS label,
        ${aggCols}
        FROM runs r
        LEFT JOIN tasks tk ON r.kind = 'task' AND tk.id = r.task_id
        LEFT JOIN members m ON m.id = COALESCE(r.member_id, tk.member_id)
        WHERE ${whereSql}
        GROUP BY key
        ORDER BY (cost_usd IS NULL) ASC, cost_usd DESC, runs DESC, key ASC`).all(...params);
    }

    return {
      since,
      until,
      group_by: groupBy,
      totals,
      groups: groups.map((g) => ({
        key: g.key,
        label: g.label,
        ...this.#usageAggregate(g),
      })),
    };
  }

  /** Sum usage across all non-dry-run runs belonging to a team (no duplicated storage). */
  teamUsage(teamId, { since = null, until = null } = {}) {
    if (this.version < 35) {
      return this.#usageAggregate(null);
    }
    const where = [
      'r.dry_run = 0',
      `(r.team_id = ? OR m.team_id = ? OR r.notify = ? OR (r.notify LIKE 'member:%' AND EXISTS (SELECT 1 FROM members nm WHERE nm.id = substr(r.notify, 8) AND nm.team_id = ?)) OR (r.notify LIKE 'task:%' AND EXISTS (SELECT 1 FROM tasks nt JOIN members ntm ON ntm.id = nt.member_id WHERE nt.id = substr(r.notify, 6) AND ntm.team_id = ?)))`,
    ];
    const params = [teamId, teamId, `team:${teamId}`, teamId, teamId];
    if (since !== null) {
      where.push('julianday(r.started_at) >= julianday(?)');
      params.push(since);
    }
    if (until !== null) {
      where.push('julianday(r.started_at) <= julianday(?)');
      params.push(until);
    }
    const row = this.db.prepare(`SELECT
      COUNT(*) AS runs,
      COALESCE(SUM(r.input_tokens), 0) AS input_tokens,
      COALESCE(SUM(r.output_tokens), 0) AS output_tokens,
      COALESCE(SUM(r.cached_tokens), 0) AS cached_tokens,
      SUM(r.cost_usd) AS cost_usd,
      COALESCE(SUM(CASE WHEN r.cost_usd IS NOT NULL THEN 1 ELSE 0 END), 0) AS known_cost_runs,
      COALESCE(SUM(CASE WHEN r.cost_usd IS NULL THEN 1 ELSE 0 END), 0) AS unknown_cost_runs
      FROM runs r
      LEFT JOIN tasks tk ON r.kind = 'task' AND tk.id = r.task_id
      LEFT JOIN members m ON m.id = COALESCE(r.member_id, tk.member_id)
      WHERE ${where.join(' AND ')}`).get(...params);
    return this.#usageAggregate(row);
  }

  /**
   * Accumulate usage for a single team round: its own usage plus any child runs
   * it delegated (`notify = 'run:<id>'` or agent runs for that team started during the round).
   * Computed on demand as a SQL sum (never duplicated in storage).
   */
  teamRoundUsage(teamRun) {
    if (!teamRun || teamRun.kind !== 'team' || this.version < 35) return null;
    const params = [teamRun.id, `run:${teamRun.id}`];
    let teamWindowClause = '';
    if (teamRun.team_id) {
      if (teamRun.ended_at) {
        teamWindowClause = ` OR (kind = 'agent' AND notify = ? AND julianday(started_at) >= julianday(?) AND julianday(started_at) <= julianday(?))`;
        params.push(`team:${teamRun.team_id}`, teamRun.started_at, teamRun.ended_at);
      } else {
        teamWindowClause = ` OR (kind = 'agent' AND notify = ? AND julianday(started_at) >= julianday(?))`;
        params.push(`team:${teamRun.team_id}`, teamRun.started_at);
      }
    }
    const row = this.db.prepare(`SELECT
      COUNT(*) AS runs,
      COALESCE(SUM(input_tokens), 0) AS input_tokens,
      COALESCE(SUM(output_tokens), 0) AS output_tokens,
      COALESCE(SUM(cached_tokens), 0) AS cached_tokens,
      SUM(cost_usd) AS cost_usd,
      COALESCE(SUM(CASE WHEN cost_usd IS NOT NULL THEN 1 ELSE 0 END), 0) AS known_cost_runs,
      COALESCE(SUM(CASE WHEN cost_usd IS NULL THEN 1 ELSE 0 END), 0) AS unknown_cost_runs
      FROM runs
      WHERE dry_run = 0 AND (id = ? OR notify = ?${teamWindowClause})`).get(...params);
    return this.#usageAggregate(row);
  }

  listRuns({ kind = null, name = null, taskId = null, teamId = null, memberId = null, limit = 50 } = {}) {
    const withTaskCol = this.version >= 24;
    const withDutyCol = !withTaskCol && this.version >= 21;
    return this.db.prepare(`SELECT * FROM runs WHERE (? IS NULL OR kind = ?) AND (? IS NULL OR name = ?)
      ${withTaskCol ? 'AND (? IS NULL OR task_id = ?)' : withDutyCol ? 'AND (? IS NULL OR duty_id = ?)' : ''}
      ${this.version >= 22 ? 'AND (? IS NULL OR team_id = ?)' : ''}
      ${this.version >= 23 ? 'AND (? IS NULL OR member_id = ?)' : ''}
      ORDER BY id DESC LIMIT ?`)
      .all(kind, kind, name, name,
        ...(withTaskCol || withDutyCol ? [taskId, taskId] : []),
        ...(this.version >= 22 ? [teamId, teamId] : []),
        ...(this.version >= 23 ? [memberId, memberId] : []),
        limit).map((row) => this.runView(row));
  }

  getRun(id) {
    const row = this.db.prepare('SELECT * FROM runs WHERE id = ?').get(id);
    return row ? this.runView(row) : null;
  }

  runView(row) {
    const required = Boolean(row.preflight_required);
    const planned = this.version >= 22
      ? Boolean(this.db.prepare(`SELECT EXISTS(
          SELECT 1 FROM messages WHERE owner_kind = 'run' AND owner_id = ? AND direction = 'out' AND kind = 'note' AND lower(text) LIKE 'plan:%'
        ) AS planned`).get(String(row.id)).planned)
      : this.version >= 5 && Boolean(this.db.prepare(`SELECT EXISTS(
          SELECT 1 FROM run_events WHERE run_id = ? AND direction = 'out' AND kind = 'note' AND lower(message) LIKE 'plan:%'
        ) AS planned`).get(row.id).planned);
    const { preflight_required: _stored, ended_seq: _endedSeq, ...run } = row;
    return { ...run, ...(('task_id' in row || 'duty_id' in row) && (row.kind === 'task' || row.kind === 'duty' || row.kind === 'team' || row.kind === 'member') ? {
      actions: JSON.parse(row.actions), deep: Boolean(row.deep),
    } : {}), preflight: { required, planned } };
  }

  // Presence of the main sessions. Needs migrations 6 and 7 (label).

  /**
   * Record that `session` is `state` now. `startedAt` is kept while the session stays present;
   * if the previous row had `expired` (a function of the row), it starts over.
   */
  setPresence(session, { state, cwd = '', label = '', expired = () => false }) {
    if (!PRESENCE_STATES.includes(state)) throw new StoreError(`invalid presence state: ${state}`);
    const now = isoNow();
    inTransaction(this.db, () => {
      const old = this.db.prepare('SELECT * FROM presence WHERE session = ?').get(session);
      const keep = old && !expired({ ...old });
      this.db.prepare(`INSERT INTO presence (session, state, cwd, label, updated_at, started_at) VALUES (?, ?, ?, ?, ?, ?)
        ON CONFLICT (session) DO UPDATE SET state = excluded.state, cwd = excluded.cwd, label = excluded.label,
        updated_at = excluded.updated_at, started_at = excluded.started_at`)
        .run(session, state, cwd || (keep ? old.cwd : ''), label || (keep ? old.label : ''), now, keep ? old.started_at : now);
    });
  }

  /** Forget a session. Returns whether it was there. */
  removePresence(session) {
    return this.db.prepare('DELETE FROM presence WHERE session = ?').run(session).changes > 0;
  }

  /** Every presence row, oldest start first (expired ones included: see livePresence). */
  listPresence() {
    return this.db.prepare('SELECT * FROM presence ORDER BY started_at, session').all().map((row) => ({ ...row }));
  }

  /** Store a report and its findings (with their task ids), enqueuing `publish_report` in the same transaction. */
  recordReport({ runId = null, project, source, title, status, summary, body, findings = [] }, { syncExtensions = [], now = isoNow() } = {}) {
    return inTransaction(this.db, () => {
      const { lastInsertRowid } = this.db.prepare(`INSERT INTO reports (run_id, project, source, title, status, summary, body, created_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?)`).run(runId, project, source, title, status, summary, body, now);
      const reportId = Number(lastInsertRowid);
      const insert = this.db.prepare(`INSERT INTO findings (report_id, position, severity, title, evidence, proposal, task_id)
        VALUES (?, ?, ?, ?, ?, ?, ?)`);
      findings.forEach((f, i) => insert.run(reportId, i, f.severity, f.title, f.evidence, f.proposal, f.task ?? null));
      this.#enqueueSyncTx(syncExtensions, 'publish_report', {
        payload: { report_id: reportId, project, source, title, status, summary, body, findings },
      }, now);
      return reportId;
    });
  }

  listReports({ source = null, limit = 50 } = {}) {
    return this.db.prepare('SELECT * FROM reports WHERE (? IS NULL OR source = ?) ORDER BY id DESC LIMIT ?')
      .all(source, source, limit).map((row) => ({ ...row }));
  }

  getReport(id) {
    const report = this.db.prepare('SELECT * FROM reports WHERE id = ?').get(id);
    if (!report) return null;
    const findings = this.db.prepare('SELECT * FROM findings WHERE report_id = ? ORDER BY position').all(id).map((row) => ({ ...row }));
    return { ...report, findings };
  }

  // ---- Users and identities (migration 37) ----------------------------------------------

  #userIdentities(userName) {
    if (this.version < 37) return [];
    return this.db.prepare('SELECT identity FROM user_identities WHERE user_name = ? ORDER BY identity')
      .all(userName).map((row) => row.identity);
  }

  #userView(row) {
    if (!row) return null;
    return {
      name: row.name,
      role: row.role,
      created_at: row.created_at,
      identities: this.#userIdentities(row.name),
    };
  }

  countUsers() {
    if (this.version < 37) return 0;
    return Number(this.db.prepare('SELECT COUNT(*) AS n FROM users').get().n);
  }

  createUser({ name, role, token = null }, now = isoNow()) {
    const validName = validateUserName(name);
    const validRole = validateRole(role);
    const plaintext = token ?? generateApiToken();
    const tokenHash = hashToken(plaintext);
    try {
      this.db.prepare('INSERT INTO users (name, role, token_hash, created_at) VALUES (?, ?, ?, ?)')
        .run(validName, validRole, tokenHash, now);
    } catch (err) {
      if (/UNIQUE constraint failed: users\.name/.test(err.message)) {
        throw new StoreError(`user already exists: ${validName}`);
      }
      throw err;
    }
    return { ...this.getUser(validName), token: plaintext };
  }

  getUser(name) {
    if (this.version < 37) return null;
    const row = this.db.prepare('SELECT name, role, created_at FROM users WHERE name = ?').get(name);
    return this.#userView(row);
  }

  listUsers() {
    if (this.version < 37) return [];
    const rows = this.db.prepare('SELECT name, role, created_at FROM users ORDER BY created_at, name').all();
    return rows.map((row) => this.#userView(row));
  }

  updateUser(name, { role }) {
    const validRole = validateRole(role);
    const existing = this.getUser(name);
    if (!existing) return null;
    this.db.prepare('UPDATE users SET role = ? WHERE name = ?').run(validRole, name);
    return this.getUser(name);
  }

  removeUser(name) {
    if (this.version < 37) return false;
    return this.db.prepare('DELETE FROM users WHERE name = ?').run(name).changes > 0;
  }

  resetUserToken(name, { token = null } = {}) {
    const existing = this.getUser(name);
    if (!existing) return null;
    const plaintext = token ?? generateApiToken();
    const tokenHash = hashToken(plaintext);
    this.db.prepare('UPDATE users SET token_hash = ? WHERE name = ?').run(tokenHash, name);
    return { ...this.getUser(name), token: plaintext };
  }

  /** Constant-time token lookup across all stored user token hashes. */
  findUserByToken(token) {
    if (this.version < 37 || typeof token !== 'string' || !token) return null;
    const rows = this.db.prepare('SELECT name, role, token_hash, created_at FROM users ORDER BY name').all();
    let matched = null;
    for (const row of rows) {
      if (verifyTokenHash(token, row.token_hash)) matched = row;
    }
    return matched ? this.#userView(matched) : null;
  }

  addUserIdentity(name, identity, now = isoNow()) {
    const validIdentity = validateIdentity(identity);
    const existing = this.getUser(name);
    if (!existing) throw new StoreError(`user not found: ${name}`);
    try {
      this.db.prepare('INSERT INTO user_identities (identity, user_name, created_at) VALUES (?, ?, ?)')
        .run(validIdentity, name, now);
    } catch (err) {
      if (/UNIQUE constraint failed: user_identities\.identity/.test(err.message)) {
        const owner = this.db.prepare('SELECT user_name FROM user_identities WHERE identity = ?').get(validIdentity);
        throw new StoreError(`identity '${validIdentity}' is already mapped to user '${owner?.user_name ?? 'unknown'}'`);
      }
      throw err;
    }
    return this.getUser(name);
  }

  removeUserIdentity(name, identity) {
    const existing = this.getUser(name);
    if (!existing) throw new StoreError(`user not found: ${name}`);
    const res = this.db.prepare('DELETE FROM user_identities WHERE user_name = ? AND identity = ?').run(name, identity);
    if (!res.changes) throw new StoreError(`identity not found for user '${name}': ${identity}`);
    return this.getUser(name);
  }

  getUserByIdentity(identity) {
    if (this.version < 37 || typeof identity !== 'string' || !identity) return null;
    const row = this.db.prepare(`SELECT u.name, u.role, u.created_at
      FROM user_identities i JOIN users u ON u.name = i.user_name
      WHERE i.identity = ?`).get(identity);
    return this.#userView(row);
  }

  // ---- Approvals (migration 38) ---------------------------------------------------------

  #approvalView(row) {
    if (!row) return null;
    const { updated_seq: _seq, run_name, team_id, team_name, member_name, ...rest } = row;
    return {
      ...rest,
      run_name: run_name ?? null,
      member_name: member_name ?? null,
      team: team_id ? { id: team_id, name: team_name } : null,
    };
  }

  #approvalSelect() {
    return `SELECT a.*,
      r.name AS run_name,
      m.name AS member_name,
      COALESCE(t.id, mt.id) AS team_id,
      COALESCE(t.name, mt.name) AS team_name
      FROM approvals a
      LEFT JOIN runs r ON r.id = a.run_id
      LEFT JOIN tasks tk ON r.kind = 'task' AND tk.id = r.task_id
      LEFT JOIN members m ON m.id = COALESCE(r.member_id, tk.member_id)
      LEFT JOIN teams t ON r.kind = 'team' AND t.id = r.team_id
      LEFT JOIN teams mt ON mt.id = m.team_id`;
  }

  /** Expire all pending approvals whose expires_at <= now, transitioning them to denied. */
  expireApprovals(now = isoNow()) {
    if (this.version < 38) return 0;
    const res = this.db.prepare(`UPDATE approvals
      SET status = 'denied', decided_by = 'system', note = 'expired', decided_at = ?
      WHERE status = 'pending' AND julianday(expires_at) <= julianday(?)`).run(now, now);
    return res.changes;
  }

  createApproval({ runId = null, action, detail = '', expiresAt }, now = isoNow()) {
    if (typeof action !== 'string' || !action.trim()) throw new StoreError('approval action must not be empty');
    if (runId !== null && runId !== undefined) {
      const run = this.db.prepare('SELECT id FROM runs WHERE id = ?').get(runId);
      if (!run) throw new StoreError(`run not found: ${runId}`);
    }
    const { lastInsertRowid } = this.db.prepare(`INSERT INTO approvals
      (run_id, action, detail, status, note, decided_by, created_at, expires_at, decided_at)
      VALUES (?, ?, ?, 'pending', '', NULL, ?, ?, NULL)`)
      .run(runId ?? null, action.trim(), String(detail ?? ''), now, expiresAt);
    return this.getApproval(Number(lastInsertRowid), now);
  }

  getApproval(id, now = isoNow()) {
    if (this.version < 38) return null;
    this.expireApprovals(now);
    const row = this.db.prepare(`${this.#approvalSelect()} WHERE a.id = ?`).get(id);
    return this.#approvalView(row);
  }

  listApprovals({ status = null, runId = null, sinceId = 0, limit = 100, order = null } = {}, now = isoNow()) {
    if (this.version < 38) return [];
    this.expireApprovals(now);
    const where = ['a.id > ?'];
    const params = [sinceId];
    if (status && status !== 'all') {
      if (!APPROVAL_STATUSES.includes(status)) throw new StoreError(`invalid approval status: ${status}`);
      where.push('a.status = ?');
      params.push(status);
    }
    if (runId !== null && runId !== undefined) {
      where.push('a.run_id = ?');
      params.push(runId);
    }
    const dir = order === 'ASC' || order === 'DESC' ? order : (sinceId > 0 ? 'ASC' : 'DESC');
    const rows = this.db.prepare(`${this.#approvalSelect()} WHERE ${where.join(' AND ')} ORDER BY a.id ${dir} LIMIT ?`)
      .all(...params, limit);
    return rows.map((row) => this.#approvalView(row));
  }

  answerApproval(id, { approve, note = '', decidedBy = 'user' }, now = isoNow()) {
    if (typeof approve !== 'boolean') throw new StoreError('approve must be a boolean');
    return inTransaction(this.db, () => {
      this.expireApprovals(now);
      const existing = this.db.prepare('SELECT * FROM approvals WHERE id = ?').get(id);
      if (!existing) throw new StoreError(`approval not found: ${id}`);
      if (existing.status !== 'pending') {
        throw new StoreError(`approval ${id} is already ${existing.status}`);
      }
      const nextStatus = approve ? 'approved' : 'denied';
      this.db.prepare(`UPDATE approvals
        SET status = ?, note = ?, decided_by = ?, decided_at = ?
        WHERE id = ?`).run(nextStatus, String(note ?? ''), decidedBy, now, id);
      const updated = this.db.prepare(`${this.#approvalSelect()} WHERE a.id = ?`).get(id);
      return this.#approvalView(updated);
    });
  }

  lastApprovalId() {
    if (this.version < 38) return 0;
    return Number(this.db.prepare('SELECT COALESCE(MAX(id), 0) AS id FROM approvals').get().id);
  }

  listStreamApprovals(sinceSeq, limit = 200) {
    if (this.version < 38) return [];
    const rows = this.db.prepare(`${this.#approvalSelect()} WHERE a.updated_seq > ? ORDER BY a.updated_seq ASC LIMIT ?`)
      .all(sinceSeq, limit);
    return rows.map((row) => ({ ...this.#approvalView(row), updated_seq: row.updated_seq }));
  }
}

/** Open the store of a workspace root: <root>/.crewboss/crewboss.db. */
export function openStore(root, options = {}) {
  return new Store(storePath(root), options);
}
