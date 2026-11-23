#!/usr/bin/env python3
"""Run read-only AI routines and report their findings to Tack."""

from __future__ import annotations

import argparse
import datetime as dt
import fcntl
import json
import os
from pathlib import Path
import re
import signal
import shutil
import subprocess
import sys
import tempfile
from typing import Any

# Ensure tools directory is in sys.path
sys.path.insert(0, str(Path(__file__).resolve().parent))

from tack import ApiError, ConfigError, Tack, TackError
from agent import (
    TOOLS,
    load_tiers,
    quota_status,
    select_candidates,
    launch,
    launch_with_fallback,
    is_startup_failure,
)

ROOT = Path(__file__).resolve().parent.parent
CONFIG = ROOT / "config/routines.json"
LOGS = ROOT / "logs/routines"
TOOLS = {"codex", "agy", "opencode"}
NAME_RE = re.compile(r"^[a-z][a-z0-9_-]*$")
JSON_BLOCK_RE = re.compile(r"```json\s*(.*?)\s*```", re.I | re.S)


def load_config(path: Path = CONFIG, root: Path = ROOT) -> list[dict[str, Any]]:
    data = json.loads(path.read_text(encoding="utf-8"))
    if not isinstance(data, list):
        raise ValueError("routines config must be a list")
    seen: set[str] = set()
    for routine in data:
        if not isinstance(routine, dict):
            raise ValueError("each routine must be an object")
        name = routine.get("name")
        if not isinstance(name, str) or not NAME_RE.fullmatch(name) or name in seen:
            raise ValueError(f"invalid or duplicate routine name: {name!r}")
        seen.add(name)
        assignee = routine.get("assignee")
        if not isinstance(assignee, str) or not re.fullmatch(r"[0-9]+", assignee):
            raise ValueError(f"{name}: assignee must be a nonempty string of digits")
        if type(routine.get("enabled")) is not bool:
            raise ValueError(f"{name}: enabled must be boolean")
        schedule = routine.get("schedule")
        if not isinstance(schedule, str) or not schedule.strip() or "\n" in schedule or "\r" in schedule:
            raise ValueError(f"{name}: invalid schedule")
        if "size" in routine:
            if routine["size"] not in {"small", "medium", "large"}:
                raise ValueError(f"{name}: invalid size")
            if "effort" in routine and routine["effort"] not in {"low", "medium", "high", "xhigh", "max"}:
                raise ValueError(f"{name}: invalid effort")
            if "tool" in routine and routine["tool"] not in TOOLS:
                raise ValueError(f"{name}: invalid tool")
            if "model" in routine:
                val = routine["model"]
                if not isinstance(val, str) or not val.strip() or "\n" in val or "\r" in val:
                    raise ValueError(f"{name}: invalid model")
        else:
            model = routine.get("model")
            if not isinstance(model, str) or not model.strip() or "\n" in model or "\r" in model:
                raise ValueError(f"{name}: invalid model")
            if routine.get("tool") not in TOOLS:
                raise ValueError(f"{name}: invalid tool")
            if "effort" in routine and routine["effort"] not in {"low", "medium", "high", "xhigh", "max"}:
                raise ValueError(f"{name}: invalid effort")
        prompt = routine.get("prompt")
        if not isinstance(prompt, str):
            raise ValueError(f"{name}: missing prompt")
        prompt_path = (root / prompt).resolve()
        if not prompt_path.is_relative_to((root / "agents/routines").resolve()) or not prompt_path.is_file():
            raise ValueError(f"{name}: prompt must be an existing file under agents/routines")
        if "collect" in routine and (not isinstance(routine["collect"], str) or not routine["collect"].strip()):
            raise ValueError(f"{name}: invalid collect command")
        if type(routine.get("timeout_minutes")) is not int or not 1 <= routine["timeout_minutes"] <= 1440:
            raise ValueError(f"{name}: timeout_minutes must be 1..1440")
        if "collect_timeout_minutes" in routine:
            collect_timeout = routine["collect_timeout_minutes"]
            if type(collect_timeout) is not int or not 1 <= collect_timeout <= 1440:
                raise ValueError(f"{name}: collect_timeout_minutes must be 1..1440")
            if collect_timeout >= routine["timeout_minutes"]:
                raise ValueError(f"{name}: collect_timeout_minutes must be less than timeout_minutes")
        if not isinstance(routine.get("project"), str) or not routine["project"].strip():
            raise ValueError(f"{name}: project must be a nonempty Tack project ID")
        if "domains" in routine and (not isinstance(routine["domains"], list) or not all(isinstance(x, str) and x for x in routine["domains"])):
            raise ValueError(f"{name}: domains must be a list of names")
    return data


