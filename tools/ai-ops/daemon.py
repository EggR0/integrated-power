"""Low-frequency, read-only session monitor with durable review queue."""
import argparse
import ctypes
import hashlib
import json
import os
import sys
import time
import threading
from datetime import datetime, timezone
from pathlib import Path

from parsers import load_antigravity_reader, merge_antigravity_runs, parse_antigravity_session, parse_codex, parse_hermes_db
from qwen_judge import judge
from writer import append_destination_once, atomic_json

BASE = Path(__file__).resolve().parent
CONFIG = BASE / "config.json"
BASELINE_LOOKBACK_SECONDS = 150
DEFAULT_RESULT_IDLE_SECONDS = 1800


def should_finalize(record, already_finalized, idle_threshold=DEFAULT_RESULT_IDLE_SECONDS):
    broker_status = record.get("broker_status")
    if broker_status and broker_status not in ("completed", "failed", "cancelled"):
        return False
    if record.get("broker_in_flight"):
        return False
    terminal = record.get("broker_terminal") or record.get("native_terminal")
    terminal_age = record.get("terminal_age_seconds")
    if record.get("active_turn_id") or record.get("broker_in_flight") or record.get("broker_status") not in (None, "completed", "failed", "cancelled"):
        return False
    return bool(terminal and terminal.get("id") and terminal.get("at") and not already_finalized
                and terminal_age is not None and float(terminal_age) >= idle_threshold)


def _now():
    return datetime.now(timezone.utc).timestamp()


def _parse_time(value):
    if not value:
        return None
    if isinstance(value, (int, float)):
        return float(value)
    try:
        return datetime.fromisoformat(str(value).replace("Z", "+00:00")).timestamp()
    except (TypeError, ValueError):
        return None


def _expand(value):
    return Path(os.path.expandvars(str(value))).expanduser()


