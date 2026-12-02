"""Read-only parsers for local AI session stores."""
import hashlib
import importlib.util
import json
import sqlite3
from datetime import datetime
from urllib.parse import unquote, urlparse
from pathlib import Path
from urllib.parse import quote


def stable_session_id(tool, native_id):
    # Antigravity IDE/2.0/CLI mirrors the same conversation UUID.
    identity = f"antigravity:{native_id}" if tool.lower().startswith("antigravity") or tool.lower() == "agy cli" else f"{tool.lower()}:{native_id}"
    return hashlib.sha256(identity.encode("utf-8")).hexdigest()[:32]


def _run(tool, native_id, started_at=None, project_dir=None, model=None):
    return {"session_id": stable_session_id(tool, native_id), "native_id": native_id,
            "tool": tool, "model": model, "project_dir": project_dir,
            "started_at": started_at, "last_activity_at": started_at,
            "turns": [], "errors": [], "prompts": [], "responses": [], "tool_calls": [],
            "source_path": None, "native_terminal": None}


def _timestamp_epoch(value):
    if value is None or value == "":
        return None
    if isinstance(value, (int, float)):
        return float(value)
    try:
        return datetime.fromisoformat(str(value).replace("Z", "+00:00")).timestamp()
    except (TypeError, ValueError, OverflowError):
        return None


def _terminal(session_id, turn_id, at, reason):
    identity = f"{session_id}:{turn_id or ''}:{reason}:{at}"
    return {"id": hashlib.sha256(identity.encode("utf-8")).hexdigest()[:24],
            "turn_id": turn_id, "at": at, "reason": reason}


def _content_text(value):
    if isinstance(value, str):
        return value
    if isinstance(value, list):
        return "\n".join(str(x.get("text", "")) if isinstance(x, dict) else str(x) for x in value)
    if isinstance(value, dict):
        return str(value.get("text", ""))
    return ""


def parse_codex(path):
    path = Path(path)
    meta = {}
    rows = []
    with path.open("r", encoding="utf-8-sig", errors="replace") as stream:
        for line in stream:
            try:
                rows.append(json.loads(line))
            except (ValueError, TypeError):
                continue
    for row in rows:
        payload = row.get("payload") or {}
        if row.get("type") == "session_meta":
            meta.update(payload)
    native_id = str(meta.get("id") or path.stem)
    tool = str(meta.get("originator") or "Codex Desktop")
    run = _run(tool, native_id, meta.get("timestamp"), meta.get("cwd"), None)
    run["source_path"] = str(path)
    codex_models = []
    active_turn_id = None
    for row in rows:
        payload = row.get("payload") or {}
        typ = row.get("type")
        if typ == "turn_context":
            context_turn = payload.get("turn_id")
            if context_turn and str(context_turn) != str(active_turn_id):
                active_turn_id = str(context_turn)
                run["native_terminal"] = None
            if payload.get("model"):
                codex_models.append(str(payload["model"]))
            run["project_dir"] = payload.get("cwd") or run["project_dir"]
        elif typ == "response_item":
            item_type = payload.get("type")
            if item_type == "message" and payload.get("role") == "user":
                text = _content_text(payload.get("content"))
                if text and not text.lstrip().startswith(("# AGENTS.md instructions", "<environment_context>")):
                    if run.get("native_terminal"):
                        run["native_terminal"] = None
                    run["prompts"].append(text)
                    run["turns"].append({"at": row.get("timestamp"), "prompt": text})
            elif item_type in ("function_call", "tool_call"):
                run["tool_calls"].append({"name": payload.get("name") or payload.get("tool_name"), "arguments": payload.get("arguments")})
            elif item_type in ("function_call_output", "tool_output"):
                if payload.get("is_error") or payload.get("status") == "error":
                    run["errors"].append(_content_text(payload.get("output") or payload.get("content")))
        elif typ == "event_msg":
            event = payload.get("type", "")
            event_turn_id = str(payload.get("turn_id") or payload.get("task_id") or active_turn_id or "") or None
            event_at = row.get("timestamp") or payload.get("timestamp")
            if event in ("task_started", "turn_started"):
                active_turn_id = event_turn_id or active_turn_id
                run["native_terminal"] = None
            elif event in ("task_complete", "turn_aborted"):
                reason = "aborted" if event == "turn_aborted" else "completed"
                run["native_terminal"] = _terminal(native_id, event_turn_id, event_at, reason)
                active_turn_id = None
            if event in ("turn_aborted", "turn_failed", "error"):
                run["errors"].append(str(payload.get("reason") or payload.get("message") or event))
        run["last_activity_at"] = row.get("timestamp") or run["last_activity_at"]
    run["models_seen"] = list(dict.fromkeys(codex_models))
    run["model"] = run["models_seen"][0] if len(run["models_seen"]) == 1 else (run["models_seen"] or None)
    run["active_turn_id"] = active_turn_id
    return run