def parse_report(answer: str) -> dict[str, Any]:
    blocks = JSON_BLOCK_RE.findall(answer)
    if not blocks:
        raise ValueError("missing fenced JSON report")
    try:
        report = json.loads(blocks[-1])
    except json.JSONDecodeError as exc:
        raise ValueError(f"malformed JSON report: {exc}") from exc
    if not isinstance(report, dict) or report.get("status") not in {"ok", "issues"}:
        raise ValueError("report needs status ok|issues")
    if not isinstance(report.get("summary"), str) or not report["summary"].strip():
        raise ValueError("report needs a nonempty summary")
    if not isinstance(report.get("findings"), list):
        raise ValueError("report needs findings array")
    for finding in report["findings"]:
        if not isinstance(finding, dict) or any(not isinstance(finding.get(k), str) or not finding[k].strip() for k in ("title", "evidence", "proposal")) or finding.get("severity") not in {"high", "medium", "low"}:
            raise ValueError("invalid finding")
    if "notify" in report:
        notify = report["notify"]
        if (not isinstance(notify, dict) or type(notify.get("send")) is not bool
                or not isinstance(notify.get("message"), str)):
            raise ValueError("notify must contain boolean send and string message")
    return report


def open_tasks_by_title(tasks: list[dict[str, Any]]) -> dict[tuple[str, str], str | None]:
    return {(str(task.get("title", "")), str(task.get("assignee", ""))): str(task["id"]) if task.get("id") is not None else None
            for task in tasks if task.get("status") != "Done"}


def open_task_titles(tasks: list[dict[str, Any]]) -> set[tuple[str, str]]:
    return set(open_tasks_by_title(tasks))


def format_open_tasks(tasks: list[dict[str, Any]]) -> str:
    open_tasks = [task for task in tasks if task.get("status") != "Done"]
    if not open_tasks:
        return ""
    lines = ["\n\n# Already known open tasks (do not report again unless something got worse; reference the task id instead)"]
    lines.extend(f"{task.get('id', '?')}: {task.get('title', '')}" for task in open_tasks)
    return "\n".join(lines) + "\n"


def new_tasks(findings: list[dict[str, str]], existing: set[tuple[str, str]], assignee: str) -> list[tuple[str, str]]:
    result: list[tuple[str, str]] = []
    for finding in findings:
        if finding["severity"] not in {"high", "medium"}:
            continue
        title = finding["title"]
        key = (title, assignee)
        if key not in existing:
            result.append((title, f"Evidencia: {finding['evidence']}\n\nPropuesta: {finding['proposal']}"))
            existing.add(key)
    return result


def report_to_tack(routine: dict[str, Any], report: dict[str, Any], dry_run: bool,
                   title: str, body: str, status: str | None = None) -> list[str]:
    name, project, assignee = routine["name"], routine["project"], routine["assignee"]
    findings = [dict(f) for f in report.get("findings", [])]
    client = Tack.from_env()
    existing: dict[str, str | None] = {}
    if any(f["severity"] in {"high", "medium"} for f in findings):
        existing = open_tasks_by_title(client.tasks(project=project))
    pending: dict[str, tuple[str, str]] = {}
    for finding in findings:
        if finding["severity"] not in {"high", "medium"}:
            continue
        task_title = finding["title"]
        key = (task_title, assignee)
        if key not in existing and key not in pending:
            description = f"Evidencia: {finding['evidence']}\n\nPropuesta: {finding['proposal']}"
            pending[key] = (description, finding["severity"])
        elif key in existing and existing[key] is not None:
            finding["task"] = existing[key]
    lines = [f"report {name}: {title} [{status or report['status']}]\nSummary: {report['summary']}\n\n{body}",
             *[f"task project {project}: {key[0]} (assignee {key[1]})\n{details[0]}" for key, details in pending.items()]]
    if dry_run:
        return lines
    for (task_title, task_assignee), (description, severity) in pending.items():
        task = client.add_task(task_title, project=project, status="To do", notes=description,
                               priority="High" if severity == "high" else "Medium", assignee=task_assignee)
        for finding in findings:
            if finding["severity"] in {"high", "medium"} and finding["title"] == task_title:
                finding["task"] = task["id"]
    client.add_report(source=name, title=title, status=status or report["status"],
                      summary=report["summary"], body=body, findings=findings, project=project)
    return lines


