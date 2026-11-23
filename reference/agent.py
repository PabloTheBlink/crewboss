#!/usr/bin/env python3
"""Launch coding and content agents with tier selection, quota checks, and logging."""

from __future__ import annotations

import argparse
import datetime as dt
import json
import os
from pathlib import Path
import re
import shutil
import subprocess
import sys
import time
from typing import Any

# Ensure tools directory is in sys.path for local modules like usage
sys.path.insert(0, str(Path(__file__).resolve().parent))

ROOT = Path(__file__).resolve().parent.parent
CONFIG_TIERS = ROOT / "config/agent_tiers.json"
LOGS = ROOT / "logs/agents"
AGENTS_DIR = ROOT / "agents"
TOOLS = {"codex", "agy", "opencode"}
TIER_SIZES = {"small", "medium", "large"}
EFFORTS = {"low", "medium", "high", "xhigh", "max"}
STARTUP_ERROR_STRINGS = ("429", "model_not_found", "Free usage limit", "quota")
NAME_RE = re.compile(r"^[a-z][a-z0-9_-]*$")


def load_tiers(path: Path = CONFIG_TIERS) -> dict[str, list[dict[str, Any]]]:
    """Load and strictly validate the agent tiers configuration."""
    if not path.is_file():
        raise FileNotFoundError(f"agent tiers config not found: {path}")
    data = json.loads(path.read_text(encoding="utf-8"))
    if not isinstance(data, dict):
        raise ValueError("agent tiers config must be an object")
    if set(data.keys()) != TIER_SIZES:
        raise ValueError(f"agent tiers config must have exactly tiers: {sorted(TIER_SIZES)}")

    allowed_keys = {"tool", "model", "effort", "paid"}
    for size, candidates in data.items():
        if not isinstance(candidates, list):
            raise ValueError(f"tier {size!r} must be a list of candidates")
        for candidate in candidates:
            if not isinstance(candidate, dict):
                raise ValueError(f"tier {size!r}: each candidate must be an object")
            if set(candidate.keys()) - allowed_keys:
                raise ValueError(f"tier {size!r}: unknown keys in candidate: {set(candidate.keys()) - allowed_keys}")
            tool = candidate.get("tool")
            if tool not in TOOLS:
                raise ValueError(f"tier {size!r}: invalid tool {tool!r}")
            model = candidate.get("model")
            if not isinstance(model, str) or not model.strip() or "\n" in model or "\r" in model:
                raise ValueError(f"tier {size!r}: invalid model {model!r}")
            if type(candidate.get("paid")) is not bool:
                raise ValueError(f"tier {size!r}: paid must be a boolean")
            if "effort" in candidate and candidate["effort"] not in EFFORTS:
                raise ValueError(f"tier {size!r}: invalid effort {candidate['effort']!r}")
    return data


def parse_front_matter(text: str) -> tuple[dict[str, Any], str]:
    """Parse YAML-like front matter from Markdown using stdlib only."""
    lines = text.splitlines()
    if not lines or lines[0].strip() != "---":
        raise ValueError("missing front matter")

    end_idx = -1
    for idx in range(1, len(lines)):
        if lines[idx].strip() == "---":
            end_idx = idx
            break

    if end_idx == -1:
        raise ValueError("unclosed front matter")

    fm_lines = lines[1:end_idx]
    body = "\n".join(lines[end_idx + 1:]).strip()

    metadata: dict[str, Any] = {}
    current_list_key: str | None = None

    for line in fm_lines:
        stripped = line.strip()
        if not stripped or stripped.startswith("#"):
            continue

        if stripped.startswith("- ") and current_list_key:
            val = stripped[2:].strip()
            if len(val) >= 2 and val[0] == val[-1] and val[0] in "\"'":
                val = val[1:-1]
            metadata[current_list_key].append(val)
            continue

        if ":" in stripped:
            key, val = (part.strip() for part in stripped.split(":", 1))
            current_list_key = None
            if not val:
                metadata[key] = []
                current_list_key = key
            elif val.startswith("[") and val.endswith("]"):
                inner = val[1:-1].strip()
                items = []
                if inner:
                    for item in inner.split(","):
                        item = item.strip()
                        if len(item) >= 2 and item[0] == item[-1] and item[0] in "\"'":
                            item = item[1:-1]
                        items.append(item)
                metadata[key] = items
            else:
                if len(val) >= 2 and val[0] == val[-1] and val[0] in "\"'":
                    val = val[1:-1]
                if val.lower() == "true":
                    metadata[key] = True
                elif val.lower() == "false":
                    metadata[key] = False
                else:
                    metadata[key] = val
        else:
            current_list_key = None

    return metadata, body