def parse_antigravity_transcript(path, tool, project_dir=None, reader=None):
    path = Path(path)
    native_id = path.parents[2].name if len(path.parents) > 2 else path.parent.name
    return parse_antigravity_session(native_id, tool, None, path, project_dir, reader)


def _event_key(event, source, ordinal):
    step = event.get("step_index", event.get("idx"))
    if step is not None:
        try:
            return ("step", int(step))
        except (TypeError, ValueError):
            return ("step", str(step))
    return (source, ordinal)


def _merge_event(existing, update):
    merged = dict(existing)
    merged.update(update)
    for field in ("model", "content", "created_at", "timestamp", "error"):
        if not update.get(field) and existing.get(field):
            merged[field] = existing[field]
    calls = []
    for call in (existing.get("tool_calls") or []) + (update.get("tool_calls") or []):
        key = (call.get("step_index"), call.get("name"), _stable_value(call.get("args") or call.get("arguments")))
        prior = next((i for i, value in enumerate(calls) if (value.get("step_index"), value.get("name"), _stable_value(value.get("args") or value.get("arguments"))) == key), None)
        if prior is None:
            calls.append(call)
        else:
            combined = {**calls[prior], **call}
            for field, value in calls[prior].items():
                if not combined.get(field) and value:
                    combined[field] = value
            calls[prior] = combined
    if calls:
        merged["tool_calls"] = calls
    if not update.get("error") and existing.get("error"):
        merged["error"] = existing["error"]
    if str(update.get("status") or "").lower() in ("complete", "completed", "success", "succeeded", "done") and not update.get("error"):
        merged.pop("error", None)
    return merged


def _stable_value(value):
    if isinstance(value, (dict, list)):
        return json.dumps(value, ensure_ascii=False, sort_keys=True, separators=(",", ":"))
    if isinstance(value, str) and value[:1] in ("{", "["):
        try:
            return json.dumps(json.loads(value), ensure_ascii=False, sort_keys=True, separators=(",", ":"))
        except ValueError:
            pass
    return value


def _ordered_events(db_events, transcript_events):
    merged = {}
    for source, events in (("db", db_events), ("transcript", transcript_events)):
        for ordinal, event in enumerate(events):
            key = _event_key(event, source, ordinal)
            merged[key] = _merge_event(merged[key], event) if key in merged else dict(event)
    def order(event):
        step = event.get("step_index", event.get("idx"))
        try:
            return (0, int(step))
        except (TypeError, ValueError):
            return (1, str(event.get("created_at") or ""))
    return sorted(merged.values(), key=order)


