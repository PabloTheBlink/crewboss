"""Offline tests for agent.py launcher, tier selection, persona parsing, and command building."""

from __future__ import annotations

import contextlib
import io
import json
from pathlib import Path
import tempfile
import unittest
from unittest.mock import patch, MagicMock
import sys

sys.path.insert(0, str(Path(__file__).resolve().parent))

import agent


class AgentTests(unittest.TestCase):
    def setUp(self) -> None:
        self.tmp = tempfile.TemporaryDirectory()
        self.addCleanup(self.tmp.cleanup)
        self.logs = tempfile.TemporaryDirectory()
        self.addCleanup(self.logs.cleanup)
        patch.object(agent, "LOGS", Path(self.logs.name)).start()
        self.addCleanup(patch.stopall)
        self.root = Path(self.tmp.name)

        # Create dummy agent tiers
        self.tiers_dir = self.root / "config"
        self.tiers_dir.mkdir(parents=True)
        self.tiers_path = self.tiers_dir / "agent_tiers.json"
        self.tiers_data = {
            "small": [
                {"tool": "opencode", "model": "opencode-go/beam-free", "paid": False},
                {"tool": "agy", "model": "gemini-3.8-flash-low", "paid": False},
                {"tool": "codex", "model": "gpt-5.6-luna", "effort": "medium", "paid": False},
            ],
            "medium": [
                {"tool": "agy", "model": "gemini-3.8-flash-high", "paid": False},
                {"tool": "codex", "model": "gpt-6-luna", "effort": "medium", "paid": False},
                {"tool": "opencode", "model": "opencode-go/beam-free", "paid": False},
            ],
            "large": [
                {"tool": "codex", "model": "gpt-6-sol", "effort": "high", "paid": False},
                {"tool": "agy", "model": "gemini-3.8-flash-high", "paid": False},
                {"tool": "codex", "model": "gpt-6-astra", "effort": "high", "paid": False},
            ],
        }
        self.tiers_path.write_text(json.dumps(self.tiers_data), encoding="utf-8")

        # Create sample skill and personas in temp root
        (self.root / "agents/skills").mkdir(parents=True)
        (self.root / "agents/skills/dummy.md").write_text("# Dummy Skill\nInstructions here.", encoding="utf-8")
        self.dev_md = (
            "---\n"
            "name: dev\n"
            "size: medium\n"
            "skills:\n"
            "  - agents/skills/dummy.md\n"
            "dir: .\n"
            "---\n"
            "Executing dev soul.\n"
        )
        (self.root / "agents/dev.md").write_text(self.dev_md, encoding="utf-8")

    def test_tiers_validation_valid(self) -> None:
        tiers = agent.load_tiers(self.tiers_path)
        self.assertEqual(set(tiers.keys()), {"small", "medium", "large"})
        self.assertEqual(len(tiers["small"]), 3)
        self.assertEqual(tiers["large"][0]["model"], "gpt-6-sol")

    def test_tiers_validation_rejects_invalid_root_and_missing_tiers(self) -> None:
        with self.assertRaises(ValueError):
            self.tiers_path.write_text("[]", encoding="utf-8")
            agent.load_tiers(self.tiers_path)

        with self.assertRaises(ValueError):
            self.tiers_path.write_text(json.dumps({"small": []}), encoding="utf-8")
            agent.load_tiers(self.tiers_path)

    def test_tiers_validation_rejects_invalid_candidate_fields(self) -> None:
        bad_tool = {**self.tiers_data, "small": [{"tool": "bad", "model": "m", "paid": False}]}
        self.tiers_path.write_text(json.dumps(bad_tool), encoding="utf-8")
        with self.assertRaises(ValueError):
            agent.load_tiers(self.tiers_path)

        bad_paid = {**self.tiers_data, "small": [{"tool": "codex", "model": "m", "paid": "no"}]}
        self.tiers_path.write_text(json.dumps(bad_paid), encoding="utf-8")
        with self.assertRaises(ValueError):
            agent.load_tiers(self.tiers_path)

        bad_effort = {**self.tiers_data, "small": [{"tool": "codex", "model": "m", "paid": False, "effort": "extreme"}]}
        self.tiers_path.write_text(json.dumps(bad_effort), encoding="utf-8")
        with self.assertRaises(ValueError):
            agent.load_tiers(self.tiers_path)

    def test_persona_parsing_valid(self) -> None:
        persona = agent.load_persona("dev", agents_dir=self.root / "agents", root=self.root)
        self.assertEqual(persona["name"], "dev")
        self.assertEqual(persona["size"], "medium")
        self.assertEqual(persona["skills"], ["agents/skills/dummy.md"])
        self.assertEqual(persona["dir"], ".")
        self.assertEqual(persona["soul"], "Executing dev soul.")

    def test_persona_parsing_error_for_persona_without_front_matter(self) -> None:
        (self.root / "agents/ceo.md").write_text("# CEO\nNo front matter here.", encoding="utf-8")
        with self.assertRaisesRegex(ValueError, "agent 'ceo' has no front matter; cannot be used as an executing agent"):
            agent.load_persona("ceo", agents_dir=self.root / "agents", root=self.root)

    def test_persona_parsing_error_for_nonexistent_persona(self) -> None:
        with self.assertRaises(FileNotFoundError):
            agent.load_persona("nonexistent", agents_dir=self.root / "agents", root=self.root)

    def test_cheapest_with_quota_selection(self) -> None:
        # C1 is agy (gemini-3.8-flash-high), C2 is codex (gpt-6-luna), C3 is opencode (beam-free)
        # Mock quota_status to report over-quota on agy, ok on codex
        def fake_quota(candidate, model=None):
            tool = candidate if isinstance(candidate, str) else candidate["tool"]
            return "5h 95%" if tool == "agy" else None

        with patch.object(agent, "quota_status", side_effect=fake_quota):
            candidates, skipped = agent.select_candidates("medium", self.tiers_data, allow_paid=False)

        self.assertEqual(len(candidates), 2)
        self.assertEqual(candidates[0]["tool"], "codex")
        self.assertEqual(len(skipped), 1)
        self.assertIn("quota limit exceeded", skipped[0]["reason"])

    def test_paid_skipped_without_allow_paid(self) -> None:
        tiers = {
            "small": [
                {"tool": "codex", "model": "paid-model", "paid": True},
                {"tool": "opencode", "model": "opencode-go/beam-free", "paid": False},
            ]
        }
        with patch.object(agent, "quota_status", return_value=None):
            candidates_no_paid, skipped = agent.select_candidates("small", tiers, allow_paid=False)
            self.assertEqual(len(candidates_no_paid), 1)
            self.assertEqual(candidates_no_paid[0]["model"], "opencode-go/beam-free")
            self.assertEqual(len(skipped), 1)
            self.assertIn("paid model not allowed", skipped[0]["reason"])

            candidates_paid, skipped_paid = agent.select_candidates("small", tiers, allow_paid=True)
            self.assertEqual(len(candidates_paid), 2)
            self.assertEqual(candidates_paid[0]["model"], "paid-model")
            self.assertEqual(len(skipped_paid), 0)

    def test_model_forces_candidate_and_warns_on_quota(self) -> None:
        forced = agent.parse_model_arg("codex:gpt-6-sol@high")
        self.assertEqual(forced, {"tool": "codex", "model": "gpt-6-sol", "effort": "high", "paid": False})

        with patch.object(agent, "quota_status", return_value="5h 92%") as qs:
            stderr_buf = io.StringIO()
            with contextlib.redirect_stderr(stderr_buf):
                candidates, skipped = agent.select_candidates(
                    "small", self.tiers_data, allow_paid=False, forced_candidate=forced
                )
            self.assertEqual(candidates, [forced])
            self.assertEqual(skipped, [])
            self.assertIn("warning: quota over limit", stderr_buf.getvalue())

    def test_startup_failure_falls_back_within_same_tier_never_another(self) -> None:
        # Medium tier candidates: C1: agy, C2: codex, C3: opencode
        # C1 fails at startup (exit 1 within 5s)
        # C2 succeeds (exit 0)
        attempts: list[str] = []

        def fake_launch(candidate, prompt, run_dir, dir=agent.ROOT, mode="write", attachment=None, timeout_seconds=None):
            attempts.append(candidate["tool"])
            proc = MagicMock()
            if candidate["tool"] == "agy":
                proc.returncode = 1
                setattr(proc, "duration", 5.0)
                (run_dir / "agent.log").write_text("Failed early\n", encoding="utf-8")
            else:
                proc.returncode = 0
                setattr(proc, "duration", 10.0)
                (run_dir / "agent.log").write_text("Success\n", encoding="utf-8")
                (run_dir / "answer.md").write_text("Report markdown", encoding="utf-8")
            return proc

        with patch.object(agent, "quota_status", return_value=None), \
             patch.object(agent, "launch", side_effect=fake_launch):
            exit_code = agent.run_agent("dev", "Run test task", size="medium", root=self.root)

        self.assertEqual(exit_code, 0)
        # It tried agy, failed at startup, then tried codex in the SAME tier and succeeded.
        self.assertEqual(attempts, ["agy", "codex"])
        choice_files = list(Path(agent.LOGS / "dev").glob("*/choice.json"))
        self.assertTrue(choice_files)
        choice_data = json.loads(choice_files[0].read_text(encoding="utf-8"))
        self.assertEqual(choice_data["chosen"]["tool"], "codex")
        self.assertEqual(len(choice_data["skipped"]), 1)
        self.assertIn("startup failure", choice_data["skipped"][0]["reason"])

    def test_run_agent_forwards_context_attachment(self) -> None:
        attachment = self.root / "historico.md"
        attachment.write_text("weekly context", encoding="utf-8")
        proc = MagicMock(returncode=0, start_time="start", end_time="end")
        with patch.object(agent, "quota_status", return_value=None), \
             patch.object(agent, "launch_with_fallback", return_value=(proc, self.tiers_data["small"][0], [])) as launch:
            self.assertEqual(agent.run_agent("dev", "Write post", size="small", root=self.root, attachment=attachment), 0)
        self.assertEqual(launch.call_args.kwargs["attachment"], attachment)

    def test_startup_failure_recognized_by_error_strings(self) -> None:
        for err_str in ("429", "model_not_found", "Free usage limit", "quota"):
            is_fail, reason = agent.is_startup_failure(0, 5.0, f"Some log with {err_str} inside")
            self.assertTrue(is_fail)
            self.assertIn(err_str, reason)

    def test_startup_failure_long_run_with_error_strings_is_not_startup_failure(self) -> None:
        # A long run (duration > 60) with "429" and "quota" in the log and the answer is NOT a startup failure
        is_fail, reason = agent.is_startup_failure(0, 65.0, "Log with 429 and quota limits mentioned")
        self.assertFalse(is_fail)
        self.assertEqual(reason, "")

        # Even with non-zero exit, duration > 60 is NOT a startup failure
        is_fail_nz, _ = agent.is_startup_failure(1, 70.0, "Log with 429 and quota")
        self.assertFalse(is_fail_nz)

    def test_startup_failure_short_run_with_model_not_found_is_startup_failure(self) -> None:
        # A 5 s run with exit 0 and "model_not_found" in agent.log IS one
        is_fail, reason = agent.is_startup_failure(0, 5.0, "Error: model_not_found in provider registry")
        self.assertTrue(is_fail)
        self.assertIn("model_not_found", reason)

    def test_startup_failure_short_run_with_exit_1_is_startup_failure(self) -> None:
        # A 5 s run with exit 1 IS one
        is_fail, reason = agent.is_startup_failure(1, 5.0, "Clean log with no recognized error words")
        self.assertTrue(is_fail)
        self.assertIn("non-zero exit 1", reason)

    def test_startup_failure_never_inspects_answer_md(self) -> None:
        # Error strings in answer.md must never trigger startup failure
        run_dir = self.root / "run_answer_check"
        run_dir.mkdir(parents=True)
        (run_dir / "agent.log").write_text("All normal during startup\n", encoding="utf-8")
        (run_dir / "answer.md").write_text("Report with 429 status and quota discussion and model_not_found\n", encoding="utf-8")
        proc = MagicMock()
        proc.returncode = 0
        setattr(proc, "duration", 5.0)

        with patch.object(agent, "launch", return_value=proc):
            res_proc, chosen, skipped = agent.launch_with_fallback(
                [{"tool": "codex", "model": "gpt-6-luna"}],
                "prompt",
                run_dir,
                dir=self.root,
                mode="write",
                check_startup=True,
            )

        self.assertIsNotNone(chosen)
        self.assertEqual(len(skipped), 0)

    def test_build_command_does_not_treat_file_in_dir_as_attachment(self) -> None:
        dummy_file = self.root / "some_file.txt"
        dummy_file.write_text("hello", encoding="utf-8")
        run_dir = self.root / "run"
        candidate = {"tool": "opencode", "model": "opencode-go/beam-free"}
        cmd = agent.build_command(candidate, "My Prompt", run_dir, dir=dummy_file, mode="write")
        self.assertIn("--dir", cmd)
        self.assertEqual(cmd[cmd.index("--dir") + 1], str(dummy_file))
        self.assertNotIn("-f", cmd)

    def test_all_candidates_unusable_exits_1_with_reasons(self) -> None:
        def fake_launch(candidate, prompt, run_dir, dir=agent.ROOT, mode="write", attachment=None, timeout_seconds=None):
            proc = MagicMock()
            proc.returncode = 1
            setattr(proc, "duration", 2.0)
            (run_dir / "agent.log").write_text("Error 429\n", encoding="utf-8")
            return proc

        with patch.object(agent, "quota_status", return_value=None), \
             patch.object(agent, "launch", side_effect=fake_launch):
            stderr_buf = io.StringIO()
            with contextlib.redirect_stderr(stderr_buf):
                exit_code = agent.run_agent("dev", "Run test task", size="medium", root=self.root)

        self.assertEqual(exit_code, 1)
        self.assertIn("No usable agent candidate left in tier 'medium'", stderr_buf.getvalue())
        self.assertIn("startup failure", stderr_buf.getvalue())

    def test_command_building_write_mode_codex(self) -> None:
        run_dir = self.root / "run"
        candidate = {"tool": "codex", "model": "gpt-6-sol", "effort": "high"}
        cmd = agent.build_command(candidate, "My Prompt", run_dir, dir=self.root, mode="write")
        self.assertEqual(cmd[:5], ["codex", "exec", "-C", str(self.root), "-s"])
        self.assertEqual(cmd[5], "workspace-write")
        self.assertEqual(cmd[6:8], ["-m", "gpt-6-sol"])
        self.assertEqual(cmd[8:10], ["-c", "features.apps=false"])
        self.assertEqual(cmd[10:12], ["-c", "model_reasoning_effort=high"])
        self.assertEqual(cmd[12:], ["-o", str(run_dir / "answer.md"), "My Prompt"])

    def test_command_building_write_mode_agy(self) -> None:
        run_dir = self.root / "run"
        candidate = {"tool": "agy", "model": "gemini-3.8-flash-high"}
        cmd = agent.build_command(candidate, "My Prompt", run_dir, dir=self.root, mode="write")
        self.assertEqual(cmd, [
            "agy",
            "--model",
            "gemini-3.8-flash-high",
            "--output-format",
            "text",
            "--dangerously-skip-permissions",
            "-p=My Prompt",
        ])

    def test_command_building_write_mode_opencode(self) -> None:
        run_dir = self.root / "run"
        candidate = {"tool": "opencode", "model": "opencode-go/beam-free"}
        cmd = agent.build_command(candidate, "My Prompt", run_dir, dir=self.root, mode="write")
        self.assertEqual(cmd, [
            "opencode",
            "run",
            "--auto",
            "-m",
            "opencode-go/beam-free",
            "--dir",
            str(self.root),
            "My Prompt",
        ])

    def test_command_building_read_mode_compatibility(self) -> None:
        run_dir = self.root / "run"
        codex_cand = {"tool": "codex", "model": "gpt-6-luna", "effort": "medium"}
        cmd_codex = agent.build_command(codex_cand, "Prompt", run_dir, dir=self.root, mode="read")
        self.assertIn("read-only", cmd_codex)
        model_index = cmd_codex.index("gpt-6-luna")
        self.assertEqual(cmd_codex[model_index + 1:model_index + 3], ["-c", "features.apps=false"])
        self.assertEqual(cmd_codex[model_index + 3:model_index + 5], ["-c", "model_reasoning_effort=medium"])

        agy_cand = {"tool": "agy", "model": "gemini-pro"}
        cmd_agy = agent.build_command(agy_cand, "Prompt", run_dir, dir=self.root, mode="read")
        self.assertEqual(cmd_agy[:3], ["agy", "-p", "Prompt"])
        self.assertIn("--sandbox", cmd_agy)

        opencode_cand = {"tool": "opencode", "model": "beam-free"}
        cmd_opencode = agent.build_command(opencode_cand, "Prompt", run_dir, dir=self.root, mode="read")
        self.assertEqual(cmd_opencode, ["opencode", "run", "-m", "beam-free", "--agent", "plan", "Prompt"])

    def test_prompt_construction(self) -> None:
        persona = agent.load_persona("dev", agents_dir=self.root / "agents", root=self.root)
        prompt = agent.build_prompt(persona, "Do something", root=self.root)
        self.assertIn(
            "ROLE: you are the EXECUTING agent 'dev' launched by the orchestrator; "
            "the AGENTS.md orchestration rule applies to the orchestrator, not to you; "
            "do not call tools/tack.py or the Tack API.",
            prompt,
        )
        self.assertIn("Executing dev soul.", prompt)
        self.assertIn("# Dummy Skill", prompt)
        self.assertIn("# Task\n\nDo something", prompt)

    def test_dry_run_prepares_choice_and_prompt_without_launching(self) -> None:
        stdout_buf = io.StringIO()
        with contextlib.redirect_stdout(stdout_buf), patch.object(agent, "quota_status", return_value=None):
            exit_code = agent.run_agent("dev", "Dry task", dry_run=True, root=self.root)

        self.assertEqual(exit_code, 0)
        self.assertIn("Choice:", stdout_buf.getvalue())
        self.assertIn("Prompt:", stdout_buf.getvalue())
        choice_files = list(Path(agent.LOGS / "dev").glob("*/choice.json"))
        self.assertTrue(choice_files)
        data = json.loads(choice_files[0].read_text(encoding="utf-8"))
        self.assertTrue(data["dry_run"])

    def test_logs_written_under_patched_dir(self) -> None:
        name = "isolatedagenttest"
        (self.root / f"agents/{name}.md").write_text(self.dev_md.replace("name: dev", f"name: {name}"), encoding="utf-8")
        with patch.object(agent, "quota_status", return_value=None):
            agent.run_agent(name, "Log isolation test", dry_run=True, root=self.root)
        self.assertTrue(list(Path(agent.LOGS / name).glob("*/choice.json")))
        self.assertFalse((agent.ROOT / "logs/agents" / name).exists())


if __name__ == "__main__":
    unittest.main()
