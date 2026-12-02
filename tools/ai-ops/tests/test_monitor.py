import json
import sqlite3
import tempfile
import unittest
from unittest.mock import patch
from pathlib import Path
from types import SimpleNamespace

from parsers import (load_antigravity_reader, merge_antigravity_runs, parse_antigravity_session,
                     parse_antigravity_transcript, parse_codex, parse_hermes_db, stable_session_id)
from daemon import Monitor, should_finalize
from writer import append_destination_once
import qwen_judge


def local_tempdir():
    base = Path(__file__).resolve().parents[3] / "tmp" / "ai-ops-tests"
    base.mkdir(parents=True, exist_ok=True)
    return tempfile.TemporaryDirectory(dir=str(base))


class ParserTests(unittest.TestCase):
    def test_codex_extracts_user_turn_model_tool_and_error(self):
        with local_tempdir() as tmp:
            source = Path(tmp) / "session.jsonl"
            rows = [
                {"type": "session_meta", "payload": {"id": "abc", "timestamp": "2026-11-30T00:00:00Z", "cwd": "D:/work/x", "originator": "Codex Desktop"}},
                {"type": "turn_context", "payload": {"model": "gpt-5.1", "turn_id": "t1"}},
                {"type": "response_item", "payload": {"type": "message", "role": "user", "content": "Please fix the API"}},
                {"type": "response_item", "payload": {"type": "function_call", "name": "shell", "arguments": "{\"command\":\"npm test\"}"}},
                {"type": "event_msg", "payload": {"type": "turn_aborted", "reason": "cancelled"}},
            ]
            source.write_text("\n".join(json.dumps(row) for row in rows), encoding="utf-8")
            run = parse_codex(source)
        self.assertEqual(run["tool"], "Codex Desktop")
        self.assertEqual(run["model"], "gpt-5.1")
        self.assertEqual(len(run["turns"]), 1)
        self.assertTrue(run["errors"])
        self.assertEqual(run["project_dir"], "D:/work/x")
        self.assertEqual(run["native_terminal"]["reason"], "aborted")


    def test_codex_terminal_is_cleared_by_a_later_task_start(self):
        with local_tempdir() as tmp:
            source = Path(tmp) / "session.jsonl"
            rows = [
                {"type": "session_meta", "payload": {"id": "abc"}},
                {"type": "event_msg", "timestamp": "2026-12-01T00:00:00Z", "payload": {"type": "task_started", "turn_id": "turn-1"}},
                {"type": "event_msg", "timestamp": "2026-12-01T00:01:00Z", "payload": {"type": "task_complete", "turn_id": "turn-1"}},
            ]
            source.write_text("\n".join(json.dumps(row) for row in rows), encoding="utf-8")
            completed = parse_codex(source)
            rows.append({"type": "event_msg", "timestamp": "2026-12-01T00:02:00Z", "payload": {"type": "task_started", "turn_id": "turn-2"}})
            source.write_text("\n".join(json.dumps(row) for row in rows), encoding="utf-8")
            reopened = parse_codex(source)
        self.assertEqual(completed["native_terminal"]["turn_id"], "turn-1")
        self.assertIsNone(reopened["native_terminal"])
        self.assertEqual(reopened["active_turn_id"], "turn-2")

    def test_antigravity_step_model_and_tool_calls(self):
        with local_tempdir() as tmp:
            source = Path(tmp) / "transcript.jsonl"
            source.write_text("\n".join([
                json.dumps({"created_at": "2026-11-30T01:00:00Z", "status": "completed", "model": "gemini-4-neon-high", "content": "User: implement parser\nAssistant: done", "tool_calls": [{"name": "read_file"}]}),
                json.dumps({"created_at": "2026-11-30T01:01:00Z", "status": "failed", "error": "tool timeout"}),
            ]), encoding="utf-8")
            run = parse_antigravity_transcript(source, "Antigravity IDE", "D:/repo")
        self.assertEqual(run["model"], "gemini-4-neon-high")
        self.assertEqual(len(run["turns"]), 1)
        self.assertEqual(run["project_dir"], "D:/repo")
        self.assertTrue(run["errors"])

    def test_hermes_reads_native_sqlite_readonly_shape(self):
        with local_tempdir() as tmp:
            db = Path(tmp) / "state.db"
            conn = sqlite3.connect(db)
            conn.executescript("CREATE TABLE sessions(id TEXT,source TEXT,model TEXT,cwd TEXT,started_at TEXT,ended_at TEXT,end_reason TEXT,last_activity_at TEXT); CREATE TABLE messages(id INTEGER,session_id TEXT,role TEXT,content TEXT,tool_name TEXT,timestamp TEXT); INSERT INTO sessions VALUES('s1','hermes','qwen3.8:27b','D:/repo','2026-11-30T00:00:00Z','2026-11-30T00:02:00Z','completed','2026-11-30T00:01:00Z'); INSERT INTO messages VALUES(1,'s1','user','Do the task',NULL,'2026-11-30T00:00:00Z'); INSERT INTO messages VALUES(2,'s1','tool','ok','shell','2026-11-30T00:00:30Z');")
            conn.close()
            runs = parse_hermes_db(db)
        self.assertEqual(len(runs), 1)
        self.assertEqual(runs[0]["model"], "qwen3.8:27b")
        self.assertEqual(len(runs[0]["turns"]), 1)
        self.assertEqual(runs[0]["native_terminal"]["reason"], "completed")

    def test_session_ids_are_stable_across_overlapping_roots(self):
        self.assertEqual(stable_session_id("antigravity", "conversation-1"), stable_session_id("antigravity", "conversation-1"))