def parse_antigravity_session(native_id, tool, db_path=None, transcript_path=None, project_dir=None, reader=None):
    reader = reader or load_antigravity_reader(Path(__file__).resolve().parents[2])
    transcript_events = []
    retry_source = False
    if transcript_path:
        try:
            transcript_events = list(reader.read_transcript_events(str(transcript_path), strict=True))
        except (OSError, ValueError):
            retry_source = True
    metadata = {}
    db_events = []
    if db_path:
        try:
            metadata = reader.read_session_metadata(str(db_path), strict=True)
            db_events = reader.read_session_steps(str(db_path), strict=True)
        except OSError:
            retry_source = True
        except sqlite3.Error as exc:
            # Locked/busy/native sharing failures are retried; a stable corrupt
            # or unsupported DB can still contribute its companion transcript.
            message = str(exc).lower()
            if isinstance(exc, sqlite3.OperationalError) and any(token in message for token in ("locked", "busy", "unable to open", "permission denied")):
                retry_source = True
    events = _ordered_events(db_events, transcript_events)
    source = metadata.get("source")
    if str(source) == "22":
        tool = "Antigravity IDE"
    elif str(source) == "17":
        tool = "agy CLI"
    workspace_uri = metadata.get("workspace_uri")
    if not project_dir and workspace_uri:
        project_dir = antigravity_store_metadata(None, reader, metadata)[0]
    run = _run(tool, str(native_id), project_dir=project_dir)
    run["source_path"] = str(transcript_path or db_path or "")
    run["source"] = str(source) if source is not None else None
    run["source_read_retry"] = retry_source
    models = []
    models_by_step = {}
    timestamps = []
    native_terminal = None
    terminal_step_index = None
    for event in events:
        created = event.get("created_at") or event.get("timestamp")
        step_index = event.get("step_index", event.get("idx"))
        try:
            later_step = terminal_step_index is not None and step_index is not None and int(step_index) > int(terminal_step_index)
        except (TypeError, ValueError):
            later_step = False
        if native_terminal and (later_step or (_timestamp_epoch(created) is not None and _timestamp_epoch(native_terminal.get("at")) is not None and _timestamp_epoch(created) > _timestamp_epoch(native_terminal.get("at")))):
            native_terminal = None
            terminal_step_index = None
        if created:
            timestamps.append(created)
        model = event.get("model")
        if model:
            models.append(str(model))
            if event.get("step_index") is not None:
                models_by_step[str(event["step_index"])] = str(model)
        kind = str(event.get("type") or event.get("kind") or "").upper()
        text = _content_text(event.get("content") or event.get("text"))
        if kind in ("USER_INPUT", "USER_MESSAGE") or event.get("role") == "user":
            if text:
                run["prompts"].append(text)
                run["turns"].append({"step_index": event.get("step_index"), "at": created,
                                     "prompt": text, "model": model})
        elif kind in ("PLANNER_RESPONSE", "ASSISTANT", "ASSISTANT_MESSAGE") or event.get("role") == "assistant":
            if text:
                run["responses"].append(text)
        elif not kind and not event.get("role") and text:
            if "\nAssistant:" in text:
                prompt_part, response_part = text.split("\nAssistant:", 1)
                prompt_text = prompt_part[len("User:"):].strip() if prompt_part.startswith("User:") else prompt_part.strip()
                if prompt_text:
                    run["prompts"].append(prompt_text)
                    run["turns"].append({"step_index": event.get("step_index"), "at": created,
                                         "prompt": prompt_text, "model": model})
                if response_part.strip():
                    run["responses"].append(response_part.strip())
            else:
                run["prompts"].append(text)
                run["turns"].append({"step_index": event.get("step_index"), "at": created,
                                     "prompt": text, "model": model})
        for call in event.get("tool_calls") or []:
            run["tool_calls"].append({"step_index": call.get("step_index", event.get("step_index")),
                                      "name": call.get("name"), "arguments": call.get("args") or call.get("arguments"),
                                      "output": call.get("output"), "auxiliary_output": call.get("auxiliary_output")})
        status = str(event.get("status") or "").lower()
        if event.get("error") or status in ("failed", "error", "aborted", "7", "8"):
            run["errors"].append(str(event.get("error") or status))
        status_code = event.get("status_code")
        terminal_reason = "failed" if status_code == 7 or status == "failed" else "aborted" if status_code == 8 or status == "aborted" else None
        if terminal_reason:
            native_terminal = _terminal(native_id, step_index, created, terminal_reason)
            terminal_step_index = step_index
    run["started_at"] = min(timestamps) if timestamps else None
    run["last_activity_at"] = max(timestamps) if timestamps else None
    unique_models = list(dict.fromkeys(models))
    run["model"] = unique_models[0] if len(unique_models) == 1 else (unique_models if unique_models else None)
    run["models_seen"] = unique_models
    run["models_by_step"] = models_by_step
    run["step_count"] = len(events)
    run["native_terminal"] = native_terminal
    return run


