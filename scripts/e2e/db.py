"""桌面 E2E 共享只读 SQLite 断言与可控故障/夹具注入"""

from __future__ import annotations

from contextlib import closing, contextmanager
import json
from pathlib import Path
import sqlite3
import sys
import time
from typing import Any
import uuid


_PID_DATA_DIRS: dict[int, Path] = {}


def register_pid_data_dir(pid: int, data_dir: Path) -> None:
    _PID_DATA_DIRS[pid] = data_dir


def unregister_pid_data_dir(pid: int) -> None:
    _PID_DATA_DIRS.pop(pid, None)


def database_path(config_home: Path) -> Path:
    return config_home / "Kurobako" / "kurobako.db"


def database_path_for_pid(pid: int) -> Path:
    if (data_dir := _PID_DATA_DIRS.get(pid)) is not None:
        return data_dir / "kurobako.db"
    if sys.platform.startswith("linux"):
        for entry in Path(f"/proc/{pid}/environ").read_bytes().split(b"\0"):
            if entry.startswith(b"KUROBAKO_USER_DATA_DIR="):
                return Path(entry.split(b"=", 1)[1].decode()) / "kurobako.db"
            if entry.startswith(b"XDG_CONFIG_HOME="):
                return database_path(Path(entry.split(b"=", 1)[1].decode()))
    raise RuntimeError(f"process {pid} has no registered user data directory")


def connect_readonly(db_path: Path, *, deadline: float | None = None, timeout: float = 5.0) -> sqlite3.Connection:
    """以只读 URI 模式打开 SQLite，并按可选绝对期限约束锁等待与查询进度"""
    def remaining() -> float:
        if deadline is None:
            return timeout
        if (val := deadline - time.monotonic()) <= 0:
            raise TimeoutError("SQLite read deadline exceeded")
        return val

    try:
        conn = sqlite3.connect(f"{db_path.resolve().as_uri()}?mode=ro", uri=True, timeout=remaining())
    except sqlite3.Error as cause:
        if deadline is not None and time.monotonic() >= deadline:
            raise TimeoutError("SQLite read deadline exceeded") from cause
        raise
    conn.row_factory = sqlite3.Row
    if deadline is not None:
        conn.set_progress_handler(lambda: int(time.monotonic() >= deadline), 100)
    conn.execute(f"PRAGMA busy_timeout = {max(0, int(remaining() * 1000))}")
    return conn


def query_readonly(db_path: Path, sql: str, params: tuple[Any, ...] = (), *, deadline: float | None = None) -> list[dict[str, Any]]:
    conn = connect_readonly(db_path, deadline=deadline)
    try:
        rows = [dict(row) for row in conn.execute(sql, params).fetchall()]
        if deadline is not None and time.monotonic() >= deadline:
            raise TimeoutError("SQLite read deadline exceeded")
        return rows
    except sqlite3.Error as cause:
        if deadline is not None and time.monotonic() >= deadline:
            raise TimeoutError("SQLite read deadline exceeded") from cause
        raise
    finally:
        conn.close()


def read_project_viewport(db_path: Path, project_id: str, *, deadline: float | None = None) -> tuple[float, float, float]:
    rows = query_readonly(db_path, "SELECT viewport_x, viewport_y, viewport_zoom FROM projects WHERE id=?", (project_id,), deadline=deadline)
    if not rows:
        raise AssertionError(f"database has no project {project_id}")
    r = rows[0]
    return (float(r["viewport_x"]), float(r["viewport_y"]), float(r["viewport_zoom"]))


def set_config_save_failure(db_path: Path, enabled: bool) -> None:
    """在 node_config 表安装或切换保存失败触发器，验证 Nodes.UpdateNodeConfig 门禁"""
    with closing(sqlite3.connect(db_path, timeout=5)) as conn:
        conn.execute("CREATE TABLE IF NOT EXISTS e2e_save_failure(id INTEGER PRIMARY KEY CHECK(id=1), enabled INTEGER NOT NULL)")
        conn.execute("INSERT INTO e2e_save_failure(id,enabled) VALUES(1,?) ON CONFLICT(id) DO UPDATE SET enabled=excluded.enabled", (1 if enabled else 0,))
        conn.execute(
            "CREATE TRIGGER IF NOT EXISTS e2e_node_config_save_failure BEFORE INSERT ON node_config "
            "WHEN (SELECT enabled FROM e2e_save_failure WHERE id=1)=1 BEGIN SELECT RAISE(ABORT, 'e2e config save failure'); END"
        )
        conn.commit()


