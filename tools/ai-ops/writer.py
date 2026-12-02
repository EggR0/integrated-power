"""Crash-safe local note appends with per-destination idempotency."""
import hashlib
import json
import os
from pathlib import Path


def append_destination_once(target, record_id, text, marker_root=None):
    target = Path(target)
    target.parent.mkdir(parents=True, exist_ok=True)
    marker_path = (Path(marker_root) if marker_root else target.parent) / (hashlib.sha256(str(target.resolve()).encode("utf-8")).hexdigest() + ".json")
    marker_path.parent.mkdir(parents=True, exist_ok=True)
    marker = {}
    try:
        marker = json.loads(marker_path.read_text(encoding="utf-8"))
    except (OSError, ValueError):
        marker = {}
    digest = hashlib.sha256(record_id.encode("utf-8")).hexdigest()
    if digest in marker:
        return False
    # The marker is encoded in a hidden HTML comment so a crash after append but
    # before sidecar replacement is recoverable without changing existing bytes.
    token = f"<!-- ai-ops:{digest} -->"
    try:
        with target.open("rb") as existing:
            if token.encode("ascii") in existing.read():
                marker[digest] = True
                _atomic_json(marker_path, marker)
                return False
    except FileNotFoundError:
        pass
    payload = text.rstrip("\r\n") + " " + token + "\n"
    with target.open("ab") as stream:
        if target.exists() and target.stat().st_size:
            with target.open("rb") as check:
                check.seek(-1, os.SEEK_END)
                if check.read(1) not in (b"\n", b"\r"):
                    stream.write(b"\n")
        stream.write(payload.encode("utf-8"))
        stream.flush()
        os.fsync(stream.fileno())
    marker[digest] = True
    _atomic_json(marker_path, marker)
    return True


def _atomic_json(path, value):
    path = Path(path)
    tmp = path.with_name(path.name + ".tmp")
    with tmp.open("w", encoding="utf-8", newline="\n") as stream:
        json.dump(value, stream, ensure_ascii=False, sort_keys=True)
        stream.flush()
        os.fsync(stream.fileno())
    os.replace(tmp, path)


def atomic_json(path, value):
    Path(path).parent.mkdir(parents=True, exist_ok=True)
    _atomic_json(Path(path), value)