def merge_antigravity_runs(existing, update):
    """Merge mirrored native UUIDs without losing later events or source identity."""
    if not existing:
        return dict(update)
    merged = dict(existing)
    priority = int(update.get("source_priority", 0))
    old_priority = int(existing.get("source_priority", 0))
    newest = str(update.get("last_activity_at") or "") >= str(existing.get("last_activity_at") or "")
    if priority > old_priority:
        merged["tool"] = update.get("tool", merged.get("tool"))
        merged["source"] = update.get("source", merged.get("source"))
        merged["source_priority"] = priority
    elif priority == old_priority and newest:
        merged["tool"] = update.get("tool", merged.get("tool"))
        merged["source"] = update.get("source", merged.get("source"))
    if update.get("project_dir") and (priority > old_priority or (priority == old_priority and newest) or not merged.get("project_dir")):
        merged["project_dir"] = update["project_dir"]
    merged["source_mtime"] = max(float(existing.get("source_mtime") or 0), float(update.get("source_mtime") or 0))
    if newest and update.get("last_activity_at"):
        merged["last_activity_at"] = update["last_activity_at"]
    elif not merged.get("last_activity_at"):
        merged["last_activity_at"] = update.get("last_activity_at")
    for key in ("turns", "tool_calls"):
        values = []
        positions = {}
        for value in (existing.get(key) or []) + (update.get(key) or []):
            if key == "turns":
                identity = ("step", value.get("step_index")) if value.get("step_index") is not None else ("turn", value.get("at"), value.get("prompt"))
            else:
                identity = ("call", value.get("step_index"), value.get("name"), _stable_value(value.get("arguments")))
            if identity in positions:
                index = positions[identity]
                combined = {**values[index], **value}
                for field, prior_value in values[index].items():
                    if not combined.get(field) and prior_value:
                        combined[field] = prior_value
                values[index] = combined
            else:
                positions[identity] = len(values)
                values.append(dict(value))
        values.sort(key=lambda value: (0, int(value["step_index"])) if value.get("step_index") is not None and str(value["step_index"]).isdigit() else (1, str(value.get("at") or "")))
        merged[key] = values
    merged["prompts"] = [turn["prompt"] for turn in merged["turns"] if turn.get("prompt")]
    merged["errors"] = list(dict.fromkeys((existing.get("errors") or []) + (update.get("errors") or [])))
    merged["responses"] = list(dict.fromkeys((existing.get("responses") or []) + (update.get("responses") or [])))
    models_by_step = dict(existing.get("models_by_step") or {})
    for step, model in (update.get("models_by_step") or {}).items():
        if priority > old_priority or (priority == old_priority and newest) or step not in models_by_step:
            models_by_step[step] = model
    merged["models_by_step"] = models_by_step
    merged["models_seen"] = list(dict.fromkeys(models_by_step.values()))
    if not merged["models_seen"]:
        merged["models_seen"] = list(dict.fromkeys((existing.get("models_seen") or []) + (update.get("models_seen") or [])))
    merged["model"] = merged["models_seen"][0] if len(merged["models_seen"]) == 1 else (merged["models_seen"] or None)
    if update.get("source_incomplete"):
        if priority > old_priority or (priority == old_priority and float(update.get("source_mtime") or 0) >= float(existing.get("source_mtime") or 0)):
            merged["source_incomplete"] = True
    elif priority > old_priority or (priority == old_priority and float(update.get("source_mtime") or 0) >= float(existing.get("source_mtime") or 0)):
        merged["source_incomplete"] = False
    merged["step_count"] = max(int(existing.get("step_count") or 0), int(update.get("step_count") or 0), len(merged["turns"]))
    if newest:
        merged["source_path"] = update.get("source_path", merged.get("source_path"))
    return merged


def load_antigravity_reader(repo_root):
    root = Path(repo_root)
    candidates = (
        root / "packages/vscode-extension/assets/antigravity/sync_history.py",
        root / "antigravity/sync_history.py",
        root / "assets/antigravity/sync_history.py",
    )
    helper = next((candidate for candidate in candidates if candidate.is_file()), candidates[0])
    spec = importlib.util.spec_from_file_location("_ip_antigravity_readonly_helpers", helper)
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


def antigravity_store_metadata(db_path, reader, metadata=None):
    """Adapt the canonical history reader's read-only metadata to monitor paths."""
    try:
        if metadata is None:
            metadata = reader.read_session_metadata(str(db_path), strict=True)
        candidate = metadata.get("workspace_uri")
        project = None
        if candidate:
            candidate = reader.normalize_uri(candidate)
            parsed = urlparse(candidate)
            if parsed.scheme == "file":
                path = unquote(parsed.path)
                if path.startswith("/") and len(path) > 2 and path[2] == ":":
                    path = path[1:]
                project = path.replace("/", "\\")
            elif len(candidate) >= 3 and candidate[1:3] == ":\\":
                project = candidate
        source = metadata.get("source")
        return project, str(source) if source is not None else None
    except (OSError, AttributeError, ImportError, ValueError):
        return None, None