class QwenJudgeTests(unittest.TestCase):
    def test_endpoint_normalizes_v1_and_rejects_unsafe_components(self):
        self.assertEqual(qwen_judge.normalize_endpoint("http://192.168.0.29:18082/v1/"), "http://192.168.0.29:18082")
        self.assertEqual(qwen_judge.normalize_endpoint("http://192.168.0.29:18082/"), "http://192.168.0.29:18082")
        with self.assertRaises(RuntimeError):
            qwen_judge.normalize_endpoint("http://user:pass@192.168.0.29:18082/v1")
        with self.assertRaises(RuntimeError):
            qwen_judge.normalize_endpoint("http://192.168.0.29:18082/v1?redirect=1")

    def test_remote_model_catalog_accepts_standalone_and_rejects_secondary_root_alias(self):
        self.assertEqual(qwen_judge.validate_remote_model_catalog(
            [{"id": "standalone-model", "root": ""}], "standalone-model"), "standalone-model")
        catalog = [
            {"id": "canonical-served-model", "root": "shared-root"},
            {"id": "secondary-alias", "root": "shared-root"},
        ]
        self.assertEqual(qwen_judge.validate_remote_model_catalog(catalog, "canonical-served-model"), "canonical-served-model")
        with self.assertRaisesRegex(RuntimeError, "canonical-served-model"):
            qwen_judge.validate_remote_model_catalog(catalog, "secondary-alias")
        with self.assertRaisesRegex(RuntimeError, "abliterated"):
            qwen_judge.validate_remote_model_catalog(
                [{"id": "Qwen3.8-27B-AWQ", "root": "Huihui-Qwen3.8-27B-abliterated-AWQ-MTP"}],
                "Qwen3.8-27B-AWQ")

    def test_remote_explicit_model_is_verified_and_bound_through_selector(self):
        with local_tempdir() as tmp:
            root = Path(tmp)
            model = "Qwen3.8-27B-AWQ"
            observed = {}
            def fake_run(args, **kwargs):
                observed["args"] = args
                observed["input"] = json.loads(Path(kwargs["env"]["AI_OPS_SELECTOR_INPUT"]).read_text(encoding="utf-8"))
                return SimpleNamespace(returncode=0, stdout=json.dumps({"SelectedModel": model}), stderr="")
            with patch.dict("os.environ", {"AI_OPS_STATE": str(root)}), \
                 patch.object(qwen_judge, "_configured_scripts_root", return_value=root), \
                 patch.object(qwen_judge, "_configured_repo_root", return_value=root), \
                 patch.object(qwen_judge.subprocess, "run", side_effect=fake_run):
                selected = qwen_judge.select_model([model], "http://192.168.0.29:18082/v1/", configured_model=model, catalog=[{"id": model, "root": ""}])
            self.assertEqual(selected, model)
            command = observed["args"][-1]
            self.assertIn("$p.Provider=$i.provider", command)
            self.assertIn("$p.HardwareMode=$i.hardware_mode", command)
            self.assertIn("$p.DisableHardwareDetection=$true", command)
            self.assertIn("MetricsFile=$i.metrics", command)
            self.assertEqual(observed["input"]["preferred_model"], model)
            self.assertEqual(observed["input"]["provider"], "vllm")
            with patch.object(qwen_judge, "_configured_scripts_root", return_value=root), \
                 patch.object(qwen_judge.subprocess, "run", side_effect=fake_run) as runner:
                with self.assertRaises(RuntimeError):
                    qwen_judge.select_model(["different-model"], "http://192.168.0.29:18082", configured_model=model)
                runner.assert_not_called()