class Monitor:
    def __init__(self, config_path=CONFIG, judge_fn=judge, one_shot=False):
        self.config_path = Path(config_path)
        self.config = json.loads(self.config_path.read_text(encoding="utf-8"))
        self.result_idle_seconds = max(0, int(self.config.get("result_idle_seconds", DEFAULT_RESULT_IDLE_SECONDS)))
        self.state_root = _expand(self.config["state_dir"])
        self.state_root.mkdir(parents=True, exist_ok=True)
        self._log_file = (self.state_root / "monitor.log").open("a", encoding="utf-8", buffering=1)
        sys.stdout = self._log_file
        sys.stderr = self._log_file
        os.environ["AI_OPS_STATE"] = str(self.state_root)
        os.environ["AI_OPS_REPO_ROOT"] = str(_expand(self.config.get("repo_root", BASE.parents[1])))
        reader_root = _expand(self.config.get("asset_root") or os.environ["AI_OPS_REPO_ROOT"])
        self.antigravity_reader = load_antigravity_reader(reader_root)
        os.environ["AI_OPS_CONFIG"] = str(self.config_path.resolve())
        scripts_root = self.config.get("local_scripts_root")
        if scripts_root:
            os.environ["AI_OPS_SCRIPTS_ROOT"] = str(_expand(scripts_root))
        endpoint = self.config.get("local_model_endpoint")
        if endpoint:
            os.environ["AI_OPS_ENDPOINT"] = str(endpoint)
        self.state_path = self.state_root / "processed_sessions.json"
        self.queue_path = self.state_root / "pending_queue.jsonl"
        self.processed = self._read_state()
        self.judge_fn = judge_fn
        self.one_shot = one_shot
        self.startup = _now()
        self.file_signatures = {}
        self.latest_runs = {}
        self.antigravity_runs_by_store = {}
        self.hermes_signature = None
        self.managed_terminal_signature = None
        self.managed_terminals = {}
        self.queue_retry_after = 0.0
        self.queue_thread = None
        self.queue_lock = threading.Lock()
        self.processing_reviews = set()
        self.cutoff = self.processed.setdefault("installed_at", self.startup)
        self.known_ids = set(self.processed.get("sessions", {}))

    def _read_state(self):
        try:
            return json.loads(self.state_path.read_text(encoding="utf-8"))
        except (OSError, ValueError):
            return {"sessions": {}, "destinations": {}}

    def scan(self):
        found = {}
        codex = _expand(self.config["codex_sessions"])
        for codex_root in (codex, _expand(self.config.get("codex_archived_sessions", ""))):
            if codex_root.exists():
                for path in codex_root.rglob("*.jsonl"):
                    run = self._changed(path, lambda p=path: parse_codex(p))
                    if run:
                        self.latest_runs[run["session_id"]] = run
        for store in self.config["antigravity_stores"]:
            root = _expand(store["path"])
            if not root.exists():
                continue
            transcript_by_id = {
                path.parents[2].name: path
                for path in root.glob("brain/*/.system_generated/logs/transcript.jsonl")
            }
            conversation_dir = root / "conversations"
            database_by_id = {path.stem: path for path in conversation_dir.glob("*.db")} if conversation_dir.exists() else {}
            for native_id in sorted(set(transcript_by_id) | set(database_by_id)):
                transcript = transcript_by_id.get(native_id)
                database = database_by_id.get(native_id)
                signature = self._antigravity_signature(transcript, database)
                key = f"antigravity:{root.resolve()}:{native_id}"
                if self.file_signatures.get(key) == signature:
                    continue
                source_mtime = max((item[1] for item in signature if item[1] is not None), default=0) / 1e9
                if key not in self.file_signatures and source_mtime and source_mtime < self.cutoff - BASELINE_LOOKBACK_SECONDS:
                    continue
                try:
                    run = parse_antigravity_session(native_id, store["tool"], database, transcript, reader=self.antigravity_reader)
                except Exception as exc:
                    print(f"Antigravity read remains retryable ({type(exc).__name__}).", file=sys.stderr)
                    continue
                retry_source = run.pop("source_read_retry", False)
                run["source_incomplete"] = retry_source
                # A transiently unread constituent remains eligible for retry.
                if not retry_source:
                    self.file_signatures[key] = signature
                run["source_mtime"] = source_mtime
                source = run.get("source")
                label = store["tool"]
                if source == "22":
                    run["tool"], run["source_priority"] = "Antigravity IDE", 3
                elif source == "17":
                    run["tool"], run["source_priority"] = "agy CLI", 2
                elif label == "Antigravity IDE":
                    run["source_priority"] = 3
                elif label == "agy CLI":
                    run["source_priority"] = 2
                else:
                    run["source_priority"] = 1
                if run.get("step_count") or run.get("turns") or run.get("errors") or retry_source:
                    sid = run["session_id"]
                    self.antigravity_runs_by_store[key] = run
                    combined = None
                    for alias in self.antigravity_runs_by_store.values():
                        if alias["session_id"] == sid:
                            combined = merge_antigravity_runs(combined, alias)
                    if combined:
                        self.latest_runs[sid] = combined
        hermes = _expand(self.config["hermes_db"])
        if hermes.is_file():
            signature = []
            for marker in (hermes, hermes.with_name(hermes.name + "-wal")):
                try:
                    stat = marker.stat()
                    signature.append((stat.st_mtime_ns, stat.st_size))
                except OSError:
                    signature.append(None)
            if signature != self.hermes_signature:
                self.hermes_signature = signature
                try:
                    for run in parse_hermes_db(hermes, since=self.cutoff):
                        self.latest_runs[run["session_id"]] = run
                except Exception as exc:
                    print(f"Hermes read unavailable: {exc}", file=sys.stderr)
        self._apply_managed_terminals()
        return dict(self.latest_runs)

    def _changed(self, path, parser):
        try:
            st = path.stat()
            sig = (st.st_mtime_ns, st.st_size)
        except OSError:
            return None
        key = str(path.resolve())
        if self.file_signatures.get(key) == sig:
            return None
        if key not in self.file_signatures and st.st_mtime < self.cutoff - BASELINE_LOOKBACK_SECONDS:
            return None
        try:
            run = parser()
            run["source_mtime"] = st.st_mtime
            self.file_signatures[key] = sig
            return run
        except Exception as exc:
            print(f"Session read remains retryable ({type(exc).__name__}).", file=sys.stderr)
            return None

    def _antigravity_signature(self, transcript, database):
        signature = []
        for kind, path in (("transcript", transcript), ("database", database),
                           ("wal", Path(str(database) + "-wal") if database else None)):
            try:
                stat = path.stat() if path else None
                signature.append((kind, stat.st_mtime_ns, stat.st_size) if stat else (kind, None, None))
            except OSError:
                signature.append((kind, None, None))
        return tuple(signature)

    def _apply_managed_terminals(self):
        terminal_path = self.state_root / "managed_terminals.jsonl"
        try:
            stat = terminal_path.stat()
            signature = (stat.st_mtime_ns, stat.st_size)
        except OSError:
            signature = None
        if signature != self.managed_terminal_signature:
            try:
                text = terminal_path.read_text(encoding="utf-8") if signature else ""
                updated = {}
                for line in text.splitlines():
                    try:
                        item = json.loads(line)
                    except (ValueError, TypeError):
                        continue
                    if not isinstance(item, dict) or not all(item.get(key) for key in ("provider", "native_id", "status")):
                        continue
                    key = f"{item['provider']}:{item['native_id']}"
                    previous = updated.get(key)
                    if not previous or str(item.get("updated_at") or "") >= str(previous.get("updated_at") or ""):
                        updated[key] = item
                self.managed_terminals = updated
                self.managed_terminal_signature = signature
            except OSError:
                return
        for run in self.latest_runs.values():
            run.pop("broker_status", None)
            run.pop("broker_terminal", None)
            key = f"{self._provider_for_tool(run.get('tool'))}:{run.get('native_id')}"
            event = self.managed_terminals.get(key)
            if not event:
                continue
            status = str(event.get("status") or "")
            run["broker_task_id"] = event.get("task_id")
            run["broker_status"] = status
            run["broker_in_flight"] = bool(event.get("in_flight"))
            if status in ("completed", "failed", "cancelled") and not event.get("in_flight") and event.get("terminal_id") and event.get("terminal_at"):
                native_activity = _parse_time(run.get("last_activity_at"))
                broker_terminal_at = _parse_time(event.get("terminal_at"))
                if native_activity is None or broker_terminal_at is None or native_activity <= broker_terminal_at:
                    run["broker_terminal"] = {"id": event["terminal_id"], "at": event["terminal_at"], "reason": status}
                else:
                    run["broker_status"] = "native_reopened"

    def _source_timestamp(self, run):
        return _parse_time(run.get("last_activity_at")) or _parse_time(run.get("started_at")) or 0

    def _project_rules(self, run):
        directory = run.get("project_dir")
        if not directory:
            return []
        root = _expand(directory)
        result = []
        for rel in ("AGENTS.md", "Docs/AGENTS.md", "Docs/README.md", "Docs/RULES.md", "Docs/AI_WORKLOG.md"):
            candidate = root / rel
            try:
                if candidate.is_file():
                    result.append({"path": str(candidate), "content": candidate.read_text(encoding="utf-8", errors="replace")[:12000]})
            except OSError:
                continue
        return result

    def _queue(self, run, phase):
        record = dict(run)
        record["turns"] = run.get("turns", [])[:3]
        prompts = run.get("prompts", [])
        record["prompts"] = prompts[:3] + (prompts[-3:] if len(prompts) > 3 else [])
        record["responses"] = run.get("responses", [])[-4:]
        record["tool_calls"] = run.get("tool_calls", [])[-12:]
        record["errors"] = run.get("errors", [])[-20:]
        record["prompts"] = [str(x)[:6000] for x in record["prompts"]]
        record["responses"] = [str(x)[:4000] for x in record["responses"]]
        record["tool_calls"] = [{"step_index": x.get("step_index"), "name": str(x.get("name") or "")[:200],
                                 "arguments": str(x.get("arguments") or "")[:1000],
                                 "output": str(x.get("output") or "")[:2000],
                                 "auxiliary_output": str(x.get("auxiliary_output") or "")[:1000]}
                                for x in record["tool_calls"]]
        record["errors"] = [str(x)[:1200] for x in record["errors"]]
        broker_status = run.get("broker_status")
        terminal = None if (broker_status and broker_status not in ("completed", "failed", "cancelled")) or run.get("broker_in_flight") or run.get("active_turn_id") else (run.get("broker_terminal") or run.get("native_terminal"))
        record["terminal_id"] = run.get("terminal_id") or (terminal.get("id") if terminal else None)
        item = {"id": f"{run['session_id']}:{phase}", "phase": phase, "record": record}
        # Queue is append-only. Check existing ids before appending to survive restart.
        with self.queue_lock:
            return self._append_queue_locked(item)

    def _append_queue_locked(self, item):
        marker = self._completion_marker_path(item)
        if marker.exists():
            return True
        lines = self._read_queue_lines()
        for index, line in enumerate(lines):
            try:
                existing = json.loads(line)
                if existing.get("id") != item["id"]:
                    continue
                if existing.get("record", {}).get("terminal_id") == item.get("record", {}).get("terminal_id"):
                    return True
                if self._attempt_token(item) in self.processing_reviews:
                    return False
                lines[index] = json.dumps(item, ensure_ascii=False)
                self._write_queue_locked(lines)
                return True
            except (ValueError, UnicodeError, AttributeError):
                pass
        # Atomic full-file rewrite keeps a torn prior tail separate from this
        # complete JSONL record and makes producer append crash-safe.
        self._write_queue_locked(lines + [json.dumps(item, ensure_ascii=False)])
        return True

    def _attempt_suffix(self, item):
        terminal_id = item.get("record", {}).get("terminal_id") if item.get("phase") == "finished" else None
        return f"-{hashlib.sha256(str(terminal_id).encode()).hexdigest()[:12]}" if terminal_id else ""

    def _attempt_token(self, item):
        terminal_id = item.get("record", {}).get("terminal_id") if item.get("phase") == "finished" else None
        return item["id"] + (":" + str(terminal_id) if terminal_id else "")

    def _completion_marker_path(self, item):
        return self.state_root / "completed" / (hashlib.sha256(self._attempt_token(item).encode()).hexdigest() + ".json")

    def _result_path(self, item):
        sid = item["record"]["session_id"]
        return self.state_root / "results" / f"{sid}-{item['phase']}{self._attempt_suffix(item)}.json"

    def _cancel_unstarted_finished(self, session_id, terminal_id):
        queue_id = f"{session_id}:finished"
        with self.queue_lock:
            retained = []
            for line in self._read_queue_lines():
                try:
                    item = json.loads(line)
                except (ValueError, UnicodeError):
                    retained.append(line)
                    continue
                if item.get("id") == queue_id and item.get("record", {}).get("terminal_id") == terminal_id:
                    if self._attempt_token(item) in self.processing_reviews:
                        retained.append(line)
                        continue
                    result_path = self._result_path(item)
                    result_path.unlink(missing_ok=True)
                    continue
                retained.append(line)
            self._write_queue_locked(retained)

    def _current_terminal_id(self, session_id):
        return self.processed.get("sessions", {}).get(session_id, {}).get("terminal_id")

    def _read_queue_lines(self):
        try:
            content = self.queue_path.read_text(encoding="utf-8", errors="surrogateescape")
        except FileNotFoundError:
            return []
        lines = content.split("\n")
        if lines and lines[-1] == "":
            lines.pop()
        return lines

    def _enqueue_due(self, found):
        for sid, run in found.items():
            if run.get("source_incomplete"):
                continue
            prior = self.processed["sessions"].get(sid)
            observed = self._source_timestamp(run)
            # One-time install baseline: don't consume all historical sessions.
            # Keep only genuinely active sessions for supervised finalization.
            source_mtime = float(run.get("source_mtime") or 0)
            if prior is None and sid not in self.known_ids:
                if (observed and self.cutoff - observed <= BASELINE_LOOKBACK_SECONDS) or (not observed and source_mtime >= self.cutoff):
                    prior = {"seen_at": self.startup, "prompt_count": 0, "compliance_queued": False, "final_queued": False}
                    self.processed["sessions"][sid] = prior
                else:
                    self.processed["sessions"][sid] = {"baseline": True, "prompt_count": len(run["turns"]), "last_activity": observed}
                    continue
            if prior and prior.get("baseline"):
                if (observed or source_mtime) > self.cutoff:
                    prior["baseline"] = False
                    prior["compliance_queued"] = prior.get("prompt_count", 0) >= 3
                    prior["final_queued"] = False
                else:
                    continue
            if prior is None:
                continue
            broker_status = run.get("broker_status")
            terminal = None if (broker_status and broker_status not in ("completed", "failed", "cancelled")) or run.get("broker_in_flight") or run.get("active_turn_id") else (run.get("broker_terminal") or run.get("native_terminal"))
            terminal_id = terminal.get("id") if terminal else None
            previous_terminal_id = prior.get("terminal_id")
            if terminal_id != previous_terminal_id:
                if previous_terminal_id and prior.get("final_queued"):
                    self._cancel_unstarted_finished(sid, previous_terminal_id)
                prior["final_queued"] = False
                prior["terminal_id"] = terminal_id
            prior.update({
                "session_id": sid,
                "native_id": run.get("native_id"),
                "provider": self._provider_for_tool(run.get("tool")),
                "tool": run.get("tool"),
                "model": run.get("model"),
                "project_dir": run.get("project_dir"),
                "started_at": run.get("started_at"),
                "last_activity_at": run.get("last_activity_at"),
                "terminal_id": terminal_id,
                "terminal_at": terminal.get("at") if terminal else None,
                "terminal_reason": terminal.get("reason") if terminal else None,
                "active_turn_id": run.get("active_turn_id"),
            })
            count = len(run["turns"])
            if count >= 3 and not prior.get("compliance_queued"):
                run["project_rules"] = self._project_rules(run)
                early = dict(run)
                early["turns"] = run["turns"][:3]
                early["prompts"] = run["prompts"][:3]
                if self._queue(early, "compliance"):
                    prior["compliance_queued"] = True
            prior["prompt_count"] = max(count, prior.get("prompt_count", 0))
            if run.get("tool", "").startswith("Antigravity") or run.get("tool") == "agy CLI":
                activity = observed or source_mtime
            else:
                activity = max(observed, source_mtime) if source_mtime else observed
            idle = max(0, _now() - (activity or _now()))
            run["idle_seconds"] = idle
            terminal_epoch = _parse_time(terminal.get("at")) if terminal else None
            terminal_age = max(0, _now() - terminal_epoch) if terminal_epoch is not None else None
            run["terminal_age_seconds"] = terminal_age
            if not terminal:
                prior["review_status"] = "termination_unconfirmed"
            elif not terminal.get("at"):
                prior["review_status"] = "terminal_time_unknown"
            elif prior.get("reviewed_terminal_id") == terminal_id:
                prior["review_status"] = "reviewed"
            else:
                prior["review_status"] = "review_pending" if prior.get("final_queued") else "waiting_terminal_grace"
            if should_finalize(run, prior.get("final_queued", False), self.result_idle_seconds):
                if self._queue(run, "finished"):
                    prior["final_queued"] = True
                    prior["review_status"] = "review_pending"
            if terminal_id and prior.get("final_queued"):
                finished_item = {"id": f"{sid}:finished", "phase": "finished", "record": {"session_id": sid, "terminal_id": terminal_id}}
                if self._completion_marker_path(finished_item).exists():
                    prior["review_status"] = "reviewed"
                    prior["reviewed_terminal_id"] = terminal_id
            prior["last_activity"] = observed
        atomic_json(self.state_path, self.processed)

    def _provider_for_tool(self, tool):
        if tool == "Codex Desktop":
            return "openai.codex.app"
        if tool == "Hermes":
            return "hermes"
        if tool in ("Antigravity 2.0", "Antigravity IDE", "agy CLI"):
            return "google.antigravity.ide"
        return "unknown"

    def _deliver(self, item, judgment):
        run = item["record"]
        sid = run["session_id"]
        output = {"session_id": sid, **judgment}
        if item["phase"] == "compliance":
            if judgment.get("has_mistake") or judgment.get("violations"):
                self._notify("AI project rule warning", judgment.get("prevention") or judgment.get("mistake") or "Review the project instructions.")
            return
        if not judgment.get("should_save"):
            return
        date = judgment.get("review_date") or datetime.now().date().isoformat()
        worker_model = run.get("model")
        model = worker_model if isinstance(worker_model, str) else None
        safe = "".join(ch if ch.isalnum() or ch in "._-" else "_" for ch in (model or "unknown-model"))[:100]
        project = run.get("project_dir") or "unknown project"
        task = judgment.get("task_type") or "general"
        terminal_id = item.get("record", {}).get("terminal_id") or "terminal-unavailable"
        destination_id = f"{sid}:{terminal_id}"
        if judgment.get("has_mistake") and model:
            target = _expand(self.config["obsidian_models"]) / f"{safe}.md"
            if not target.exists():
                target.parent.mkdir(parents=True, exist_ok=True)
                target.write_text("| Date | Tool | Project | Task | Mistake | Prevention |\n|---|---|---|---|---|---|\n", encoding="utf-8")
            cells = [date, run.get("tool"), project, task, judgment.get("mistake", ""), judgment.get("prevention", "")]
            note = "| " + " | ".join(str(x).replace("|", "\\|").replace("\n", " ") for x in cells) + " |"
            append_destination_once(target, destination_id + ":model", note, self.state_root / "destination_markers")
        knowledge = judgment.get("knowledge") or []
        if knowledge:
            note = "\n".join(f"- {str(line)[:500]}" for line in knowledge[:3])
            append_destination_once(_expand(self.config["obsidian_knowledge"]) / f"{date}.md", destination_id + ":knowledge", note, self.state_root / "destination_markers")
        if judgment.get("project_doc_note") and project != "unknown project":
            root = _expand(project)
            if root.drive.lower() != "d:":
                return
            docs = root / "Docs"
            if root.is_dir():
                docs.mkdir(exist_ok=True)
                target = docs / "AI_WORKLOG.md"
                note = f"- {date} · {run.get('tool')} · {task}: {judgment['project_doc_note']}"
                append_destination_once(target, destination_id + ":project", note, self.state_root / "destination_markers")

    def _notify(self, title, message):
        script = "$ErrorActionPreference='SilentlyContinue'; Add-Type -AssemblyName System.Runtime.WindowsRuntime; $null=[Windows.UI.Notifications.ToastNotificationManager,Windows.UI.Notifications,ContentType=WindowsRuntime]; $xml=New-Object Windows.Data.Xml.Dom.XmlDocument; $xml.LoadXml('<toast><visual><binding template=\"ToastGeneric\"><text>'+[System.Security.SecurityElement]::Escape($env:AI_OPS_TOAST_TITLE)+'</text><text>'+[System.Security.SecurityElement]::Escape($env:AI_OPS_TOAST_BODY)+'</text></binding></visual></toast>'); [Windows.UI.Notifications.ToastNotificationManager]::CreateToastNotifier('{1AC14E77-02E7-4E5D-B744-2EB1AE5198B7}\\WindowsPowerShell\\v1.0\\powershell.exe').Show([Windows.UI.Notifications.ToastNotification]::new($xml))"
        env = dict(os.environ, AI_OPS_TOAST_TITLE=title[:80], AI_OPS_TOAST_BODY=message[:300])
        try:
            subprocess = __import__("subprocess")
            subprocess.Popen(["powershell.exe", "-NoProfile", "-WindowStyle", "Hidden", "-Command", script], env=env,
                             stdin=subprocess.DEVNULL, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL,
                             creationflags=getattr(subprocess, "CREATE_NO_WINDOW", 0))
        except OSError:
            pass

    def drain_queue(self):
        if not self.queue_lock.acquire(blocking=False):
            return
        try:
            lines = self._read_queue_lines()
        finally:
            self.queue_lock.release()
        completed_attempts = set()
        for line in lines:
            if not line.strip():
                continue
            try:
                item = json.loads(line)
                attempt = self._attempt_token(item)
                marker = self._completion_marker_path(item)
                if marker.exists():
                    completed_attempts.add(attempt)
                    continue
                result_path = self._result_path(item)
                session_id = item["record"]["session_id"]
                expected_terminal = item.get("record", {}).get("terminal_id")
                if item.get("phase") == "finished" and not expected_terminal:
                    # Legacy idle-only rows have no terminal identity. Keep them
                    # visible for inspection, but do not silently audit/rebase them.
                    continue
                if item.get("phase") == "finished" and self._current_terminal_id(session_id) != expected_terminal:
                    result_path.unlink(missing_ok=True)
                    completed_attempts.add(attempt)
                    continue
                with self.queue_lock:
                    current_lines = self._read_queue_lines()
                    still_pending = False
                    for current_line in current_lines:
                        try:
                            current_item = json.loads(current_line)
                        except (ValueError, UnicodeError):
                            continue
                        if self._attempt_token(current_item) == attempt:
                            still_pending = True
                            break
                    if not still_pending or attempt in self.processing_reviews:
                        continue
                    if item.get("phase") == "finished" and not expected_terminal:
                        continue
                    if item.get("phase") == "finished" and self._current_terminal_id(session_id) != expected_terminal:
                        completed_attempts.add(attempt)
                        continue
                    self.processing_reviews.add(attempt)
                try:
                    cached_verdict = True
                    try:
                        judgment = json.loads(result_path.read_text(encoding="utf-8"))
                    except (OSError, ValueError):
                        judgment = self.judge_fn(item["record"], item["phase"])
                        cached_verdict = False
                    # Freeze the destination date before the first note write. Older
                    # cached verdicts gain it on first resume without a new model call.
                    if not judgment.get("review_date"):
                        if cached_verdict and result_path.exists():
                            review_date = datetime.fromtimestamp(result_path.stat().st_mtime).date().isoformat()
                        else:
                            review_date = datetime.now().date().isoformat()
                        judgment["review_date"] = review_date
                    atomic_json(result_path, judgment)
                    if item.get("phase") == "finished" and self._current_terminal_id(session_id) != expected_terminal:
                        result_path.unlink(missing_ok=True)
                        completed_attempts.add(attempt)
                        continue
                    self._deliver(item, judgment)
                    atomic_json(marker, {"id": item["id"], "terminal_id": expected_terminal, "done_at": datetime.now(timezone.utc).isoformat()})
                    completed_attempts.add(attempt)
                finally:
                    with self.queue_lock:
                        self.processing_reviews.discard(attempt)
            except Exception as exc:
                print(f"Review remains pending ({type(exc).__name__}); endpoint unset or unavailable.", file=sys.stderr)
                self.queue_retry_after = time.monotonic() + 60
        if completed_attempts:
            with self.queue_lock:
                current = self._read_queue_lines()
                remaining = []
                for line in current:
                    try:
                        queued_item = json.loads(line)
                        attempt = self._attempt_token(queued_item)
                    except (ValueError, AttributeError, UnicodeError):
                        attempt = None
                    if attempt not in completed_attempts:
                        remaining.append(line)
                self._write_queue_locked(remaining)

    def _write_queue_locked(self, lines):
        tmp = self.queue_path.with_suffix(".tmp")
        with tmp.open("w", encoding="utf-8", errors="surrogateescape", newline="\n") as out:
            out.write("\n".join(lines) + ("\n" if lines else ""))
            out.flush()
            os.fsync(out.fileno())
        os.replace(tmp, self.queue_path)

    def run(self):
        while True:
            self._enqueue_due(self.scan())
            if time.monotonic() >= self.queue_retry_after and (self.queue_thread is None or not self.queue_thread.is_alive()):
                self.queue_thread = threading.Thread(target=self.drain_queue, daemon=True)
                self.queue_thread.start()
            if self.one_shot:
                if self.queue_thread:
                    self.queue_thread.join()
                return
            time.sleep(max(2, int(self.config.get("poll_seconds", 15))))


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("--config", default=str(CONFIG))
    parser.add_argument("--once", action="store_true")
    args = parser.parse_args()
    kernel = ctypes.windll.kernel32
    handle = kernel.CreateMutexW(None, True, "Local\\AIOpsSessionMonitor")
    if not handle or kernel.GetLastError() == 183:
        return
    try:
        Monitor(args.config, one_shot=args.once).run()
    finally:
        kernel.ReleaseMutex(handle)
        kernel.CloseHandle(handle)


if __name__ == "__main__":
    main()