def publish_report(routine: dict[str, Any], report: dict[str, Any], dry_run: bool, title: str,
                   body: str, status: str | None = None, run_dir: Path | None = None) -> list[str]:
    return report_to_tack(routine, report, dry_run, title, body, status)


def agent_markdown(answer: str) -> str:
    return JSON_BLOCK_RE.sub("", answer).strip()


def report_body(markdown: str, collected: str, notify: dict[str, Any] | None = None) -> str:
    body = markdown.strip()
    if notify is not None:
        body += ("\n\n" if body else "") + f"Notify: send={str(notify['send']).lower()} — {notify['message']}"
    if collected:
        excerpt = collected.encode("utf-8")[:50_000].decode("utf-8", errors="ignore")
        body += f"\n\n<details><summary>Collected data</summary>\n\n```text\n{excerpt}\n```\n</details>"
    return body


def write_status(run_dir: Path, status: str, summary: str) -> None:
    (run_dir / "status.json").write_text(json.dumps({"status": status, "summary": summary,
        "time": dt.datetime.now().astimezone().isoformat()}, ensure_ascii=False, indent=2) + "\n", encoding="utf-8")


def collect_data(command: str, timeout: int) -> str:
    """Run a trusted configured collector, terminating its whole process group on timeout."""
    proc = subprocess.Popen(command, cwd=ROOT, shell=True, text=True,
                            stdout=subprocess.PIPE, stderr=subprocess.PIPE, start_new_session=True)
    try:
        stdout, stderr = proc.communicate(timeout=timeout)
    except subprocess.TimeoutExpired:
        os.killpg(proc.pid, signal.SIGKILL)
        stdout, _ = proc.communicate()
        return stdout + "\nCollector timed out. Evidence is incomplete.\n"
    if proc.returncode:
        stdout += f"\nCollector exit {proc.returncode}: {stderr[-2000:]}\n"
    return stdout