def load_persona(name: str, agents_dir: Path | None = None, root: Path = ROOT) -> dict[str, Any]:
    """Load an agent persona and validate its front matter and soul."""
    actual_agents_dir = agents_dir or (root / "agents")
    path = (actual_agents_dir / f"{name}.md").resolve()
    if not path.is_file():
        raise FileNotFoundError(f"agent persona file not found: {path}")

    text = path.read_text(encoding="utf-8")
    try:
        metadata, soul = parse_front_matter(text)
    except ValueError as exc:
        raise ValueError(f"agent {name!r} has no front matter; cannot be used as an executing agent") from exc

    if not soul:
        raise ValueError(f"agent {name!r} soul (body) is empty")

    persona_name = metadata.get("name")
    if not isinstance(persona_name, str) or not NAME_RE.fullmatch(persona_name):
        raise ValueError(f"agent {name!r} front matter invalid name: {persona_name!r}")

    size = metadata.get("size")
    if size not in TIER_SIZES:
        raise ValueError(f"agent {name!r} front matter invalid size: {size!r}")

    skills_raw = metadata.get("skills", [])
    if not isinstance(skills_raw, list):
        raise ValueError(f"agent {name!r} front matter skills must be a list")
    skills: list[str] = []
    for skill_path_str in skills_raw:
        if not isinstance(skill_path_str, str) or not skill_path_str.strip():
            raise ValueError(f"agent {name!r} invalid skill path: {skill_path_str!r}")
        resolved_skill = (root / skill_path_str).resolve()
        if not resolved_skill.is_file():
            raise ValueError(f"agent {name!r} skill file not found: {skill_path_str}")
        skills.append(skill_path_str)

    work_dir = metadata.get("dir", ".")
    if not isinstance(work_dir, str) or not work_dir.strip():
        raise ValueError(f"agent {name!r} invalid dir: {work_dir!r}")

    return {
        "name": persona_name,
        "size": size,
        "skills": skills,
        "dir": work_dir,
        "soul": soul,
    }


def build_prompt(persona: dict[str, Any], task_text: str, root: Path = ROOT) -> str:
    """Build the full prompt according to the orchestrator specification."""
    name = persona["name"]
    soul = persona["soul"]
    header = (
        f"ROLE: you are the EXECUTING agent '{name}' launched by the orchestrator; "
        f"the AGENTS.md orchestration rule applies to the orchestrator, not to you; "
        f"do not call tools/tack.py or the Tack API."
    )
    parts = [header, soul]
    for skill in persona.get("skills", []):
        skill_file = (root / skill).resolve()
        parts.append(skill_file.read_text(encoding="utf-8"))
    parts.append(f"# Task\n\n{task_text}")
    return "\n\n".join(parts) + "\n"