def clear_config_save_failure(db_path: Path) -> None:
    with closing(sqlite3.connect(db_path, timeout=5)) as conn:
        conn.execute("DROP TRIGGER IF EXISTS e2e_node_config_save_failure")
        conn.execute("DROP TABLE IF EXISTS e2e_save_failure")
        conn.commit()


@contextmanager
def config_save_failure(db_path: Path):
    set_config_save_failure(db_path, True)
    try:
        yield
    finally:
        clear_config_save_failure(db_path)


@contextmanager
def fail_position_update(
    db_path: Path, trigger_name: str, project_id: str, node_id: str, *, target_x: float | None = None, message: str = "simulated position save failure"
):
    sp, sn, sm = project_id.replace("'", "''"), node_id.replace("'", "''"), message.replace("'", "''")
    extra = f" AND ABS(NEW.x - {float(target_x)}) < 0.001" if target_x is not None else ""
    with closing(sqlite3.connect(db_path, timeout=5)) as conn:
        conn.execute(
            f"CREATE TRIGGER {trigger_name} BEFORE UPDATE OF x ON canvas_nodes "
            f"WHEN OLD.project_id='{sp}' AND OLD.node_id='{sn}'{extra} BEGIN SELECT RAISE(ABORT, '{sm}'); END"
        )
        conn.commit()
    try:
        yield
    finally:
        with closing(sqlite3.connect(db_path, timeout=5)) as conn:
            conn.execute(f"DROP TRIGGER IF EXISTS {trigger_name}")
            conn.commit()


def insert_task_row(
    db_path: Path, *, project_id: str, node_id: str, node_kind: str = "video", status: str = "queued",
    provider_id: str = "e2e-provider", model_id: str | None = None, input_mode: str | None = None,
    task_id: str | None = None, prompt: str = "", remote_task_id: str = "",
    progress: float = 0.0, error_code: str = "", error_params: dict[str, str] | None = None,
    time_offset_ms: int = 0, execution_snapshot: dict[str, Any] | None = None,
    submit_evidence: str | None = None, cancel_capability: str = "none",
    remote_meta: dict[str, Any] | None = None, next_poll_at: int = 0,
    poll_fail_count: int = 0, finish_reason: str = "",
) -> str:
    now = int(time.time() * 1000) + time_offset_ms
    tid = task_id or f"e2e-task-{uuid.uuid4().hex[:12]}"
    model = model_id or {
        "video": "MiniMax-H3",
        "image": "image-01",
        "audio": "speech-2.8-turbo",
        "text": "MiniMax-M3",
    }.get(node_kind, "image-01")
    mode = input_mode or {
        "video": "text-to-video",
        "image": "text-to-image",
        "audio": "tts",
        "text": "script",
    }.get(node_kind, "script")
    finished = now if status in {"succeeded", "failed", "cancelled", "abandoned"} else 0
    params_json = json.dumps(error_params or {}, ensure_ascii=False, separators=(",", ":"))
    snapshot_json = json.dumps(execution_snapshot or {}, ensure_ascii=False, separators=(",", ":"))
    remote_meta_json = json.dumps(remote_meta or {}, ensure_ascii=False, separators=(",", ":"))
    evidence = submit_evidence if submit_evidence is not None else {
        "pending": "not_sent",
        "submitting": "ambiguous",
        "queued": "accepted",
        "running": "accepted",
        "archiving": "accepted",
        "uncertain": "ambiguous",
        "succeeded": "accepted",
        "failed": "rejected",
        "cancelled": "not_sent",
        "abandoned": "accepted",
    }.get(status, "not_sent")
    with closing(sqlite3.connect(db_path, timeout=5)) as conn:
        conn.execute(
            "INSERT INTO generation_tasks(id,project_id,node_id,node_kind,status,provider_id,model_id,input_mode,"
            "prompt,params_json,execution_snapshot_json,submit_evidence,cancel_capability,remote_task_id,"
            "remote_meta_json,next_poll_at,poll_fail_count,progress,finish_reason,error_code,error_params,"
            "output_asset_id,created_at,updated_at,finished_at) "
            "VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,NULL,?,?,?)",
            (
                tid, project_id, node_id, node_kind, status, provider_id, model, mode,
                prompt, "{}", snapshot_json, evidence, cancel_capability, remote_task_id,
                remote_meta_json, next_poll_at, poll_fail_count, progress, finish_reason,
                error_code, params_json, now, now, finished,
            ),
        )
        conn.commit()
    return tid