def run(routine: dict[str, Any], dry_run: bool = False) -> int:
    name = routine["name"]
    LOGS.mkdir(parents=True, exist_ok=True)
    title = f"{name} {dt.datetime.now().astimezone().strftime('%Y-%m-%d %H:%M')}"
    with (LOGS / f"{name}.lock").open("a+") as lock:
        try:
            fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
        except BlockingIOError:
            print(f"{name}: skipped: already running")
            report = {"status": "skipped", "summary": "Skipped because the routine lock is held.", "findings": []}
            if dry_run:
                print("DRY RUN report: " + json.dumps(report, ensure_ascii=False))
            else:
                with tempfile.TemporaryDirectory(prefix="routine-report-") as tmp:
                    publish_report(routine, report, False, title, "Skipped because the routine lock is held.", run_dir=Path(tmp))
            return 0
        base = LOGS / name
        base.mkdir(exist_ok=True)
        stamp = dt.datetime.now().astimezone().strftime("%Y%m%d-%H%M")
        run_dir = base / stamp
        suffix = 1
        while run_dir.exists():
            run_dir = base / f"{stamp}-{suffix}"
            suffix += 1
        run_dir.mkdir()
        status, summary, report = "error", "unknown error", None
        collected = ""
        answer_path = run_dir / "answer.md"
        (run_dir / "agent.log").touch()
        try:
            timeout_seconds = routine["timeout_minutes"] * 60
            candidates: list[dict[str, Any]] = []

            if "size" in routine:
                tiers = load_tiers()
                candidates, skipped = select_candidates(routine["size"], tiers, allow_paid=False)
                if not candidates:
                    status, summary = "skipped", f"Skipped because of quota: {'; '.join(s['reason'] for s in skipped)}"
            else:
                binary = routine["tool"]
                resolved_binary = shutil.which(binary)
                if resolved_binary is None:
                    raise RuntimeError(f"Required binary '{binary}' not found in PATH: {os.environ.get('PATH', '')}")
                candidate = {"tool": routine["tool"], "model": routine["model"]}
                if routine.get("effort"):
                    candidate["effort"] = routine["effort"]
                quota = quota_status(candidate)
                if quota:
                    status, summary = "skipped", f"Skipped because of quota: {quota}"
                else:
                    candidates = [candidate]

            if candidates:
                if routine.get("collect"):
                    collected = collect_data(routine["collect"], routine.get("collect_timeout_minutes", 10) * 60)
                    (run_dir / "collect.txt").write_text(collected, encoding="utf-8")
                open_tasks = Tack.from_env().tasks(project=routine["project"])
                prompt = (ROOT / routine["prompt"]).read_text(encoding="utf-8")
                prompt += format_open_tasks(open_tasks)
                attachment = None
                if collected:
                    if len(collected.encode("utf-8")) < 60_000:
                        prompt += "\n\n# Collected data\n\n" + collected
                    else:
                        attachment = run_dir / "collect.txt"
                        prompt += f"\n\n# Collected data\nRead the attached context file: {run_dir / 'collect.txt'}\n"
                mode = routine.get("mode", "read")
                if mode == "write":
                    prompt += "\n\nFix directly any defect or high-confidence opportunity where you are 100% sure of the solution using available CLI tools (microapps.py pull/push/publish) and workspace tools. Then return the Markdown report and fenced JSON block specified above documenting what you resolved.\n"
                else:
                    prompt += "\n\nReturn the Markdown report and fenced JSON block specified above. Do not edit files or run writing commands.\n"
                (run_dir / "prompt.txt").write_text(prompt, encoding="utf-8")

                proc, chosen, fallback_skipped = launch_with_fallback(
                    candidates,
                    prompt,
                    run_dir,
                    dir=ROOT,
                    mode=mode,
                    attachment=attachment,
                    timeout_seconds=timeout_seconds,
                    check_startup=True,
                    launcher=launch,
                )

                if chosen is None or proc is None:
                    reasons = "; ".join(s["reason"] for s in fallback_skipped) if fallback_skipped else ""
                    if "size" in routine:
                        msg = f"All candidates in tier {routine['size']!r} failed at startup"
                    else:
                        msg = f"Candidate {routine['tool']}:{routine['model']} failed at startup"
                    if reasons:
                        msg += f": {reasons}"
                    raise RuntimeError(msg)

                if proc.returncode:
                    raise RuntimeError(f"agent exited {proc.returncode}; log: {(run_dir / 'agent.log').read_text(encoding='utf-8')[-1200:]}")

                answer = answer_path.read_text(encoding="utf-8")
                try:
                    report = parse_report(answer)
                except ValueError as exc:
                    raise ValueError(f"{exc}; raw tail: {answer[-1500:]}") from exc
                status, summary = report["status"], report["summary"]
                report["markdown"] = agent_markdown(answer)
        except (OSError, RuntimeError, ValueError, TackError, ApiError, ConfigError, subprocess.TimeoutExpired) as exc:
            summary = str(exc)[:1800]
        write_status(run_dir, status, summary)
        if report is None:
            tail = ""
            for path in (run_dir / "agent.log", answer_path, run_dir / "collect.txt"):
                if path.exists():
                    tail += f"\n\n--- {path.name} tail ---\n{path.read_text(encoding='utf-8', errors='replace')[-4000:]}"
            report = {"status": status, "summary": summary, "findings": []}
            body = f"{status.capitalize()}: {summary}{tail}"
        else:
            body = report_body(report.pop("markdown", ""), collected, report.get("notify"))
        try:
            lines = publish_report(routine, report, dry_run, title, body, status, run_dir)
            for line in lines:
                print(("DRY RUN " if dry_run else "POSTED ") + line)
        except (OSError, RuntimeError, ValueError, TackError, ApiError, ConfigError, json.JSONDecodeError) as exc:
            print(f"{name}: reporting error: {exc}", file=sys.stderr)
            return 1
        print(f"{name}: {status}: {summary} ({run_dir})")
        return 0 if status in {"ok", "issues", "skipped"} else 1