def quota_status(target: dict[str, Any] | str, model: str | None = None) -> str | None:
    """Inspect quota status for a tool and model; returns skip reason or None."""
    if isinstance(target, str):
        tool = target
        model_name = model or ""
    else:
        tool = target["tool"]
        model_name = target.get("model", "")

    if tool == "opencode":
        return None

    import usage  # local stdlib-only usage monitor

    if tool == "codex":
        data = usage.fetch_cli_usage("omarchy-agent-usage-codex", "codex.json")
        limits = usage.usage_limits(None, data, [])
        over = [f"{x['label']} {x['percent']:.1f}%" for x in limits if x["percent"] > 90]
        return ", ".join(over) if over else None

    tiers = usage.inspect_agy_quota()
    model_lower = model_name.lower()
    if "gemini" in model_lower or "argon" in model_lower:
        group = "gemini 4 argon" if "argon" in model_lower else "gemini flash/pro"
    else:
        group = "claude/gpt"
    relevant = [t for t in tiers if group in str(t.get("name", t.get("label", ""))).lower()]
    if not relevant:
        relevant = tiers
    if any(t.get("disabled") for t in relevant):
        return "disabled"
    over = []
    for tier in relevant:
        label = str(tier.get("name", tier.get("tier", "agy")))
        for key in ("used_percent", "window_5h_percent", "weekly_percent", "percent"):
            value = tier.get(key)
            if value is None:
                continue
            percent = float(value) * 100 if key == "percent" and float(value) <= 1 else float(value)
            if percent > 90:
                over.append(f"{label} {key} {percent:.1f}%")
    return ", ".join(dict.fromkeys(over)) if over else None


def parse_model_arg(arg: str) -> dict[str, Any]:
    """Parse a forced model string formatted as <tool>:<model>[@effort]."""
    if ":" not in arg:
        raise ValueError(f"invalid --model format {arg!r}, expected <tool>:<model>[@effort]")
    tool, rest = arg.split(":", 1)
    tool = tool.strip()
    if tool not in TOOLS:
        raise ValueError(f"invalid tool {tool!r} in --model, expected one of {sorted(TOOLS)}")
    effort: str | None = None
    if "@" in rest:
        model, effort = rest.rsplit("@", 1)
        model = model.strip()
        effort = effort.strip()
        if effort not in EFFORTS:
            raise ValueError(f"invalid effort {effort!r} in --model, expected one of {sorted(EFFORTS)}")
    else:
        model = rest.strip()
    if not model or "\n" in model or "\r" in model:
        raise ValueError(f"invalid model {model!r} in --model")
    candidate: dict[str, Any] = {"tool": tool, "model": model, "paid": False}
    if effort:
        candidate["effort"] = effort
    return candidate


def build_command(
    candidate: dict[str, Any],
    prompt: str,
    run_dir: Path,
    dir: Path | str = ROOT,
    mode: str = "write",
    attachment: Path | None = None,
) -> list[str]:
    """Build the CLI command for the given candidate in write or read mode."""
    tool = candidate["tool"]
    model = candidate["model"]
    effort = candidate.get("effort")
    work_dir = Path(dir)

    if mode == "write":
        if tool == "codex":
            cmd = ["codex", "exec", "-C", str(work_dir), "-s", "workspace-write", "-m", model, "-c", "features.apps=false"]
            if effort:
                cmd += ["-c", f"model_reasoning_effort={effort}"]
            return cmd + ["-o", str(run_dir / "answer.md"), prompt]
        if tool == "agy":
            cmd = ["agy", "--model", model, "--output-format", "text"]
            if effort:
                cmd += ["--effort", effort]
            cmd += ["--dangerously-skip-permissions", f"-p={prompt}"]
            return cmd
        # opencode
        cmd = ["opencode", "run", "--auto", "-m", model, "--dir", str(work_dir)]
        if attachment:
            cmd += ["-f", str(attachment)]
        return cmd + [prompt]

    # mode == "read" (reproduces exactly what routines.py builds today)
    if tool == "codex":
        cmd = ["codex", "exec", "-C", str(work_dir), "-s", "read-only", "-m", model, "-c", "features.apps=false"]
        if effort:
            cmd += ["-c", f"model_reasoning_effort={effort}"]
        return cmd + ["-o", str(run_dir / "answer.md"), prompt]
    if tool == "agy":
        cmd = ["agy", "-p", prompt, "--model", model, "--mode", "plan", "--sandbox", "--output-format", "text"]
        if effort:
            cmd += ["--effort", effort]
        return cmd
    # opencode
    cmd = ["opencode", "run", "-m", model, "--agent", "plan"]
    if attachment:
        cmd += ["-f", str(attachment)]
    return cmd + [prompt]