class LifecycleTests(unittest.TestCase):
    def test_native_manager_has_fixed_actions_and_d_drive_target(self):
        script = (Path(__file__).resolve().parents[1] / "manage.ps1").read_text(encoding="utf-8")
        self.assertIn("ValidateSet('status','register','start','pause','resume','remove','configure')", script)
        self.assertIn("D:\\Workspace\\ai-ops", script)
        self.assertIn("install.ps1", script)
        self.assertIn("uninstall.ps1", script)
        self.assertNotIn("HKCU:\\Software\\Microsoft\\Windows\\CurrentVersion\\Run", script)

    def test_finished_review_requires_native_terminal_and_30_minutes_after_it(self):
        self.assertFalse(should_finalize({"terminal_age_seconds": 99999}, False))
        terminal = {"native_terminal": {"id": "terminal-1", "at": "2026-12-01T00:00:00Z"}, "terminal_age_seconds": 1799}
        self.assertFalse(should_finalize(terminal, False))
        terminal["terminal_age_seconds"] = 1800
        self.assertTrue(should_finalize(terminal, False))
        self.assertFalse(should_finalize(terminal, True))

    def test_finished_review_accepts_configured_idle_threshold(self):
        terminal = {"native_terminal": {"id": "terminal-1", "at": "2026-12-01T00:00:00Z"}, "terminal_age_seconds": 599}
        self.assertFalse(should_finalize(terminal, False, 600))
        terminal["terminal_age_seconds"] = 600
        self.assertTrue(should_finalize(terminal, False, 600))

    def test_destination_marker_recovers_partial_write_without_duplicate(self):
        with local_tempdir() as tmp:
            target = Path(tmp) / "log.md"
            self.assertTrue(append_destination_once(target, "sid:1", "| record |\n"))
            self.assertFalse(append_destination_once(target, "sid:1", "| record |\n"))
            self.assertFalse(append_destination_once(target, "sid:1", "| record |\n", marker_root=Path(tmp) / "fresh_markers"))
            lines = target.read_text(encoding="utf-8").splitlines()
            self.assertEqual(len(lines), 1)
            self.assertTrue(lines[0].startswith("| record | <!-- ai-ops:"))
            self.assertTrue(lines[0].endswith(" -->"))