def render_units(routine: dict[str, Any], root: Path = ROOT) -> tuple[str, str]:
    name = routine["name"]
    path = os.environ.get("PATH", "")
    home = os.environ.get("HOME", str(Path.home()))
    service = (f"[Unit]\nDescription=Devetty routine {name}\n\n[Service]\nType=oneshot\n"
        f"Environment=PATH={path}\nEnvironment=HOME={home}\n"
        f"WorkingDirectory={root}\nExecStart=/usr/bin/python3 {root}/tools/routines.py run {name}\n"
        f"StandardOutput=append:{root}/logs/routines/{name}.log\n"
        f"StandardError=append:{root}/logs/routines/{name}.log\n")
    timer = (f"[Unit]\nDescription=Devetty routine {name} timer\n\n[Timer]\n"
        f"OnCalendar={routine['schedule']}\nPersistent=true\nUnit=devetty-routine-{name}.service\n\n"
        "[Install]\nWantedBy=timers.target\n")
    return service, timer


def manage_units(routines: list[dict[str, Any]], uninstall: bool = False) -> None:
    unit_dir = Path.home() / ".config/systemd/user"
    unit_dir.mkdir(parents=True, exist_ok=True)
    desired = {r["name"]: r for r in routines if r["enabled"] and not uninstall}
    existing = {p.name.removeprefix("devetty-routine-").rsplit(".", 1)[0]
                for ext in ("timer", "service") for p in unit_dir.glob(f"devetty-routine-*.{ext}")}
    LOGS.mkdir(parents=True, exist_ok=True)
    for name in sorted(existing - desired.keys()):
        subprocess.run(["systemctl", "--user", "disable", "--now", f"devetty-routine-{name}.timer"], check=False)
        for ext in ("service", "timer"):
            (unit_dir / f"devetty-routine-{name}.{ext}").unlink(missing_ok=True)
    for name, routine in desired.items():
        service, timer = render_units(routine)
        (unit_dir / f"devetty-routine-{name}.service").write_text(service, encoding="utf-8")
        (unit_dir / f"devetty-routine-{name}.timer").write_text(timer, encoding="utf-8")
    subprocess.run(["systemctl", "--user", "daemon-reload"], check=True)
    for name in desired:
        subprocess.run(["systemctl", "--user", "enable", "--now", f"devetty-routine-{name}.timer"], check=True)


def list_routines(routines: list[dict[str, Any]]) -> None:
    for routine in routines:
        base = LOGS / routine["name"]
        records = sorted(base.glob("*/status.json"), reverse=True) if base.exists() else []
        last = json.loads(records[0].read_text(encoding="utf-8")) if records else {}
        desc = f"size={routine['size']}" if "size" in routine else f"tool={routine.get('tool')} model={routine.get('model')}"
        print(f"{routine['name']:<16} {'on' if routine['enabled'] else 'off':<3} {desc}  "
              f"{routine['schedule']}  {last.get('time', '-')}  {last.get('status', '-')}")


def main() -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    sub = parser.add_subparsers(dest="command", required=True)
    sub.add_parser("list")
    run_parser = sub.add_parser("run")
    run_parser.add_argument("name")
    run_parser.add_argument("--dry-run", action="store_true")
    sub.add_parser("install")
    sub.add_parser("uninstall")
    args = parser.parse_args()
    try:
        routines = load_config()
        if args.command == "list":
            list_routines(routines)
        elif args.command == "run":
            routine = next((r for r in routines if r["name"] == args.name), None)
            if routine is None:
                parser.error(f"unknown routine: {args.name}")
            return run(routine, args.dry_run)
        else:
            manage_units(routines, uninstall=args.command == "uninstall")
    except (OSError, ValueError, json.JSONDecodeError, subprocess.CalledProcessError) as exc:
        print(f"routines: {exc}", file=sys.stderr)
        return 1
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