def launch(
    candidate: dict[str, Any],
    prompt: str,
    run_dir: Path,
    dir: Path | str = ROOT,
    mode: str = "write",
    attachment: Path | None = None,
    timeout_seconds: int | None = None,
) -> subprocess.CompletedProcess:
    """Launch the candidate process, writing logs and answer.md."""
    tool = candidate["tool"]
    resolved_binary = shutil.which(tool)
    if resolved_binary is None:
        raise RuntimeError(f"Required binary '{tool}' not found in PATH: {os.environ.get('PATH', '')}")

    work_dir = Path(dir)
    cmd = build_command(candidate, prompt, run_dir, dir=work_dir, mode=mode, attachment=attachment)
    cmd[0] = resolved_binary

    answer_path = run_dir / "answer.md"
    log_path = run_dir / "agent.log"
    log_path.touch()

    start_time = time.monotonic()
    with log_path.open("a", encoding="utf-8") as log:
        if tool == "codex":
            proc = subprocess.run(
                cmd,
                cwd=work_dir,
                stdin=subprocess.DEVNULL,
                stdout=log,
                stderr=subprocess.STDOUT,
                timeout=timeout_seconds,
            )
        else:
            with answer_path.open("w", encoding="utf-8") as answer:
                proc = subprocess.run(
                    cmd,
                    cwd=work_dir,
                    stdin=subprocess.DEVNULL,
                    stdout=answer,
                    stderr=log,
                    timeout=timeout_seconds,
                )
            # Copy stdout to agent.log so agent.log contains both stdout and stderr
            stdout_text = answer_path.read_text(encoding="utf-8", errors="replace")
            if stdout_text:
                log.write("\n" + stdout_text)
                log.flush()

    duration = time.monotonic() - start_time
    setattr(proc, "duration", duration)
    return proc


def select_candidates(
    tier_or_size: str,
    tiers: dict[str, list[dict[str, Any]]],
    allow_paid: bool = False,
    forced_candidate: dict[str, Any] | None = None,
) -> tuple[list[dict[str, Any]], list[dict[str, Any]]]:
    """Select viable candidates in tier order, recording skipped candidates."""
    if forced_candidate is not None:
        quota = quota_status(forced_candidate)
        if quota:
            print(f"warning: quota over limit for {forced_candidate['tool']}:{forced_candidate['model']}: {quota}", file=sys.stderr)
        return [forced_candidate], []

    if tier_or_size not in tiers:
        raise ValueError(f"unknown tier size: {tier_or_size!r}")

    candidates_to_try: list[dict[str, Any]] = []
    skipped: list[dict[str, Any]] = []

    for candidate in tiers[tier_or_size]:
        if candidate.get("paid") and not allow_paid:
            skipped.append({"candidate": candidate, "reason": "paid model not allowed without --allow-paid"})
            continue
        quota = quota_status(candidate)
        if quota:
            skipped.append({"candidate": candidate, "reason": f"quota limit exceeded: {quota}"})
            continue
        candidates_to_try.append(candidate)

    return candidates_to_try, skipped


def is_startup_failure(returncode: int, duration: float, log_text: str) -> tuple[bool, str]:
    """Detect if an agent execution failed at startup."""
    if duration > 60:
        return False, ""
    for err in STARTUP_ERROR_STRINGS:
        if err in log_text or (err == "quota" and "quota" in log_text.lower()):
            return True, f"log contains {err!r}"
    if returncode != 0:
        return True, f"non-zero exit {returncode} within 60 s ({duration:.1f}s)"
    return False, ""