class DurableQueueTests(unittest.TestCase):
    def _monitor(self, root, judge_fn):
        root.mkdir(parents=True, exist_ok=True)
        state = root / "state"
        state.mkdir(parents=True, exist_ok=True)
        monitor = Monitor.__new__(Monitor)
        monitor.state_root = state
        monitor.queue_path = state / "pending_queue.jsonl"
        monitor.queue_lock = __import__("threading").Lock()
        monitor.queue_retry_after = 0
        monitor.judge_fn = judge_fn
        monitor.file_signatures = {}
        monitor.cutoff = 0
        monitor.processing_reviews = set()
        monitor.processed = {"sessions": {}}
        return monitor

    def test_pending_row_stays_during_review_and_concurrent_append_survives(self):
        with local_tempdir() as tmp:
            root = Path(tmp)
            monitor = self._monitor(root, lambda *_: {"should_save": False, "has_mistake": False})
            first = {"session_id": "one", "terminal_id": "terminal-one", "tool": "Codex Desktop", "turns": [], "prompts": []}
            second = {"session_id": "two", "terminal_id": "terminal-two", "tool": "Hermes", "turns": [], "prompts": []}
            monitor.processed["sessions"].update({"one": {"terminal_id": "terminal-one"}, "two": {"terminal_id": "terminal-two"}})
            monitor._queue(first, "finished")
            first_id = "one:finished"

            def judge_and_append(record, phase):
                queued = [json.loads(line)["id"] for line in monitor.queue_path.read_text(encoding="utf-8").splitlines()]
                self.assertIn(first_id, queued)
                monitor._queue(second, "finished")
                return {"should_save": False, "has_mistake": False}

            monitor.judge_fn = judge_and_append
            monitor.drain_queue()
            remaining = [json.loads(line)["id"] for line in monitor.queue_path.read_text(encoding="utf-8").splitlines()]
            self.assertEqual(remaining, ["two:finished"])

    def test_cached_verdict_retries_delivery_without_second_judgment(self):
        with local_tempdir() as tmp:
            root = Path(tmp)
            calls = []
            monitor = self._monitor(root, lambda *_: calls.append(1) or {"should_save": False, "has_mistake": False})
            run = {"session_id": "retry", "terminal_id": "terminal-retry", "tool": "Hermes", "turns": [], "prompts": []}
            monitor.processed["sessions"]["retry"] = {"terminal_id": "terminal-retry"}
            monitor._queue(run, "finished")
            deliveries = []

            def deliver(item, judgment):
                deliveries.append(judgment)
                if len(deliveries) == 1:
                    raise OSError("simulated destination interruption")

            monitor._deliver = deliver
            monitor.drain_queue()
            self.assertEqual(len(calls), 1)
            self.assertEqual(len(monitor.queue_path.read_text(encoding="utf-8").splitlines()), 1)
            monitor.drain_queue()
            self.assertEqual(len(calls), 1)
            self.assertFalse(monitor.queue_path.read_text(encoding="utf-8").strip())
            cached = json.loads(monitor._result_path({"record": run, "phase": "finished"}).read_text(encoding="utf-8"))
            self.assertRegex(cached["review_date"], r"^\d{4}-\d{2}-\d{2}$")

    def test_enqueue_separates_torn_final_line_from_next_valid_json(self):
        with local_tempdir() as tmp:
            root = Path(tmp)
            monitor = self._monitor(root, lambda *_: {"should_save": False, "has_mistake": False})
            monitor.queue_path.write_text('{"id":"partial', encoding="utf-8")
            monitor._queue({"session_id": "whole", "tool": "Hermes", "turns": [], "prompts": []}, "finished")
            lines = monitor.queue_path.read_text(encoding="utf-8").splitlines()
            self.assertEqual(lines[0], '{"id":"partial')
            self.assertEqual(json.loads(lines[1])["id"], "whole:finished")

    def test_jsonl_queue_does_not_split_unicode_line_separator_inside_json(self):
        with local_tempdir() as tmp:
            monitor = self._monitor(Path(tmp), lambda *_: {"should_save": False, "has_mistake": False})
            monitor._queue({"session_id": "unicode", "tool": "Hermes", "turns": [], "prompts": ["before\u2028after"]}, "finished")
            lines = monitor._read_queue_lines()
            self.assertEqual(len(lines), 1)
            self.assertEqual(json.loads(lines[0])["record"]["prompts"], ["before\u2028after"])

    def test_new_native_terminal_replaces_unstarted_finished_review(self):
        with local_tempdir() as tmp:
            monitor = self._monitor(Path(tmp), lambda *_: {"should_save": False, "has_mistake": False})
            monitor._queue({"session_id": "same", "terminal_id": "terminal-1", "tool": "Codex Desktop", "turns": [], "prompts": []}, "finished")
            monitor._queue({"session_id": "same", "terminal_id": "terminal-2", "tool": "Codex Desktop", "turns": [], "prompts": []}, "finished")
            rows = [json.loads(line) for line in monitor._read_queue_lines()]
        self.assertEqual(len(rows), 1)
        self.assertEqual(rows[0]["id"], "same:finished")
        self.assertEqual(rows[0]["record"]["terminal_id"], "terminal-2")


