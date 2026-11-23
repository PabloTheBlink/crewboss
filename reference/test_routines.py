"""Offline checks for scheduled routine configuration and orchestration."""

from __future__ import annotations

import contextlib
import io
import json
from pathlib import Path
import tempfile
import unittest
from unittest.mock import patch
import sys

sys.path.insert(0, str(Path(__file__).resolve().parent))

import agent
import routines
import seo_check
import usage


class FakeTack:
    def __init__(self) -> None:
        self.rows: list[dict] = []
        self.calls: list[tuple] = []

    def tasks(self, **filters):
        self.calls.append(("tasks", filters))
        return [row for row in self.rows if all(row.get(key) == value for key, value in filters.items())]

    def add_task(self, title, project=None, **fields):
        self.calls.append(("add_task", title, project, fields))
        row = {"id": f"task-{len(self.rows) + 1}", "title": title, "project": project, **fields}
        self.rows.append(row)
        return row

    def add_report(self, source, title, status, summary, body="", findings=None, project=None):
        self.calls.append(("add_report", source, title, status, summary, body, findings, project))
        return {"report": {"id": "report-1"}, "findings": findings or []}


class RoutinesTests(unittest.TestCase):
    def setUp(self) -> None:
        self.tmp = tempfile.TemporaryDirectory()
        self.addCleanup(self.tmp.cleanup)
        self.logs = tempfile.TemporaryDirectory()
        self.addCleanup(self.logs.cleanup)
        patch.object(routines, "LOGS", Path(self.logs.name)).start()
        self.addCleanup(patch.stopall)
        self.root = Path(self.tmp.name)
        self.tack = FakeTack()
        patch.object(routines.Tack, "from_env", return_value=self.tack).start()
        (self.root / "agents/routines").mkdir(parents=True)
        (self.root / "agents/routines/a.md").write_text("Audit", encoding="utf-8")
        self.config = self.root / "routines.json"
        self.routine = {"name": "audit", "enabled": True, "schedule": "hourly", "tool": "codex",
                        "model": "gpt-6-sol", "prompt": "agents/routines/a.md", "timeout_minutes": 15, "project": "project-20", "assignee": "12"}

    def load(self, entries: list[dict]) -> list[dict]:
        self.config.write_text(json.dumps(entries), encoding="utf-8")
        return routines.load_config(self.config, self.root)

    def test_loads_valid_configuration(self) -> None:
        self.assertEqual(self.load([self.routine])[0]["name"], "audit")

    def test_loads_valid_configuration_with_size(self) -> None:
        routine = {
            "name": "audit",
            "enabled": True,
            "schedule": "hourly",
            "size": "medium",
            "prompt": "agents/routines/a.md",
            "timeout_minutes": 15,
            "project": "project-20",
            "assignee": "12",
        }
        loaded = self.load([routine])[0]
        self.assertEqual(loaded["name"], "audit")
        self.assertEqual(loaded["size"], "medium")

    def test_rejects_invalid_size(self) -> None:
        routine = {
            "name": "audit",
            "enabled": True,
            "schedule": "hourly",
            "size": "huge",
            "prompt": "agents/routines/a.md",
            "timeout_minutes": 15,
            "project": "project-20",
        }
        with self.assertRaises(ValueError):
            self.load([routine])

    def test_routine_with_size_executes_read_only_agent(self) -> None:
        routine = {
            "name": "audit-size",
            "enabled": True,
            "schedule": "hourly",
            "size": "medium",
            "prompt": "agents/routines/a.md",
            "timeout_minutes": 15,
            "project": "project-20",
        }
        proc = type("Result", (), {"returncode": 0})()
        calls = []

        def fake_launch(candidate, prompt, run_dir, dir=routines.ROOT, mode="read", attachment=None, timeout_seconds=None):
            calls.append((candidate, mode))
            (run_dir / "answer.md").write_text('Report\n```json\n{"status":"ok","summary":"All good","findings":[]}\n```', encoding="utf-8")
            return proc

        with patch.object(routines, "ROOT", self.root), \
             patch.object(routines, "collect_data", return_value=""), \
             patch.object(routines, "quota_status", return_value=None), \
             patch.object(routines, "launch", side_effect=fake_launch), \
             patch.object(routines, "publish_report"):
            exit_code = routines.run(routine, dry_run=False)

        self.assertEqual(exit_code, 0)
        self.assertTrue(calls)
        self.assertEqual(calls[0][1], "read")

    def test_routine_with_size_skips_when_all_candidates_exceed_quota(self) -> None:
        routine = {
            "name": "audit-size",
            "enabled": True,
            "schedule": "hourly",
            "size": "medium",
            "prompt": "agents/routines/a.md",
            "timeout_minutes": 15,
            "project": "project-20",
        }
        with patch.object(routines, "ROOT", self.root), \
             patch.object(agent, "quota_status", return_value="Weekly 95%"), \
             patch.object(routines, "quota_status", return_value="Weekly 95%"), \
             patch.object(routines, "collect_data", return_value=""), \
             patch.object(routines, "publish_report") as publish:
            exit_code = routines.run(routine, dry_run=False)

        self.assertEqual(exit_code, 0)
        report = publish.call_args.args[1]
        self.assertEqual(report["status"], "skipped")
        self.assertIn("quota", report["summary"].lower())

    def test_seo_routine_timeouts_cover_search_console_reports(self) -> None:
        config = json.loads((Path(__file__).resolve().parent.parent / "config/routines.json").read_text(encoding="utf-8"))
        timeouts = {item["name"]: item["timeout_minutes"] for item in config}
        self.assertGreaterEqual(timeouts["seo"], 20)
        self.assertEqual(timeouts["seo"], 20)
        self.assertEqual(timeouts["seo-full"], 150)

    def test_rejects_duplicate_and_unsafe_names(self) -> None:
        with self.assertRaises(ValueError):
            self.load([self.routine, self.routine])
        with self.assertRaises(ValueError):
            self.load([{**self.routine, "name": "../escape"}])

    def test_rejects_invalid_assignee(self) -> None:
        for assignee in (None, "", "12a", 12):
            with self.subTest(assignee=assignee), self.assertRaises(ValueError):
                self.load([{**self.routine, "assignee": assignee}])

    def test_rejects_prompt_outside_routines_and_invalid_fields(self) -> None:
        with self.assertRaises(ValueError):
            self.load([{**self.routine, "prompt": "../a.md"}])
        with self.assertRaises(ValueError):
            self.load([{**self.routine, "timeout_minutes": 0}])
        with self.assertRaises(ValueError):
            self.load([{**self.routine, "tool": "unknown"}])

    def test_collect_timeout_minutes_is_validated(self) -> None:
        self.assertEqual(self.load([{**self.routine, "collect_timeout_minutes": 12}])[0]["collect_timeout_minutes"], 12)
        for value in (0, 1441, "10", 15, 16):
            with self.subTest(value=value), self.assertRaises(ValueError):
                self.load([{**self.routine, "collect_timeout_minutes": value}])

    def execute(self, routine: dict):
        proc = type("Result", (), {"returncode": 0})()
        with patch.object(routines, "collect_data", return_value="") as collect, \
             patch.object(routines.shutil, "which", return_value="/bin/opencode"), \
             patch.object(routines, "quota_status", return_value=None), \
             patch.object(routines.subprocess, "run", return_value=proc), \
             patch.object(routines, "publish_report"):
            self.assertEqual(routines.run(routine, dry_run=False), 1)
        return collect

    def test_collect_timeout_defaults_to_ten_and_uses_configured_value(self) -> None:
        routine = {**self.routine, "tool": "opencode", "collect": "true"}
        collect = self.execute(routine)
        collect.assert_called_once_with("true", 600)
        collect = self.execute({**routine, "collect_timeout_minutes": 12})
        collect.assert_called_once_with("true", 720)

    def test_run_writes_under_patched_logs_not_real_directory(self) -> None:
        name = "isolatedtest"
        self.execute({**self.routine, "name": name, "tool": "opencode"})
        self.assertTrue(list((Path(routines.LOGS) / name).glob("*/status.json")))
        self.assertFalse((routines.ROOT / "logs/routines" / name).exists())

    def test_parses_valid_json_report(self) -> None:
        answer = 'Short report\n```json\n{"status":"issues","summary":"Two errors","findings":[{"title":"Bad URL","severity":"high","evidence":"HTTP 500","proposal":"Fix response"}],"notify":{"send":true,"message":"Today"}}\n```'
        self.assertEqual(routines.parse_report(answer)["findings"][0]["title"], "Bad URL")
        self.assertTrue(routines.parse_report(answer)["notify"]["send"])

    def test_rejects_missing_json_report(self) -> None:
        with self.assertRaisesRegex(ValueError, "missing"):
            routines.parse_report("Short report only")

    def test_rejects_malformed_json_report(self) -> None:
        with self.assertRaisesRegex(ValueError, "malformed"):
            routines.parse_report("```json\n{oops}\n```")

    def test_deduplicates_open_tasks_by_title_and_assignee(self) -> None:
        tasks = [{"title": "Broken URL", "assignee": "12", "status": "To do", "project": "project-20"},
                 {"title": "Another project issue", "assignee": "12", "status": "In progress", "project": "project-31"},
                 {"title": "Old issue", "assignee": "12", "status": "Done"}]
        findings = [{"title": "Broken URL", "severity": "high", "evidence": "500", "proposal": "Fix"},
                    {"title": "Another project issue", "severity": "high", "evidence": "500", "proposal": "Fix"},
                    {"title": "Old issue", "severity": "medium", "evidence": "404", "proposal": "Fix"},
                    {"title": "Old issue", "severity": "medium", "evidence": "404", "proposal": "Fix"},
                    {"title": "Minor", "severity": "low", "evidence": "x", "proposal": "Review"}]
        self.assertEqual(routines.new_tasks(findings, routines.open_task_titles(tasks), "12"),
                         [("Old issue", "Evidencia: 404\n\nPropuesta: Fix")])
        other_owner = [{"title": "Broken URL", "assignee": "99", "status": "To do"}]
        self.assertIn(("Broken URL", "Evidencia: 500\n\nPropuesta: Fix"),
                      routines.new_tasks(findings[:1], routines.open_task_titles(other_owner), "12"))

    def test_prompt_contains_open_tasks(self) -> None:
        prompt = "Audit" + routines.format_open_tasks([
            {"id": 12, "title": "Known issue", "status": "To do", "project": "project-20"},
            {"id": 14, "title": "Other project issue", "status": "In progress", "project": "project-31"},
            {"id": 13, "title": "Closed issue", "status": "Done"},
        ])
        self.assertIn("Already known open tasks (do not report again unless something got worse; reference the task id instead)", prompt)
        self.assertIn("12: Known issue", prompt)
        self.assertIn("14: Other project issue", prompt)
        self.assertNotIn("13: Closed issue", prompt)

    def test_dry_run_prints_report_and_does_not_post(self) -> None:
        report = {"status": "issues", "summary": "One issue", "findings": [
            {"title": "Broken URL", "severity": "high", "evidence": "500", "proposal": "Fix"}]}
        self.tack.rows = [{"id": "existing", "title": "Broken URL", "assignee": "12",
                           "status": "To do", "project": "project-99"}]
        lines = routines.report_to_tack(self.routine, report, True, "audit 2026-11-13 10:00", "Body")
        self.assertIn("report audit: audit 2026-11-13 10:00", lines[0])
        self.assertEqual(len(lines), 2)  # Another project's task does not deduplicate this one.
        self.assertEqual(self.tack.calls, [("tasks", {"project": "project-20"})])

    def test_report_creates_task_before_publishing_and_links_task_id(self) -> None:
        report = {"status": "issues", "summary": "One issue", "findings": [
            {"title": "Broken URL", "severity": "high", "evidence": "500", "proposal": "Fix"},
            {"title": "Broken URL", "severity": "high", "evidence": "500", "proposal": "Fix"}]}
        routines.publish_report(self.routine, report, False, "audit 2026-11-13 10:00", "Body")
        self.assertEqual([call[0] for call in self.tack.calls], ["tasks", "add_task", "add_report"])
        task_call = self.tack.calls[1]
        self.assertEqual(task_call[2], "project-20")
        self.assertEqual(task_call[3]["status"], "To do")
        self.assertEqual(task_call[1], "Broken URL")
        self.assertEqual(task_call[3]["assignee"], "12")
        findings = self.tack.calls[2][6]
        self.assertEqual([finding["task"] for finding in findings], ["task-1", "task-1"])
        self.assertEqual(self.tack.calls[2][7], "project-20")

    def test_report_links_existing_open_task_in_same_project(self) -> None:
        self.tack.rows = [{"id": "existing", "title": "Broken URL", "assignee": "12",
                           "status": "In progress", "project": "project-20"}]
        report = {"status": "issues", "summary": "One issue", "findings": [
            {"title": "Broken URL", "severity": "medium", "evidence": "500", "proposal": "Fix"}]}
        routines.publish_report(self.routine, report, False, "audit 2026-11-13 10:00", "Body")
        self.assertEqual([call[0] for call in self.tack.calls], ["tasks", "add_report"])
        self.assertEqual(self.tack.calls[1][6][0]["task"], "existing")

    def test_report_body_collapses_collection_and_records_notify(self) -> None:
        body = routines.report_body("Summary", "collected", {"send": True, "message": "Today"})
        self.assertIn("Notify: send=true", body)
        self.assertIn("<details><summary>Collected data</summary>", body)

    def test_publishes_each_supported_report_status(self) -> None:
        for status in ("ok", "issues", "error", "skipped"):
            with self.subTest(status=status):
                self.tack.calls.clear()
                routines.publish_report(self.routine, {"status": status, "summary": "Result", "findings": []},
                                        False, "audit 2026-11-13 10:00", "Body", status)
                self.assertEqual(self.tack.calls[0][0], "add_report")
                self.assertEqual(self.tack.calls[0][3], status)

    def test_builds_read_only_commands_for_each_tool(self) -> None:
        run_dir = self.root / "run"
        cmd = agent.build_command({**self.routine, "effort": "high"}, "Audit", run_dir, mode="read")
        self.assertEqual(cmd[:2], ["codex", "exec"])
        self.assertIn("read-only", cmd)
        self.assertIn("model_reasoning_effort=high", cmd)
        self.assertEqual(cmd[-2:], [str(run_dir / "answer.md"), "Audit"])
        agy = agent.build_command({**self.routine, "tool": "agy"}, "Audit", run_dir, mode="read")
        self.assertEqual(agy[:3], ["agy", "-p", "Audit"])
        self.assertIn("plan", agy)
        self.assertIn("--sandbox", agy)
        opencode = agent.build_command({**self.routine, "tool": "opencode"}, "Audit", run_dir, mode="read")
        self.assertEqual(opencode, ["opencode", "run", "-m", "gpt-6-sol", "--agent", "plan", "Audit"])
        attached = agent.build_command({**self.routine, "tool": "opencode"}, "Audit", run_dir, mode="read", attachment=run_dir / "collect.txt")
        self.assertEqual(attached[-3:], ["-f", str(run_dir / "collect.txt"), "Audit"])

    def test_routine_reports_error_when_all_candidates_fail_at_startup_and_does_not_parse_report(self) -> None:
        routine = {
            "name": "audit-size",
            "enabled": True,
            "schedule": "hourly",
            "size": "medium",
            "prompt": "agents/routines/a.md",
            "timeout_minutes": 15,
            "project": "project-20",
        }
        proc = type("Result", (), {"returncode": 1, "duration": 3.0})()

        def fake_launch(candidate, prompt, run_dir, dir=routines.ROOT, mode="read", attachment=None, timeout_seconds=None):
            (run_dir / "agent.log").write_text("Failed early\n", encoding="utf-8")
            (run_dir / "answer.md").write_text('```json\n{"status":"ok","summary":"Should not be parsed","findings":[]}\n```', encoding="utf-8")
            return proc

        with patch.object(routines, "ROOT", self.root), \
             patch.object(routines, "collect_data", return_value=""), \
             patch.object(routines, "quota_status", return_value=None), \
             patch.object(routines, "launch", side_effect=fake_launch), \
             patch.object(routines, "publish_report") as publish:
            exit_code = routines.run(routine, dry_run=False)

        self.assertEqual(exit_code, 1)
        report = publish.call_args.args[1]
        self.assertEqual(report["status"], "error")
        self.assertIn("failed at startup", report["summary"].lower())
        self.assertNotIn("Should not be parsed", report["summary"])

    def test_routine_explicit_tool_fails_at_startup_reports_error(self) -> None:
        proc = type("Result", (), {"returncode": 1, "duration": 4.0})()

        def fake_launch(candidate, prompt, run_dir, dir=routines.ROOT, mode="read", attachment=None, timeout_seconds=None):
            (run_dir / "agent.log").write_text("Startup error\n", encoding="utf-8")
            (run_dir / "answer.md").write_text('```json\n{"status":"ok","summary":"Ignore me","findings":[]}\n```', encoding="utf-8")
            return proc

        with patch.object(routines, "ROOT", self.root), \
             patch.object(routines.shutil, "which", return_value="/bin/codex"), \
             patch.object(routines, "collect_data", return_value=""), \
             patch.object(routines, "quota_status", return_value=None), \
             patch.object(routines, "launch", side_effect=fake_launch), \
             patch.object(routines, "publish_report") as publish:
            exit_code = routines.run(self.routine, dry_run=False)

        self.assertEqual(exit_code, 1)
        report = publish.call_args.args[1]
        self.assertEqual(report["status"], "error")
        self.assertIn("failed at startup", report["summary"].lower())
        self.assertNotIn("Ignore me", report["summary"])

    def test_renders_systemd_units(self) -> None:
        with patch.dict(routines.os.environ, {"PATH": "/tools/bin:/usr/bin", "HOME": "/home/test"}):
            service, timer = routines.render_units(self.routine, self.root)
        self.assertIn(f"WorkingDirectory={self.root}", service)
        self.assertIn("Environment=PATH=/tools/bin:/usr/bin", service)
        self.assertIn("Environment=HOME=/home/test", service)
        self.assertIn("run audit", service)
        self.assertIn("StandardOutput=append:", service)
        self.assertIn("OnCalendar=hourly", timer)
        self.assertIn("Persistent=true", timer)
        self.assertIn("WantedBy=timers.target", timer)

    def test_missing_binary_reports_clear_error(self) -> None:
        routine = {**self.routine, "tool": "opencode"}
        with patch.dict(routines.os.environ, {"PATH": "/custom/bin"}), \
             patch.object(routines.shutil, "which", return_value=None), \
             patch.object(routines, "publish_report") as publish:
            self.assertEqual(routines.run(routine, dry_run=False), 1)
        report = publish.call_args.args[1]
        self.assertEqual(report["status"], "error")
        self.assertIn("opencode", report["summary"])
        self.assertIn("/custom/bin", report["summary"])

    def test_skips_codex_when_any_window_exceeds_90_percent(self) -> None:
        data = {"limits": [{"label": "5h", "percent": 0.55}, {"label": "Weekly", "percent": 0.91}]}
        with patch.object(usage, "fetch_cli_usage", return_value=data):
            self.assertIn("Weekly", routines.quota_status(self.routine) or "")

    def test_skips_agy_when_relevant_weekly_window_exceeds_90_percent(self) -> None:
        tiers = [{"name": "Gemini Flash/Pro", "percent": 0.5, "weekly_percent": 92},
                 {"name": "Claude/GPT", "percent": 0.99}]
        with patch.object(usage, "inspect_agy_quota", return_value=tiers):
            status = routines.quota_status({**self.routine, "tool": "agy", "model": "gemini-pro"})
        self.assertIn("weekly_percent 92", status or "")
        self.assertNotIn("Claude/GPT", status or "")

    def test_seo_page_fetch_reuses_a_connection_without_following_redirects(self) -> None:
        created = []

        class FakeResponse:
            status = 301
            will_close = False

            def getheaders(self):
                return [("Location", "https://example.com/next")]

            def read(self, amount):
                return b"redirect"

        class FakeConnection:
            def __init__(self, host, port, timeout):
                created.append(self)

            def request(self, method, path, headers):
                self.path = path

            def getresponse(self):
                return FakeResponse()

            def close(self):
                pass

        seo_check.LOCAL.connections = {}
        with patch.object(seo_check.http.client, "HTTPSConnection", FakeConnection):
            first = seo_check.fetch_page("https://example.com/a")
            second = seo_check.fetch_page("https://example.com/b")
        self.assertEqual(first[0], 301)
        self.assertEqual(second[1]["location"], "https://example.com/next")
        self.assertEqual(len(created), 1)
        self.assertEqual(created[0].path, "/b")


