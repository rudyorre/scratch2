from __future__ import annotations

import json
import os
import sqlite3
import threading
from datetime import datetime, timezone
from pathlib import Path
from typing import Any

from snapbridge.models import MemorySource

SCHEMA = """
PRAGMA journal_mode = WAL;
PRAGMA foreign_keys = ON;

CREATE TABLE IF NOT EXISTS jobs (
    id TEXT PRIMARY KEY,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL,
    status TEXT NOT NULL, -- scanning | ready | running | paused | quota_paused | completed | failed | cancelled
    export_format TEXT NOT NULL,
    sources_json TEXT NOT NULL,
    adapter_id TEXT NOT NULL,
    adapter_config_json TEXT NOT NULL,
    options_json TEXT NOT NULL,
    total_items INTEGER NOT NULL DEFAULT 0,
    error_message TEXT
);

CREATE TABLE IF NOT EXISTS items (
    job_id TEXT NOT NULL,
    item_key TEXT NOT NULL,
    source_json TEXT NOT NULL,
    media_type TEXT NOT NULL,
    capture_utc TEXT,
    has_overlay INTEGER NOT NULL DEFAULT 0,
    sha256 TEXT,
    staged_path TEXT,
    staged_filename TEXT,
    mime_type TEXT,
    size_bytes INTEGER,
    capture_iso TEXT,
    capture_epoch REAL,
    overlay_merged INTEGER NOT NULL DEFAULT 0,
    process_status TEXT NOT NULL DEFAULT 'pending', -- pending | done | failed | skipped
    upload_status TEXT NOT NULL DEFAULT 'pending',  -- pending | done | failed | skipped
    remote_id TEXT,
    remote_url TEXT,
    error TEXT,
    updated_at TEXT NOT NULL,
    PRIMARY KEY (job_id, item_key),
    FOREIGN KEY (job_id) REFERENCES jobs(id) ON DELETE CASCADE
);

CREATE INDEX IF NOT EXISTS idx_items_job_status ON items(job_id, process_status, upload_status);
CREATE INDEX IF NOT EXISTS idx_items_job_sha256 ON items(job_id, sha256);

CREATE TABLE IF NOT EXISTS settings (
    key TEXT PRIMARY KEY,
    value_json TEXT NOT NULL,
    updated_at TEXT NOT NULL
);
"""


def default_data_dir() -> Path:
    env = os.environ.get("SNAPBRIDGE_DATA_DIR")
    if env:
        return Path(env).expanduser().resolve()
    xdg = os.environ.get("XDG_DATA_HOME")
    base = Path(xdg).expanduser() if xdg else Path.home() / ".local" / "share"
    return (base / "snapbridge").resolve()


def utc_now_iso() -> str:
    return datetime.now(timezone.utc).isoformat(timespec="seconds")


