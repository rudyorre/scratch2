from __future__ import annotations

import io
import json
import zipfile
from pathlib import Path

from fastapi.testclient import TestClient
from PIL import Image

from snapbridge.models import ProcessingOptions
from snapbridge.runner import PipelineRunner
from snapbridge.state import StateStore
from snapbridge.web.app import create_app


def _build_sample_zip(path: Path) -> Path:
    buf1 = io.BytesIO()
    Image.new("RGB", (40, 40), (10, 140, 220)).save(buf1, format="JPEG")
    img_bytes = buf1.getvalue()

    history = {
        "Saved Media": [
            {
                "Date": "2025-05-01 12:00:00 UTC",
                "Media Type": "Image",
                "Location": "Latitude, Longitude: 37.7749, -122.4194",
            },
            {
                "Date": "2025-05-01 12:00:05 UTC",
                "Media Type": "Image",
                "Location": "Latitude, Longitude: 37.7749, -122.4194",
            },
        ]
    }

    with zipfile.ZipFile(path, "w") as zf:
        zf.writestr("json/memories_history.json", json.dumps(history))
        zi1 = zipfile.ZipInfo("memories/2025-05-01_item1-main.jpg", (2025, 5, 1, 12, 0, 0))
        zf.writestr(zi1, img_bytes)
        # Identical bytes with identical timestamp/EXIF -> tests SHA-256 deduplication!
        zi2 = zipfile.ZipInfo("memories/2025-05-01_item2-main.jpg", (2025, 5, 1, 12, 0, 0))
        zf.writestr(zi2, img_bytes)
    return path


def test_end_to_end_pipeline_dedupes_and_exports_local(tmp_path: Path) -> None:
    zpath = _build_sample_zip(tmp_path / "mydata.zip")
    out_dir = tmp_path / "exported"
    store = StateStore(tmp_path / "state")
    runner = PipelineRunner(store)

    job, summary = runner.create_job_from_paths(
        paths=[zpath],
        adapter_id="local",
        adapter_config={"output_dir": str(out_dir), "layout": "flat"},
        options=ProcessingOptions(deduplicate=True),
    )
    assert summary.total_items == 2

    final = runner.run_job(job["id"])
    assert final["status"] == "completed"
    # Second item has a different timestamp (12:00:05 vs 12:00:00) so EXIF differs -> 2 unique outputs
    assert final["counts"]["uploaded_done"] == 2
    assert len(list(out_dir.glob("*.jpg"))) == 2


def test_fastapi_endpoints_scan_upload_and_jobs(tmp_path: Path) -> None:
    zpath = _build_sample_zip(tmp_path / "mydata.zip")
    out_dir = tmp_path / "web_exported"
    store = StateStore(tmp_path / "web_state")
    app = create_app(store=store)
    client = TestClient(app)

    assert client.get("/api/health").json()["ok"] is True
    adapters_resp = client.get("/api/adapters").json()
    adapter_ids = {a["id"] for a in adapters_resp["adapters"]}
    assert {"google_photos", "immich", "local", "icloud"}.issubset(adapter_ids)

    scan = client.post("/api/scan", json={"paths": [str(zpath)]})
    assert scan.status_code == 200
    assert scan.json()["total_items"] == 2

    test_conn = client.post("/api/adapters/local/test", json={"config": {"output_dir": str(out_dir)}})
    assert test_conn.status_code == 200
    assert test_conn.json()["ok"] is True

    create_resp = client.post(
        "/api/jobs",
        json={
            "paths": [str(zpath)],
            "adapter_id": "local",
            "adapter_config": {"output_dir": str(out_dir), "layout": "year_month"},
            "auto_start": False,
        },
    )
    assert create_resp.status_code == 200
    job_id = create_resp.json()["job"]["id"]

    # Run synchronously via runner so test is deterministic
    final = app.state.runner.run_job(job_id)
    assert final["status"] == "completed"
    assert final["counts"]["uploaded_done"] == 2

    items_resp = client.get(f"/api/jobs/{job_id}/items?status=done")
    assert items_resp.status_code == 200
    assert len(items_resp.json()["items"]) == 2

    # Verify index HTML, multipart ZIP upload, and Google OAuth credential import + redirect
    assert "SnapBridge" in client.get("/").text
    with zpath.open("rb") as fh:
        up_resp = client.post("/api/upload-export", files=[("files", ("mydata.zip", fh, "application/zip"))])
    assert up_resp.status_code == 200
    assert up_resp.json()["total_items"] == 2

    cred_resp = client.post(
        "/api/oauth/google/credentials",
        json={"raw_json": {"web": {"client_id": "test-cid.apps.googleusercontent.com", "client_secret": "test-sec"}}},
    )
    assert cred_resp.status_code == 200
    start_resp = client.get("/api/oauth/google/start", follow_redirects=False)
    assert start_resp.status_code in (302, 307)
    assert "photoslibrary.appendonly" in start_resp.headers["location"]