def parse_hermes_db(path, since=None):
    path = Path(path)
    uri = path.resolve().as_uri() + "?mode=ro"
    conn = sqlite3.connect(uri, uri=True, timeout=2)
    conn.row_factory = sqlite3.Row
    try:
        conn.execute("PRAGMA query_only=ON")
        fields = {row[1] for row in conn.execute("PRAGMA table_info(sessions)")}
        wanted = [name for name in ("id", "source", "model", "cwd", "git_repo_root", "started_at", "ended_at", "end_reason", "last_activity_at", "message_count", "tool_call_count") if name in fields]
        sql = "SELECT " + ",".join('"' + name + '"' for name in wanted) + " FROM sessions"
        params = ()
        if since is not None and "last_activity_at" in fields:
            sql += " WHERE COALESCE(last_activity_at,started_at) >= ?"
            params = (since,)
        sessions = conn.execute(sql, params).fetchall()
        msg_fields = {row[1] for row in conn.execute("PRAGMA table_info(messages)")}
        msg_select = [
            "substr(content,1,4000) AS content" if col == "content" else f'"{col}"'
            for col in ("id", "role", "content", "tool_name", "effect_disposition", "timestamp", "finish_reason")
            if col in msg_fields
        ]
        result = []
        for session in sessions:
            keys = set(session.keys())
            sid = str(session["id"])
            run = _run("Hermes", sid, session["started_at"] if "started_at" in keys else None,
                       (session["cwd"] if "cwd" in keys else None) or (session["git_repo_root"] if "git_repo_root" in keys else None),
                       session["model"] if "model" in keys else None)
            run["source_path"] = str(path)
            run["last_activity_at"] = (session["last_activity_at"] if "last_activity_at" in keys else None) or run["started_at"]
            ended_at = session["ended_at"] if "ended_at" in keys else None
            end_reason = session["end_reason"] if "end_reason" in keys else None
            recorded_activity = run["last_activity_at"]
            # Three initial prompts preserve the start context; a bounded tail
            # captures the actual recent answer, tool calls, and failures.
            first_ids = [row[0] for row in conn.execute("SELECT id FROM messages WHERE session_id=? AND role='user' ORDER BY id LIMIT 3", (sid,))]
            tail_ids = [row[0] for row in conn.execute("SELECT id FROM messages WHERE session_id=? ORDER BY id DESC LIMIT 40", (sid,))]
            keep_ids = list(dict.fromkeys(first_ids + tail_ids))
            marks = ",".join("?" for _ in keep_ids)
            messages = []
            if keep_ids and msg_select:
                messages = conn.execute("SELECT " + ",".join(msg_select) + " FROM messages WHERE session_id=? AND id IN (" + marks + ") ORDER BY id", (sid, *keep_ids)).fetchall()
            for msg in messages:
                mk = set(msg.keys())
                role = str(msg["role"] if "role" in mk else "")
                content = str(msg["content"] if "content" in mk and msg["content"] is not None else "")
                if role == "user" and content:
                    run["prompts"].append(content)
                    run["turns"].append({"at": msg["timestamp"] if "timestamp" in mk else None, "prompt": content})
                elif role == "assistant" and content:
                    run["responses"].append(content)
                if "tool_name" in mk and msg["tool_name"]:
                    run["tool_calls"].append({"name": msg["tool_name"], "arguments": None})
                if ("finish_reason" in mk and msg["finish_reason"] in ("error", "failed")) or ("effect_disposition" in mk and msg["effect_disposition"] == "error"):
                    run["errors"].append(content or "tool error")
                if role == "tool" and content:
                    try:
                        output = json.loads(content)
                        code = output.get("exit_code") if isinstance(output, dict) else None
                        if output.get("isError") or (isinstance(code, (int, float)) and code != 0):
                            run["errors"].append(content)
                    except (ValueError, AttributeError):
                        pass
                if "timestamp" in mk and msg["timestamp"]:
                    msg_epoch = _timestamp_epoch(msg["timestamp"])
                    recorded_epoch = _timestamp_epoch(recorded_activity)
                    if msg_epoch is not None and (recorded_epoch is None or msg_epoch > recorded_epoch):
                        recorded_activity = msg["timestamp"]
            run["last_activity_at"] = recorded_activity
            ended_epoch = _timestamp_epoch(ended_at)
            activity_epoch = _timestamp_epoch(recorded_activity)
            if ended_at and (activity_epoch is None or ended_epoch is None or activity_epoch <= ended_epoch):
                run["native_terminal"] = _terminal("Hermes", sid, ended_at, str(end_reason or "completed"))
            result.append(run)
        return result
    finally:
        conn.close()