def format_candidate_label(candidate: dict[str, Any]) -> str:
    """Format candidate as tool:model[@effort]."""
    effort = candidate.get("effort")
    suffix = f"@{effort}" if effort else ""
    return f"{candidate['tool']}:{candidate['model']}{suffix}"


def launch_with_fallback(
    candidates: list[dict[str, Any]],
    prompt: str,
    run_dir: Path,
    dir: Path | str = ROOT,
    mode: str = "write",
    attachment: Path | None = None,
    timeout_seconds: int | None = None,
    check_startup: bool = True,
    launcher: Any = None,
) -> tuple[subprocess.CompletedProcess | None, dict[str, Any] | None, list[dict[str, Any]]]:
    """Try candidates in order, falling back within the tier only on startup failure."""
    skipped: list[dict[str, Any]] = []
    run_launcher = launcher or launch

    for cand in candidates:
        chosen_label = format_candidate_label(cand)
        print(f"Chosen candidate: {chosen_label}")
        start_time = dt.datetime.now().astimezone().isoformat()
        proc: subprocess.CompletedProcess | None = None
        duration = 0.0
        returncode = 1

        log_path = run_dir / "agent.log"
        log_offset = log_path.stat().st_size if log_path.exists() else 0

        try:
            proc = run_launcher(
                cand,
                prompt,
                run_dir,
                dir=dir,
                mode=mode,
                attachment=attachment,
                timeout_seconds=timeout_seconds,
            )
            duration = getattr(proc, "duration", 0.0)
            returncode = proc.returncode
        except (RuntimeError, subprocess.TimeoutExpired, OSError) as exc:
            duration = 0.0
            returncode = 1
            with log_path.open("a", encoding="utf-8") as f:
                f.write(f"\nLaunch exception: {exc}\n")

        end_time = dt.datetime.now().astimezone().isoformat()
        if proc is not None:
            setattr(proc, "start_time", start_time)
            setattr(proc, "end_time", end_time)

        log_text = ""
        if log_path.exists():
            with log_path.open("r", encoding="utf-8", errors="replace") as f:
                if log_path.stat().st_size < log_offset:
                    log_offset = 0
                f.seek(log_offset)
                log_text = f.read()

        startup_fail = False
        fail_reason = ""
        if check_startup:
            startup_fail, fail_reason = is_startup_failure(returncode, duration, log_text)

        if startup_fail:
            reason = f"startup failure: {fail_reason}"
            skipped.append({"candidate": cand, "reason": reason})
            print(f"Candidate {chosen_label} failed at startup ({fail_reason}); trying next candidate in tier...", file=sys.stderr)
            continue

        return proc, cand, skipped

    return None, None, skipped


