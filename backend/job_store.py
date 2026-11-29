import json
import logging
import os
import sqlite3
import uuid
from contextlib import contextmanager
from datetime import datetime, timezone
from typing import Any, Dict, List, Optional

from job_storage import JOBS_DIR, remove_job_dir, should_prune_job

logger = logging.getLogger(__name__)

JOBS_DB_PATH = os.environ.get("JOBS_DB_PATH", os.path.join(JOBS_DIR, "jobs.sqlite"))


def _utcnow_iso() -> str:
    return datetime.now(timezone.utc).isoformat()


def _connect() -> sqlite3.Connection:
    os.makedirs(os.path.dirname(JOBS_DB_PATH), exist_ok=True)
    conn = sqlite3.connect(JOBS_DB_PATH, timeout=30)
    conn.row_factory = sqlite3.Row
    return conn


def _ensure_column(conn: sqlite3.Connection, table: str, column: str, ddl: str) -> None:
    existing = {row["name"] for row in conn.execute(f"PRAGMA table_info({table})").fetchall()}
    if column not in existing:
        conn.execute(f"ALTER TABLE {table} ADD COLUMN {ddl}")


def init_db() -> None:
    with _connect() as conn:
        conn.execute(
            """
            CREATE TABLE IF NOT EXISTS jobs (
                id TEXT PRIMARY KEY,
                cache_key TEXT NOT NULL,
                status TEXT NOT NULL,
                file_infos TEXT NOT NULL,
                error TEXT,
                message TEXT,
                created_at TEXT NOT NULL,
                started_at TEXT,
                finished_at TEXT
            )
            """
        )
        _ensure_column(conn, "jobs", "message", "message TEXT")
        conn.execute(
            "CREATE INDEX IF NOT EXISTS idx_jobs_status_created ON jobs(status, created_at)"
        )
        conn.execute(
            "CREATE INDEX IF NOT EXISTS idx_jobs_cache_key_status ON jobs(cache_key, status)"
        )
        conn.commit()


@contextmanager
def _transaction():
    conn = _connect()
    try:
        conn.execute("BEGIN IMMEDIATE")
        yield conn
        conn.commit()
    except Exception:
        conn.rollback()
        raise
    finally:
        conn.close()


def create_job(
    cache_key: str,
    file_infos: List[Dict[str, Any]],
    job_id: Optional[str] = None,
    message: Optional[str] = "Waiting in queue…",
) -> str:
    if not job_id:
        job_id = str(uuid.uuid4())
    with _connect() as conn:
        conn.execute(
            """
            INSERT INTO jobs (id, cache_key, status, file_infos, message, created_at)
            VALUES (?, ?, 'queued', ?, ?, ?)
            """,
            (job_id, cache_key, json.dumps(file_infos), message, _utcnow_iso()),
        )
        conn.commit()
    return job_id


def find_active_job_by_cache_key(cache_key: str) -> Optional[Dict[str, Any]]:
    with _connect() as conn:
        row = conn.execute(
            """
            SELECT * FROM jobs
            WHERE cache_key = ? AND status IN ('queued', 'running')
            ORDER BY created_at
            LIMIT 1
            """,
            (cache_key,),
        ).fetchone()
    return _row_to_dict(row) if row else None


def get_job(job_id: str) -> Optional[Dict[str, Any]]:
    with _connect() as conn:
        row = conn.execute("SELECT * FROM jobs WHERE id = ?", (job_id,)).fetchone()
    return _row_to_dict(row) if row else None


def get_queue_position(job_id: str) -> Optional[int]:
    """Jobs ahead of this queued job (running + earlier queued). 0 = next."""
    job = get_job(job_id)
    if not job or job["status"] != "queued":
        return None
    with _connect() as conn:
        running = conn.execute(
            "SELECT COUNT(*) AS n FROM jobs WHERE status = 'running'"
        ).fetchone()
        ahead_queued = conn.execute(
            """
            SELECT COUNT(*) AS n FROM jobs
            WHERE status = 'queued' AND created_at < ?
            """,
            (job["created_at"],),
        ).fetchone()
    return int(running["n"] if running else 0) + int(
        ahead_queued["n"] if ahead_queued else 0
    )


def get_active_queue_size() -> int:
    with _connect() as conn:
        row = conn.execute(
            "SELECT COUNT(*) AS n FROM jobs WHERE status IN ('queued', 'running')"
        ).fetchone()
    return int(row["n"] if row else 0)


def queued_status_message(ahead: int, queue_size: int) -> str:
    if ahead <= 0:
        if queue_size <= 1:
            return "Waiting in queue…"
        return f"Next in queue ({queue_size} in queue)…"
    ahead_label = "1 job" if ahead == 1 else f"{ahead} jobs"
    return f"Waiting in queue ({ahead_label} ahead, {queue_size} in queue)…"