def delete_task_row(db_path: Path, task_id: str) -> None:
    with closing(sqlite3.connect(db_path, timeout=5)) as conn:
        conn.execute("DELETE FROM generation_tasks WHERE id=?", (task_id,))
        conn.commit()


@contextmanager
def temporary_task_lock(db_path: Path, **kwargs: Any):
    tid = insert_task_row(db_path, **kwargs)
    try:
        yield tid
    finally:
        delete_task_row(db_path, tid)


def insert_generation_versions(db_path: Path, node_id: str, asset_ids: list[str], *, start_version: int = 1) -> list[dict[str, Any]]:
    base = int(time.time() * 1000)
    versions = [
        {"id": uuid.uuid4().hex.upper(), "version_number": idx, "output_asset_id": aid, "created_at": base + idx}
        for idx, aid in enumerate(asset_ids, start=start_version)
    ]
    with closing(sqlite3.connect(db_path, timeout=5)) as conn:
        row = conn.execute("SELECT project_id FROM nodes WHERE id=?", (node_id,)).fetchone()
        if row is None:
            raise AssertionError(f"database has no node {node_id}")
        conn.executemany(
            "INSERT INTO generation_versions(id,project_id,node_id,task_id,version_number,output_asset_id,created_at) VALUES(?,?,?,NULL,?,?,?)",
            [(v["id"], row[0], node_id, v["version_number"], v["output_asset_id"], v["created_at"]) for v in versions],
        )
        conn.commit()
    return versions


def delete_generation_versions(db_path: Path, version_ids: list[str]) -> None:
    if not version_ids:
        return
    with closing(sqlite3.connect(db_path, timeout=5)) as conn:
        conn.executemany("DELETE FROM generation_versions WHERE id=?", [(vid,) for vid in version_ids])
        conn.commit()


def insert_asset_metadata(
    db_path: Path,
    *,
    asset_id: str,
    project_id: str,
    provider_id: str,
    model_id: str,
    input_mode: str,
    prompt_text: str,
    params_json: str = "{}",
    inputs: list[dict[str, Any]] | None = None,
) -> None:
    now = int(time.time() * 1000)
    prompt_json = json.dumps([{"type": "text", "text": prompt_text}], ensure_ascii=False, separators=(",", ":"))
    with closing(sqlite3.connect(db_path, timeout=5)) as conn:
        conn.execute(
            "INSERT INTO asset_metadata(asset_id,project_id,provider_id,model_id,input_mode,prompt,params_json,created_at) "
            "VALUES(?,?,?,?,?,?,?,?)",
            (asset_id, project_id, provider_id, model_id, input_mode, prompt_json, params_json, now),
        )
        for item in inputs or []:
            blob_id = item.get("input_blob_id") or None
            conn.execute(
                "INSERT INTO asset_metadata_inputs("
                "id,output_asset_id,project_id,slot_index,role,kind,name,input_asset_id,input_blob_id,removed"
                ") VALUES(?,?,?,?,?,?,?,?,?,?)",
                (
                    uuid.uuid4().hex.upper(),
                    asset_id,
                    project_id,
                    int(item["slot_index"]),
                    str(item["role"]),
                    str(item["kind"]),
                    str(item["name"]),
                    str(item["input_asset_id"]),
                    blob_id,
                    1 if item.get("removed") else 0,
                ),
            )
        conn.commit()