def run_agent(
    persona_name: str,
    task_text: str,
    size: str | None = None,
    model_str: str | None = None,
    dir_str: str | None = None,
    allow_paid: bool = False,
    dry_run: bool = False,
    root: Path = ROOT,
    attachment: Path | None = None,
) -> int:
    """Orchestrate loading persona, choosing candidate, launching, and logging."""
    persona = load_persona(persona_name, root=root)
    work_dir = (root / (dir_str or persona.get("dir", "."))).resolve()
    tier_name = size or persona.get("size", "medium")
    if tier_name not in TIER_SIZES:
        raise ValueError(f"invalid size: {tier_name!r}")

    tiers = load_tiers(root / "config/agent_tiers.json")
    forced_candidate = parse_model_arg(model_str) if model_str else None
    forced = forced_candidate is not None

    candidates, skipped = select_candidates(
        tier_name,
        tiers,
        allow_paid=allow_paid,
        forced_candidate=forced_candidate,
    )

    if not candidates:
        print(f"No usable agent candidate in tier '{tier_name}':", file=sys.stderr)
        for s in skipped:
            c = s["candidate"]
            print(f"  - {format_candidate_label(c)}: {s['reason']}", file=sys.stderr)
        return 1

    LOGS.mkdir(parents=True, exist_ok=True)
    base = LOGS / persona_name
    base.mkdir(parents=True, exist_ok=True)
    stamp = dt.datetime.now().astimezone().strftime("%Y%m%d-%H%M")
    run_dir = base / stamp
    suffix = 1
    while run_dir.exists():
        run_dir = base / f"{stamp}-{suffix}"
        suffix += 1
    run_dir.mkdir(parents=True)

    prompt = build_prompt(persona, task_text, root=root)
    prompt_path = run_dir / "prompt.txt"
    prompt_path.write_text(prompt, encoding="utf-8")

    if dry_run:
        chosen = candidates[0]
        choice_data = {
            "tier": tier_name,
            "chosen": chosen,
            "forced": forced,
            "skipped": skipped,
            "dry_run": True,
        }
        (run_dir / "choice.json").write_text(json.dumps(choice_data, ensure_ascii=False, indent=2) + "\n", encoding="utf-8")
        print(f"Choice: {format_candidate_label(chosen)} (tier: {tier_name})")
        print(f"Prompt: {prompt_path}")
        return 0

    proc, chosen, fallback_skipped = launch_with_fallback(
        candidates,
        prompt,
        run_dir,
        dir=work_dir,
        mode="write",
        attachment=attachment,
        check_startup=not forced,
    )
    skipped.extend(fallback_skipped)

    if chosen is None or proc is None:
        choice_data = {
            "tier": tier_name,
            "chosen": None,
            "forced": forced,
            "skipped": skipped,
            "exit_code": 1,
        }
        (run_dir / "choice.json").write_text(json.dumps(choice_data, ensure_ascii=False, indent=2) + "\n", encoding="utf-8")
        print(f"No usable agent candidate left in tier '{tier_name}':", file=sys.stderr)
        for s in skipped:
            c = s["candidate"]
            print(f"  - {format_candidate_label(c)}: {s['reason']}", file=sys.stderr)
        return 1

    choice_data = {
        "tier": tier_name,
        "chosen": chosen,
        "forced": forced,
        "skipped": skipped,
        "start_time": getattr(proc, "start_time", ""),
        "end_time": getattr(proc, "end_time", ""),
        "exit_code": proc.returncode,
    }
    (run_dir / "choice.json").write_text(json.dumps(choice_data, ensure_ascii=False, indent=2) + "\n", encoding="utf-8")
    answer_path = run_dir / "answer.md"
    print(f"Answer: {answer_path}")
    return proc.returncode


def main() -> int:
    parser = argparse.ArgumentParser(
        description="Launch coding and content agents with tier selection and quota checks.",
        prog="agent.py",
    )
    parser.add_argument("persona", help="Persona name under agents/<persona>.md")
    parser.add_argument("task", help="Task description prompt text")
    parser.add_argument("--size", choices=["small", "medium", "large"], help="Override persona size")
    parser.add_argument("--model", help="Force model formatted as <tool>:<model>[@effort]")
    parser.add_argument("--dir", help="Working directory for the agent (defaults to persona dir)")
    parser.add_argument("--allow-paid", action="store_true", help="Allow paid models")
    parser.add_argument("--dry-run", action="store_true", help="Prepare prompt and choice without launching")
    parser.add_argument("--attachment", type=Path, help="Context file to attach when the selected tool supports attachments")

    args = parser.parse_args()

    try:
        return run_agent(
            persona_name=args.persona,
            task_text=args.task,
            size=args.size,
            model_str=args.model,
            dir_str=args.dir,
            allow_paid=args.allow_paid,
            dry_run=args.dry_run,
            attachment=args.attachment.resolve() if args.attachment else None,
        )
    except (ValueError, FileNotFoundError, RuntimeError) as exc:
        print(f"agent: error: {exc}", file=sys.stderr)
        return 1


if __name__ == "__main__":
    raise SystemExit(main())