def claim_next_job() -> Optional[Dict[str, Any]]:
    with _transaction() as conn:
        row = conn.execute(
            """
            SELECT * FROM jobs
            WHERE status = 'queued'
            ORDER BY created_at
            LIMIT 1
            """
        ).fetchone()
        if not row:
            return None
        started_at = _utcnow_iso()
        updated = conn.execute(
            """
            UPDATE jobs
            SET status = 'running', started_at = ?, message = ?
            WHERE id = ? AND status = 'queued'
            """,
            (started_at, "Starting analysis…", row["id"]),
        )
        if updated.rowcount != 1:
            return None
        job = dict(row)
        job["status"] = "running"
        job["started_at"] = started_at
        job["message"] = "Starting analysis…"
        return _row_to_dict(job)


def update_job_file_infos(job_id: str, file_infos: List[Dict[str, Any]]) -> None:
    with _connect() as conn:
        conn.execute(
            """
            UPDATE jobs
            SET file_infos = ?
            WHERE id = ?
            """,
            (json.dumps(file_infos), job_id),
        )
        conn.commit()


def update_job_message(job_id: str, message: Optional[str]) -> None:
    with _connect() as conn:
        conn.execute(
            """
            UPDATE jobs
            SET message = ?
            WHERE id = ?
            """,
            (message, job_id),
        )
        conn.commit()


def mark_completed(job_id: str) -> None:
    with _connect() as conn:
        conn.execute(
            """
            UPDATE jobs
            SET status = 'completed', finished_at = ?, error = NULL, message = NULL
            WHERE id = ?
            """,
            (_utcnow_iso(), job_id),
        )
        conn.commit()


def mark_failed(job_id: str, error: str) -> None:
    with _connect() as conn:
        conn.execute(
            """
            UPDATE jobs
            SET status = 'failed', finished_at = ?, error = ?, message = NULL
            WHERE id = ?
            """,
            (_utcnow_iso(), error, job_id),
        )
        conn.commit()


def mark_stale_running_jobs_failed(reason: str = "Worker restarted before completion") -> int:
    """Fail any jobs left in running state after a worker restart/crash."""
    finished_at = _utcnow_iso()
    with _connect() as conn:
        updated = conn.execute(
            """
            UPDATE jobs
            SET status = 'failed',
                finished_at = ?,
                error = ?,
                message = NULL
            WHERE status = 'running'
            """,
            (finished_at, reason),
        )
        conn.commit()
    return int(updated.rowcount or 0)


def delete_job(job_id: str) -> None:
    with _connect() as conn:
        conn.execute("DELETE FROM jobs WHERE id = ?", (job_id,))
        conn.commit()
    remove_job_dir(job_id)


def prune_finished_jobs() -> int:
    removed = 0
    with _connect() as conn:
        rows = conn.execute(
            """
            SELECT id, status, finished_at FROM jobs
            WHERE status IN ('completed', 'failed') AND finished_at IS NOT NULL
            """
        ).fetchall()
    for row in rows:
        if should_prune_job(row["status"], row["finished_at"]):
            delete_job(row["id"])
            removed += 1
    if removed:
        logger.info("Pruned %s finished jobs", removed)
    return removed


def _row_to_dict(row: sqlite3.Row) -> Dict[str, Any]:
    keys = row.keys()
    return {
        "id": row["id"],
        "cache_key": row["cache_key"],
        "status": row["status"],
        "file_infos": json.loads(row["file_infos"]),
        "error": row["error"],
        "message": row["message"] if "message" in keys else None,
        "created_at": row["created_at"],
        "started_at": row["started_at"],
        "finished_at": row["finished_at"],
    }


def job_to_api_response(job: Dict[str, Any], result: Optional[Dict[str, Any]] = None) -> Dict[str, Any]:
    response: Dict[str, Any] = {
        "job_id": job["id"],
        "status": job["status"],
        "cache_key": job["cache_key"],
        "created_at": job["created_at"],
        "started_at": job["started_at"],
        "finished_at": job["finished_at"],
        "error": job["error"],
        "message": job.get("message"),
        "files": job["file_infos"],
        "files_received": len(job["file_infos"]),
    }
    if job["status"] == "queued":
        position = get_queue_position(job["id"])
        ahead = position if position is not None else 0
        queue_size = get_active_queue_size()
        response["position"] = ahead
        response["queue_size"] = queue_size
        # Refresh on every poll so the count drops as earlier jobs finish.
        response["message"] = queued_status_message(ahead, queue_size)
    if result is not None:
        response["result"] = result
        response["processing"] = result.get("processing")
        response["cached"] = result.get("cached", False)
        if result.get("files_received") is not None:
            response["files_received"] = result["files_received"]
        if result.get("files") is not None:
            response["files"] = result["files"]
    return response