class SEOCheckTests(unittest.TestCase):
    def test_concurrency_defaults_and_caps_at_four(self) -> None:
        self.assertEqual(seo_check.configured_concurrency({}), 2)
        self.assertEqual(seo_check.configured_concurrency({"concurrency": 3}), 3)
        self.assertEqual(seo_check.configured_concurrency({"concurrency": 12}), 4)

    def test_partial_summary_reports_checked_count(self) -> None:
        self.assertEqual(seo_check.checked_summary(17, 2000, 2400, False),
                         "partial: checked 17 of 2000 (sample); sitemap contains 2400 URLs")

    def test_domain_discovery_keeps_only_production_apps_and_uses_public_url_host(self) -> None:
        apps = [
            {"slug": "prod-one", "status": "draft", "in_production": True, "public_url": "https://www.example.com/path"},
            {"slug": "draft", "status": "live", "in_production": False, "public_url": "https://draft.example.com"},
            {"slug": "excluded", "status": "live", "in_production": True, "public_url": "https://skip.example.com"},
        ]
        completed = type("Result", (), {"returncode": 0, "stdout": json.dumps(apps), "stderr": ""})()
        with patch.object(seo_check.subprocess, "run", return_value=completed) as run:
            self.assertEqual(seo_check.discover_domains(["excluded"]), ["www.example.com"])
        self.assertEqual(run.call_args.args[0][-2:], ["--json", "apps"])
        self.assertEqual(run.call_args.kwargs["cwd"], seo_check.ROOT)

    def test_domain_discovery_errors_when_required_fields_are_missing(self) -> None:
        completed = type("Result", (), {"returncode": 0, "stdout": '[{"slug":"incomplete","status":"live","public_url":"https://example.com"}]', "stderr": ""})()
        with patch.object(seo_check.subprocess, "run", return_value=completed):
            with self.assertRaisesRegex(RuntimeError, "missing required field.*in_production"):
                seo_check.discover_domains()

    def test_domain_deadline_splits_remaining_time_fairly(self) -> None:
        with patch.object(seo_check.time, "monotonic", return_value=100.0):
            self.assertEqual(seo_check.domain_deadline(1000.0, 4), 325.0)
            self.assertEqual(seo_check.domain_deadline(1000.0, 1), 1000.0)

    def routine_config_fixture(self) -> tuple[tempfile.TemporaryDirectory, list[dict]]:
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        root = Path(tmp.name)
        (root / "config").mkdir()
        configs = [
            {"name": "seo", "timeout_minutes": 20, "concurrency": 2},
            {"name": "seo-full", "timeout_minutes": 150, "collect_timeout_minutes": 120, "concurrency": 4},
        ]
        (root / "config/routines.json").write_text(json.dumps(configs), encoding="utf-8")
        return tmp, configs

    def test_routine_config_reads_the_named_routine_from_config(self) -> None:
        tmp, _ = self.routine_config_fixture()
        with patch.object(seo_check, "ROOT", Path(tmp.name)):
            self.assertEqual(seo_check.routine_config("seo")["timeout_minutes"], 20)
            self.assertEqual(seo_check.routine_config("seo-full")["collect_timeout_minutes"], 120)
            self.assertEqual(seo_check.routine_config("seo-full")["concurrency"], 4)

    def main_budget_config(self, argv: list[str], configs: list[dict]) -> dict:
        tmp, _ = self.routine_config_fixture()
        (Path(tmp.name) / "config/routines.json").write_text(json.dumps(configs), encoding="utf-8")
        seen: list[dict] = []
        with patch.object(seo_check, "ROOT", Path(tmp.name)), \
             patch.object(seo_check, "collector_budget_minutes", side_effect=lambda cfg: seen.append(cfg) or 2), \
             patch.object(seo_check, "previous_counts", return_value={}), \
             patch.object(seo_check, "wait_out_maintenance", return_value=False), \
             patch.object(seo_check, "fetch", return_value=(404, {}, b"")), \
             patch.object(seo_check, "sitemap_urls", return_value=([], [], False, [])), \
             patch.object(seo_check, "host_variants", return_value=[]), \
             patch.object(seo_check, "check_sample", return_value=[]), \
             patch.object(seo_check, "microapps_errors", return_value="none"), \
             patch.object(seo_check, "googlebot_errors", return_value="none"), \
             patch.object(seo_check, "search_console_report", return_value="none"), \
             patch.object(sys, "argv", argv):
            with contextlib.redirect_stdout(io.StringIO()):
                seo_check.main()
        return seen[-1]

    def test_main_selects_seo_full_config_only_with_full_flag(self) -> None:
        _, configs = self.routine_config_fixture()
        self.assertEqual(self.main_budget_config(["seo_check.py", "--full", "example.com"], configs)
                         ["collect_timeout_minutes"], 120)
        self.assertEqual(self.main_budget_config(["seo_check.py", "example.com"], configs)["timeout_minutes"], 20)

    def test_collector_budget_uses_collect_timeout_minus_reserve(self) -> None:
        self.assertEqual(seo_check.collector_budget_minutes(
            {"timeout_minutes": 20, "concurrency": 2}), 15)
        self.assertEqual(seo_check.collector_budget_minutes(
            {"timeout_minutes": 150, "collect_timeout_minutes": 120, "concurrency": 4}), 115)
        self.assertEqual(seo_check.collector_budget_minutes(
            {"timeout_minutes": 150, "collect_timeout_minutes": 3}), 1)

    def test_duplicate_host_classification(self) -> None:
        self.assertEqual(seo_check.classify_duplicate_host(200, None, "app.devetty.es", "example.com")[0], "problem")
        self.assertEqual(seo_check.classify_duplicate_host(301, "https://example.com/", "app.devetty.es", "example.com")[0], "ok")
        self.assertEqual(seo_check.classify_duplicate_host(308, "https://example.com/", "app.devetty.es", "example.com")[0], "problem")

    def test_sampling_picks_minimum_of_total_and_configured_sample(self) -> None:
        urls = [f"https://example.com/{i}" for i in range(5)]
        with patch.object(seo_check.random, "sample", side_effect=lambda values, count: values[:count]) as sample:
            self.assertEqual(seo_check.sample_urls(urls[:2], 3), urls[:2])
            self.assertEqual(len(seo_check.sample_urls(urls, 3)), 3)
            self.assertEqual(len(seo_check.sample_urls(urls, 3, full=True)), 5)
        sample.assert_called_once_with(urls, 3)

    def test_subdomain_variants_skip_www_but_keep_http_check(self) -> None:
        calls = []

        def fake_redirect(source: str, target: str, max_hops: int = 5):
            calls.append((source, target))
            return [(source, 301, target)], False, False

        with patch.object(seo_check, "redirect_chain", side_effect=fake_redirect):
            self.assertEqual(seo_check.host_variants("fuelspot.devetty.es", ["https://fuelspot.devetty.es/x"]), [])

        self.assertEqual(calls, [("http://fuelspot.devetty.es/", "https://fuelspot.devetty.es/")])

    def test_redirect_chain_classification(self) -> None:
        source = "http://www.example.com/a"
        target = "https://example.com/a"
        chain = [(source, 301, "https://www.example.com/a"),
                 ("https://www.example.com/a", 308, target)]
        self.assertEqual(seo_check.classify_redirect_chain(source, target, chain)[0], "info")
        self.assertEqual(seo_check.classify_redirect_chain(source, target, [(source, 302, target)])[0], "problem")
        self.assertEqual(seo_check.classify_redirect_chain(source, target, chain[:1])[0], "problem")
        self.assertEqual(seo_check.classify_redirect_chain(source, target, chain, loop=True)[0], "problem")


if __name__ == "__main__":
    unittest.main()
