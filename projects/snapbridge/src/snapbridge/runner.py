from __future__ import annotations

import shutil
import threading
import uuid
from concurrent.futures import ThreadPoolExecutor, as_completed
from pathlib import Path
from typing import Any, Callable

from snapbridge.adapters import DestinationAdapter, QuotaExceededError, get_adapter
from snapbridge.ingest import scan_sources
from snapbridge.models import MemorySource, ProcessedItem, ProcessingOptions, ScanSummary
from snapbridge.processor import process_memory_item
from snapbridge.state import StateStore


EventCallback = Callable[[dict[str, Any]], None]


class PipelineRunner:
    """Resumable two-stage orchestrator: Process (overlay + metadata + dedupe) -> Upload (adapter batch)."""

    def __init__(self, store: StateStore):
        self.store = store
        self._lock = threading.RLock()
        self._active_threads: dict[str, threading.Thread] = {}
        self._pause_flags: dict[str, threading.Event] = {}
        self._listeners: dict[str, list[EventCallback]] = {}

    def subscribe(self, job_id: str, callback: EventCallback) -> Callable[[], None]:
        with self._lock:
            self._listeners.setdefault(job_id, []).append(callback)

        def _unsubscribe() -> None:
            with self._lock:
                cbs = self._listeners.get(job_id, [])
                if callback in cbs:
                    cbs.remove(callback)

        return _unsubscribe

    def _emit(self, job_id: str, event_type: str, extra: dict[str, Any] | None = None) -> None:
        snapshot = self.store.get_job_summary(job_id)
        payload = {"type": event_type, "job": snapshot}
        if extra:
            payload.update(extra)
        with self._lock:
            cbs = list(self._listeners.get(job_id, []))
        for cb in cbs:
            try:
                cb(payload)
            except Exception:
                pass

    def create_job_from_paths(
        self,
        *,
        paths: list[str | Path],
        adapter_id: str,
        adapter_config: dict[str, Any],
        options: ProcessingOptions | None = None,
    ) -> tuple[dict[str, Any], ScanSummary]:
        opts = options or ProcessingOptions()
        summary = scan_sources(paths)

        filtered = summary.items
        if opts.media_filter == "images":
            filtered = [i for i in filtered if i.media_type == "Image"]
        elif opts.media_filter == "videos":
            filtered = [i for i in filtered if i.media_type == "Video"]

        job_id = f"job_{uuid.uuid4().hex[:10]}"
        job = self.store.create_job(
            job_id=job_id,
            export_format=summary.export_format,
            sources=summary.sources,
            adapter_id=adapter_id,
            adapter_config=adapter_config,
            options=opts.to_dict(),
            items=filtered,
        )
        return job, summary

    def is_running(self, job_id: str) -> bool:
        with self._lock:
            t = self._active_threads.get(job_id)
            return bool(t and t.is_alive())

    def request_pause(self, job_id: str) -> None:
        with self._lock:
            flag = self._pause_flags.get(job_id)
            if flag:
                flag.set()

    def start_background(self, job_id: str, adapter: DestinationAdapter | None = None) -> None:
        with self._lock:
            if self.is_running(job_id):
                return
            pause_flag = threading.Event()
            self._pause_flags[job_id] = pause_flag
            thread = threading.Thread(
                target=self.run_job,
                args=(job_id,),
                kwargs={"adapter": adapter, "pause_flag": pause_flag},
                daemon=True,
                name=f"snapbridge-{job_id}",
            )
            self._active_threads[job_id] = thread
            thread.start()

    def run_job(
        self,
        job_id: str,
        *,
        adapter: DestinationAdapter | None = None,
        pause_flag: threading.Event | None = None,
    ) -> dict[str, Any]:
        job = self.store.get_job_raw(job_id)
        if not job:
            raise KeyError(f"Job not found: {job_id}")

        stop = pause_flag or threading.Event()
        opts = ProcessingOptions.from_dict(job["options"])
        dest = adapter or get_adapter(job["adapter_id"])
        config = job["adapter_config"]

        validation_errors = dest.validate_config(config, self.store)
        if validation_errors:
            msg = " ".join(validation_errors)
            self.store.update_job_status(job_id, "failed", msg)
            self._emit(job_id, "error", {"message": msg})
            return self.store.get_job_summary(job_id)

        self.store.update_job_status(job_id, "running", None)
        self._emit(job_id, "started")

        staging_dir = self.store.staging_dir / job_id
        staging_dir.mkdir(parents=True, exist_ok=True)

        try:
            # --- Stage 1: Local Processing (overlay compositing + EXIF/QuickTime + dedupe) ---
            pending_rows = self.store.list_items(job_id, status_filter="pending_process", limit=1_000_000)
            if pending_rows:
                self._emit(job_id, "stage", {"stage": "processing", "pending": len(pending_rows)})

                def _process_one(row: dict[str, Any]) -> tuple[str, ProcessedItem | None, str | None]:
                    if stop.is_set():
                        return row["item_key"], None, None
                    src = MemorySource(**row["source"])
                    try:
                        processed = process_memory_item(src, staging_dir, opts)
                        return row["item_key"], processed, None
                    except Exception as exc:
                        return row["item_key"], None, str(exc)

                workers = max(1, min(int(opts.concurrency or 4), 8))
                with ThreadPoolExecutor(max_workers=workers) as pool:
                    futures = [pool.submit(_process_one, row) for row in pending_rows]
                    for fut in as_completed(futures):
                        item_key, processed, err = fut.result()
                        if stop.is_set() and processed is None and err is None:
                            continue
                        if err is not None:
                            self.store.mark_processed(job_id, item_key, status="failed", error=err)
                        elif processed is not None:
                            if opts.deduplicate and self.store.has_processed_sha256(job_id, processed.sha256, item_key):
                                Path(processed.file_path).unlink(missing_ok=True)
                                self.store.mark_processed(
                                    job_id,
                                    item_key,
                                    status="skipped",
                                    sha256=processed.sha256,
                                    error="Duplicate content (SHA-256 matched earlier memory)",
                                )
                            else:
                                self.store.mark_processed(
                                    job_id,
                                    item_key,
                                    status="done",
                                    sha256=processed.sha256,
                                    staged_path=processed.file_path,
                                    staged_filename=processed.filename,
                                    mime_type=processed.mime_type,
                                    size_bytes=processed.size_bytes,
                                    capture_iso=processed.capture_iso,
                                    capture_epoch=processed.capture_epoch,
                                    overlay_merged=processed.overlay_merged,
                                )
                        self._emit(job_id, "progress", {"stage": "processing", "item_key": item_key})

            if stop.is_set():
                self.store.update_job_status(job_id, "paused")
                self._emit(job_id, "paused")
                return self.store.get_job_summary(job_id)

            # --- Stage 2: Destination Adapter Batched Upload ---
            pending_uploads = self.store.list_items(job_id, status_filter="pending_upload", limit=1_000_000)
            if pending_uploads:
                self._emit(job_id, "stage", {"stage": "uploading", "pending": len(pending_uploads)})
                ctx = dest.prepare_run(config, self.store, album_name=opts.album_name)
                batch_size = max(1, int(dest.meta.batch_size or 20))

                for start in range(0, len(pending_uploads), batch_size):
                    if stop.is_set():
                        self.store.update_job_status(job_id, "paused")
                        self._emit(job_id, "paused")
                        return self.store.get_job_summary(job_id)

                    batch_rows = pending_uploads[start : start + batch_size]
                    batch_items: list[ProcessedItem] = []
                    for r in batch_rows:
                        src = r["source"]
                        if not r["staged_path"] or not Path(r["staged_path"]).is_file():
                            self.store.mark_uploaded(
                                job_id,
                                r["item_key"],
                                status="failed",
                                error="Staged file missing on disk; reset & reprocess item.",
                            )
                            continue
                        batch_items.append(
                            ProcessedItem(
                                item_key=r["item_key"],
                                file_path=r["staged_path"],
                                filename=r["staged_filename"],
                                mime_type=r["mime_type"] or "application/octet-stream",
                                media_type=r["media_type"],
                                sha256=r["sha256"] or "",
                                size_bytes=int(r["size_bytes"] or 0),
                                capture_iso=r["capture_iso"],
                                capture_epoch=r["capture_epoch"],
                                latitude=src.get("latitude"),
                                longitude=src.get("longitude"),
                                overlay_merged=bool(r["overlay_merged"]),
                                description="Exported from Snapchat Memories via SnapBridge",
                            )
                        )

                    if not batch_items:
                        continue

                    try:
                        upload_results = dest.upload_batch(batch_items, ctx, self.store)
                    except QuotaExceededError as qerr:
                        self.store.update_job_status(job_id, "quota_paused", str(qerr))
                        self._emit(job_id, "quota_paused", {"message": str(qerr)})
                        return self.store.get_job_summary(job_id)

                    for res in upload_results:
                        self.store.mark_uploaded(
                            job_id,
                            res.item_key,
                            status=res.status,
                            remote_id=res.remote_id,
                            remote_url=res.remote_url,
                            error=res.error,
                        )
                        if res.status in ("done", "skipped") and not opts.keep_staging:
                            staged = next((b.file_path for b in batch_items if b.item_key == res.item_key), None)
                            if staged:
                                Path(staged).unlink(missing_ok=True)
                    self._emit(job_id, "progress", {"stage": "uploading", "batch_count": len(upload_results)})

            summary = self.store.get_job_summary(job_id)
            counts = summary["counts"]
            has_failures = counts["processed_failed"] > 0 or counts["uploaded_failed"] > 0
            final_status = "completed"
            err_msg = (
                f"Completed with {counts['processed_failed'] + counts['uploaded_failed']} failed item(s) — click Retry Failed."
                if has_failures
                else None
            )
            self.store.update_job_status(job_id, final_status, err_msg)
            if not opts.keep_staging and not has_failures:
                shutil.rmtree(staging_dir, ignore_errors=True)
            self._emit(job_id, "completed", {"message": err_msg})
            return self.store.get_job_summary(job_id)

        except Exception as exc:
            self.store.update_job_status(job_id, "failed", str(exc))
            self._emit(job_id, "error", {"message": str(exc)})
            return self.store.get_job_summary(job_id)