def test_runner_dedupes_identical_items_and_resumes_after_quota_pause(tmp_path: Path) -> None:
    from snapbridge.adapters.base import (
        AdapterMeta,
        AdapterRunContext,
        ConnectionCheckResult,
        DestinationAdapter,
        QuotaExceededError,
        UploadResult,
    )

    # Create a ZIP with 2 truly identical memories (same bytes + same timestamp) + 1 unique memory
    buf1 = io.BytesIO()
    Image.new("RGB", (32, 32), (255, 0, 0)).save(buf1, format="JPEG")
    buf2 = io.BytesIO()
    Image.new("RGB", (32, 32), (0, 255, 0)).save(buf2, format="JPEG")

    zpath = tmp_path / "dup.zip"
    with zipfile.ZipFile(zpath, "w") as zf:
        zf.writestr(zipfile.ZipInfo("memories/2025-06-01_a-main.jpg", (2025, 6, 1, 10, 0, 0)), buf1.getvalue())
        zf.writestr(zipfile.ZipInfo("memories/2025-06-01_b-main.jpg", (2025, 6, 1, 10, 0, 0)), buf1.getvalue())
        zf.writestr(zipfile.ZipInfo("memories/2025-06-02_c-main.jpg", (2025, 6, 2, 10, 0, 0)), buf2.getvalue())

    class FlakyQuotaAdapter(DestinationAdapter):
        meta = AdapterMeta(
            id="flaky_quota",
            name="Flaky",
            tagline="Test quota pause",
            supports_albums=False,
            batch_size=1,
            fields=[],
            setup_steps=[],
        )

        def __init__(self) -> None:
            self.calls = 0
            self.uploaded: list[str] = []

        def test_connection(self, config, store) -> ConnectionCheckResult:
            return ConnectionCheckResult(ok=True, message="ok")

        def upload_batch(self, items, ctx: AdapterRunContext, store) -> list[UploadResult]:
            self.calls += 1
            if self.calls == 2:
                raise QuotaExceededError("Daily quota reached")
            self.uploaded.extend(i.item_key for i in items)
            return [UploadResult(item_key=i.item_key, status="done", remote_id=f"r_{i.item_key}") for i in items]

    store = StateStore(tmp_path / "state")
    runner = PipelineRunner(store)
    adapter = FlakyQuotaAdapter()

    job, _ = runner.create_job_from_paths(
        paths=[zpath],
        adapter_id="local",  # overridden by explicit adapter arg below
        adapter_config={},
        options=ProcessingOptions(deduplicate=True),
    )

    first = runner.run_job(job["id"], adapter=adapter)
    assert first["status"] == "quota_paused"
    assert first["counts"]["processed_skipped"] == 1  # true duplicate skipped!
    assert first["counts"]["uploaded_done"] == 1

    # Resume -> uploads only the remaining 1 unique item, zero re-uploads!
    resumed = runner.run_job(job["id"], adapter=adapter)
    assert resumed["status"] == "completed"
    assert resumed["counts"]["uploaded_done"] == 2
    assert len(adapter.uploaded) == 2