class StateStore:
    """Thread-safe SQLite WAL ledger for resumable jobs, item tracking, and local adapter secrets."""

    def __init__(self, data_dir: Path | None = None):
        self.data_dir = (data_dir or default_data_dir()).resolve()
        self.data_dir.mkdir(parents=True, exist_ok=True)
        self.uploads_dir = self.data_dir / "uploads"
        self.staging_dir = self.data_dir / "staging"
        self.uploads_dir.mkdir(parents=True, exist_ok=True)
        self.staging_dir.mkdir(parents=True, exist_ok=True)
        self.db_path = self.data_dir / "snapbridge.db"
        self._lock = threading.RLock()
        self._init_db()

    def _connect(self) -> sqlite3.Connection:
        conn = sqlite3.connect(self.db_path, timeout=30.0)
        conn.row_factory = sqlite3.Row
        return conn

    def _init_db(self) -> None:
        with self._lock, self._connect() as conn:
            conn.executescript(SCHEMA)
        try:
            os.chmod(self.db_path, 0o600)
        except OSError:
            pass

    # --- Settings / Secrets (stored locally with 0600 db perms) ---

    def get_setting(self, key: str, default: Any = None) -> Any:
        with self._lock, self._connect() as conn:
            row = conn.execute("SELECT value_json FROM settings WHERE key = ?", (key,)).fetchone()
            if row is None:
                return default
            return json.loads(row["value_json"])

    def set_setting(self, key: str, value: Any) -> None:
        now = utc_now_iso()
        with self._lock, self._connect() as conn:
            conn.execute(
                """
                INSERT INTO settings (key, value_json, updated_at)
                VALUES (?, ?, ?)
                ON CONFLICT(key) DO UPDATE SET value_json = excluded.value_json, updated_at = excluded.updated_at
                """,
                (key, json.dumps(value), now),
            )

    def delete_setting(self, key: str) -> None:
        with self._lock, self._connect() as conn:
            conn.execute("DELETE FROM settings WHERE key = ?", (key,))

    # --- Jobs ---

    def create_job(
        self,
        *,
        job_id: str,
        export_format: str,
        sources: list[str],
        adapter_id: str,
        adapter_config: dict[str, Any],
        options: dict[str, Any],
        items: list[MemorySource],
    ) -> dict[str, Any]:
        now = utc_now_iso()
        with self._lock, self._connect() as conn:
            conn.execute(
                """
                INSERT INTO jobs (
                    id, created_at, updated_at, status, export_format,
                    sources_json, adapter_id, adapter_config_json, options_json, total_items
                ) VALUES (?, ?, ?, 'ready', ?, ?, ?, ?, ?, ?)
                """,
                (
                    job_id,
                    now,
                    now,
                    export_format,
                    json.dumps(sources),
                    adapter_id,
                    json.dumps(adapter_config),
                    json.dumps(options),
                    len(items),
                ),
            )
            conn.executemany(
                """
                INSERT INTO items (
                    job_id, item_key, source_json, media_type, capture_utc,
                    has_overlay, updated_at
                ) VALUES (?, ?, ?, ?, ?, ?, ?)
                """,
                [
                    (
                        job_id,
                        item.item_key,
                        json.dumps(item.to_dict()),
                        item.media_type,
                        item.capture_utc,
                        1 if item.has_overlay() else 0,
                        now,
                    )
                    for item in items
                ],
            )
        return self.get_job_summary(job_id)

    def update_job_status(self, job_id: str, status: str, error_message: str | None = None) -> None:
        now = utc_now_iso()
        with self._lock, self._connect() as conn:
            conn.execute(
                "UPDATE jobs SET status = ?, error_message = ?, updated_at = ? WHERE id = ?",
                (status, error_message, now, job_id),
            )

    def update_job_adapter(self, job_id: str, adapter_id: str, adapter_config: dict[str, Any]) -> None:
        now = utc_now_iso()
        with self._lock, self._connect() as conn:
            conn.execute(
                "UPDATE jobs SET adapter_id = ?, adapter_config_json = ?, updated_at = ? WHERE id = ?",
                (adapter_id, json.dumps(adapter_config), now, job_id),
            )

    def get_job_raw(self, job_id: str) -> dict[str, Any] | None:
        with self._lock, self._connect() as conn:
            row = conn.execute("SELECT * FROM jobs WHERE id = ?", (job_id,)).fetchone()
            if not row:
                return None
            d = dict(row)
            d["sources"] = json.loads(d.pop("sources_json"))
            d["adapter_config"] = json.loads(d.pop("adapter_config_json"))
            d["options"] = json.loads(d.pop("options_json"))
            return d

    def get_job_summary(self, job_id: str) -> dict[str, Any]:
        job = self.get_job_raw(job_id)
        if not job:
            raise KeyError(f"Job not found: {job_id}")
        with self._lock, self._connect() as conn:
            counts = conn.execute(
                """
                SELECT
                    COUNT(*) AS total,
                    SUM(CASE WHEN process_status = 'done' THEN 1 ELSE 0 END) AS processed_done,
                    SUM(CASE WHEN process_status = 'failed' THEN 1 ELSE 0 END) AS processed_failed,
                    SUM(CASE WHEN process_status = 'skipped' THEN 1 ELSE 0 END) AS processed_skipped,
                    SUM(CASE WHEN upload_status = 'done' THEN 1 ELSE 0 END) AS uploaded_done,
                    SUM(CASE WHEN upload_status = 'failed' THEN 1 ELSE 0 END) AS uploaded_failed,
                    SUM(CASE WHEN upload_status = 'skipped' THEN 1 ELSE 0 END) AS uploaded_skipped,
                    SUM(CASE WHEN overlay_merged = 1 THEN 1 ELSE 0 END) AS overlays_merged
                FROM items
                WHERE job_id = ?
                """,
                (job_id,),
            ).fetchone()
        job["counts"] = {k: int(counts[k] or 0) for k in counts.keys()}
        # Redact secret fields from adapter_config in public snapshots
        safe_cfg = {
            k: ("***" if any(s in k.lower() for s in ("secret", "key", "token", "password")) and v else v)
            for k, v in job["adapter_config"].items()
        }
        job["adapter_config"] = safe_cfg
        return job

    def list_jobs(self, limit: int = 20) -> list[dict[str, Any]]:
        with self._lock, self._connect() as conn:
            rows = conn.execute(
                "SELECT id FROM jobs ORDER BY created_at DESC LIMIT ?", (limit,)
            ).fetchall()
        return [self.get_job_summary(r["id"]) for r in rows]

    # --- Items ---

    def list_items(
        self,
        job_id: str,
        *,
        status_filter: str | None = None,
        limit: int = 200,
        offset: int = 0,
    ) -> list[dict[str, Any]]:
        clauses = ["job_id = ?"]
        params: list[Any] = [job_id]
        if status_filter == "failed":
            clauses.append("(process_status = 'failed' OR upload_status = 'failed')")
        elif status_filter == "pending_process":
            clauses.append("process_status = 'pending'")
        elif status_filter == "pending_upload":
            clauses.append("process_status = 'done' AND upload_status = 'pending'")
        elif status_filter == "done":
            clauses.append("upload_status = 'done'")
        elif status_filter == "skipped":
            clauses.append("(process_status = 'skipped' OR upload_status = 'skipped')")

        sql = f"SELECT * FROM items WHERE {' AND '.join(clauses)} ORDER BY rowid ASC LIMIT ? OFFSET ?"
        params.extend([limit, offset])
        with self._lock, self._connect() as conn:
            rows = conn.execute(sql, params).fetchall()
        result = []
        for row in rows:
            d = dict(row)
            d["source"] = json.loads(d.pop("source_json"))
            result.append(d)
        return result

    def has_processed_sha256(self, job_id: str, sha256: str, exclude_key: str) -> bool:
        with self._lock, self._connect() as conn:
            row = conn.execute(
                """
                SELECT 1 FROM items
                WHERE job_id = ? AND sha256 = ? AND item_key != ? AND process_status = 'done'
                LIMIT 1
                """,
                (job_id, sha256, exclude_key),
            ).fetchone()
            return row is not None

    def mark_processed(
        self,
        job_id: str,
        item_key: str,
        *,
        status: str,
        sha256: str | None = None,
        staged_path: str | None = None,
        staged_filename: str | None = None,
        mime_type: str | None = None,
        size_bytes: int | None = None,
        capture_iso: str | None = None,
        capture_epoch: float | None = None,
        overlay_merged: bool = False,
        error: str | None = None,
    ) -> None:
        now = utc_now_iso()
        upload_status = "skipped" if status == "skipped" else "pending"
        with self._lock, self._connect() as conn:
            conn.execute(
                """
                UPDATE items SET
                    process_status = ?,
                    upload_status = CASE WHEN upload_status = 'done' THEN 'done' ELSE ? END,
                    sha256 = COALESCE(?, sha256),
                    staged_path = COALESCE(?, staged_path),
                    staged_filename = COALESCE(?, staged_filename),
                    mime_type = COALESCE(?, mime_type),
                    size_bytes = COALESCE(?, size_bytes),
                    capture_iso = COALESCE(?, capture_iso),
                    capture_epoch = COALESCE(?, capture_epoch),
                    overlay_merged = ?,
                    error = ?,
                    updated_at = ?
                WHERE job_id = ? AND item_key = ?
                """,
                (
                    status,
                    upload_status,
                    sha256,
                    staged_path,
                    staged_filename,
                    mime_type,
                    size_bytes,
                    capture_iso,
                    capture_epoch,
                    1 if overlay_merged else 0,
                    error,
                    now,
                    job_id,
                    item_key,
                ),
            )

    def mark_uploaded(
        self,
        job_id: str,
        item_key: str,
        *,
        status: str,
        remote_id: str | None = None,
        remote_url: str | None = None,
        error: str | None = None,
    ) -> None:
        now = utc_now_iso()
        with self._lock, self._connect() as conn:
            conn.execute(
                """
                UPDATE items SET
                    upload_status = ?,
                    remote_id = COALESCE(?, remote_id),
                    remote_url = COALESCE(?, remote_url),
                    error = ?,
                    updated_at = ?
                WHERE job_id = ? AND item_key = ?
                """,
                (status, remote_id, remote_url, error, now, job_id, item_key),
            )

    def reset_failed_items(self, job_id: str) -> int:
        now = utc_now_iso()
        with self._lock, self._connect() as conn:
            cur = conn.execute(
                """
                UPDATE items SET
                    process_status = CASE WHEN process_status = 'failed' THEN 'pending' ELSE process_status END,
                    upload_status = CASE WHEN upload_status = 'failed' THEN 'pending' ELSE upload_status END,
                    error = NULL,
                    updated_at = ?
                WHERE job_id = ? AND (process_status = 'failed' OR upload_status = 'failed')
                """,
                (now, job_id),
            )
            return cur.rowcount