class AntigravityReadReuseTests(unittest.TestCase):
    def _field(self, reader, number, wire, value):
        return reader.encode_field(number, wire, value)

    def _steps_db(self, db_path, reader):
        connection = sqlite3.connect(db_path)
        connection.executescript("CREATE TABLE trajectory_meta(trajectory_id TEXT,cascade_id TEXT,trajectory_type INTEGER,source INTEGER); CREATE TABLE trajectory_metadata_blob(id TEXT,data BLOB); CREATE TABLE steps(idx INTEGER,step_type INTEGER,status INTEGER,metadata BLOB,error_details BLOB,step_payload BLOB); CREATE TABLE gen_metadata(idx INTEGER,data BLOB);")
        connection.execute("INSERT INTO trajectory_meta VALUES('t-1','native-1',1,22)")
        workspace = self._field(reader, 1, 2, self._field(reader, 2, 2, b"file:///D:/Workspace/project"))
        connection.execute("INSERT INTO trajectory_metadata_blob VALUES('main',?)", (workspace,))
        seconds = self._field(reader, 1, 0, 1764483600) + self._field(reader, 2, 0, 0)
        metadata = self._field(reader, 1, 2, seconds)
        prompt_payload = self._field(reader, 19, 2, self._field(reader, 2, 2, b"Implement the feature"))
        connection.execute("INSERT INTO steps VALUES(1,14,1,?,NULL,?)", (metadata, prompt_payload))
        planner_payload = self._field(reader, 20, 2, self._field(reader, 1, 2, b"Generated answer"))
        connection.execute("INSERT INTO steps VALUES(2,15,1,?,NULL,?)", (metadata, planner_payload))
        base_model = self._field(reader, 1, 2, self._field(reader, 19, 2, b"gemini-4-hydrogen"))
        enum_model = self._field(reader, 1, 2, self._field(reader, 20, 2, self._field(reader, 2, 2, b"MODEL_PLACEHOLDER_M528")))
        full_model = self._field(reader, 3, 2, self._field(reader, 28, 2, b"gemini-4-hydrogen-xhigh"))
        connection.execute("INSERT INTO gen_metadata VALUES(2,?)", (base_model + enum_model + full_model,))
        failed = self._field(reader, 2, 2, b"tool failed")
        error_details = self._field(reader, 3, 2, b"tool failed")
        tool_info = self._field(reader, 1, 2, self._field(reader, 1, 2, b"shell") + self._field(reader, 2, 2, b"{\"command\":\"fail\"}"))
        tool_output = self._field(reader, 2, 2, self._field(reader, 1, 2, failed))
        tool_payload = self._field(reader, 140, 2, tool_info + tool_output)
        connection.execute("INSERT INTO steps VALUES(3,132,7,?,?,?)", (metadata, error_details, tool_payload))
        connection.execute("INSERT INTO gen_metadata VALUES(3,?)", (base_model + enum_model,))
        connection.commit()
        connection.close()

    def test_db_only_steps_include_project_prompt_model_tool_error_and_time(self):
        with local_tempdir() as tmp:
            root = Path(tmp)
            repo_root = Path(__file__).resolve().parents[3]
            reader = load_antigravity_reader(repo_root)
            database = root / "native-1.db"
            self._steps_db(database, reader)
            run = parse_antigravity_session("native-1", "Antigravity IDE", database, None, reader=reader)
        self.assertEqual(run["project_dir"], "D:\\Workspace\\project")
        self.assertEqual(run["tool"], "Antigravity IDE")
        self.assertEqual(run["turns"][0]["prompt"], "Implement the feature")
        self.assertEqual(run["model"], "gemini-4-hydrogen-xhigh")
        self.assertEqual(run["models_seen"], ["gemini-4-hydrogen-xhigh"])
        self.assertEqual(run["tool_calls"][0]["name"], "shell")
        self.assertTrue(run["errors"])
        self.assertEqual(run["native_terminal"]["reason"], "failed")
        self.assertIsNotNone(run["last_activity_at"])

    def test_antigravity_done_tool_without_terminal_status_is_not_a_session_finish(self):
        class Reader:
            def read_transcript_events(self, _path, strict=False):
                return [{"step_index": 1, "type": "GENERIC", "status": "completed",
                         "created_at": "2026-12-01T00:00:00Z",
                         "tool_calls": [{"name": "DONE", "step_index": 1}]}]

        run = parse_antigravity_session("native-1", "Antigravity IDE", transcript_path="unused.jsonl", reader=Reader())
        self.assertIsNone(run["native_terminal"])

    def test_transcript_is_primary_and_db_only_updates_merge_by_step_index(self):
        with local_tempdir() as tmp:
            root = Path(tmp)
            repo_root = Path(__file__).resolve().parents[3]
            reader = load_antigravity_reader(repo_root)
            database = root / "native-1.db"
            self._steps_db(database, reader)
            transcript = root / "transcript.jsonl"
            transcript.write_text("\n".join([
                json.dumps({"step_index": 1, "type": "USER_INPUT", "created_at": "2026-11-30T01:00:00Z", "model": "gemini-4-hydrogen-xhigh", "content": "Transcript prompt"}),
                json.dumps({"step_index": 3, "type": "GENERIC", "status": "completed"}),
            ]), encoding="utf-8")
            run = parse_antigravity_session("native-1", "Antigravity IDE", database, transcript, reader=reader)
        self.assertEqual(len(run["turns"]), 1)
        self.assertEqual(run["turns"][0]["prompt"], "Transcript prompt")
        self.assertEqual(run["model"], "gemini-4-hydrogen-xhigh")
        self.assertFalse(run["errors"])

    def test_alias_merge_keeps_latest_activity_and_native_source(self):
        older = {"session_id": "same", "tool": "Antigravity 2.0", "source_priority": 1,
                 "last_activity_at": "2026-11-30T00:00:00Z", "turns": [{"step_index": 1, "prompt": "one"}]}
        newer = {"session_id": "same", "tool": "Antigravity IDE", "source_priority": 3,
                 "last_activity_at": "2026-11-30T00:01:00Z", "turns": [{"step_index": 2, "prompt": "two"}]}
        merged = merge_antigravity_runs(older, newer)
        self.assertEqual(merged["tool"], "Antigravity IDE")
        self.assertEqual(merged["last_activity_at"], newer["last_activity_at"])
        self.assertEqual([turn["step_index"] for turn in merged["turns"]], [1, 2])

    def test_transient_store_read_failure_does_not_commit_signature(self):
        with local_tempdir() as tmp:
            root = Path(tmp)
            monitor = DurableQueueTests()._monitor(root, lambda *_: {})
            path = root / "transient.db"
            path.write_bytes(b"changed")
            parsed = monitor._changed(path, lambda: (_ for _ in ()).throw(sqlite3.OperationalError("locked")))
            self.assertIsNone(parsed)
            self.assertNotIn(str(path.resolve()), monitor.file_signatures)

    def test_antigravity_wal_changes_invalidate_signature_but_shm_does_not(self):
        with local_tempdir() as tmp:
            root = Path(tmp)
            monitor = Monitor.__new__(Monitor)
            transcript = root / "transcript.jsonl"
            database = root / "session.db"
            wal = root / "session.db-wal"
            shm = root / "session.db-shm"
            transcript.write_text("{}\n", encoding="utf-8")
            database.write_bytes(b"db")
            wal.write_bytes(b"wal-one")
            before = monitor._antigravity_signature(transcript, database)
            shm.write_bytes(b"ignored")
            self.assertEqual(before, monitor._antigravity_signature(transcript, database))
            wal.write_bytes(b"wal-two-updated")
            self.assertNotEqual(before, monitor._antigravity_signature(transcript, database))

    def test_db_locked_with_readable_transcript_returns_retryable_partial_record(self):
        class LockedReader:
            def read_transcript_events(self, _path, strict=False):
                return [{"step_index": 1, "type": "USER_INPUT", "created_at": "2026-11-30T01:00:00Z", "content": "Prompt"}]

            def read_session_metadata(self, _path, strict=False):
                raise sqlite3.OperationalError("database is locked")

            def read_session_steps(self, _path, strict=False):
                raise AssertionError("step read follows failed metadata open")

        run = parse_antigravity_session("native-1", "Antigravity IDE", "D:/fixture.db", "D:/fixture.jsonl", reader=LockedReader())
        self.assertTrue(run["source_read_retry"])
        self.assertEqual(run["turns"][0]["prompt"], "Prompt")


if __name__ == "__main__":
    unittest.main()
