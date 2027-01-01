from __future__ import annotations

from pathlib import Path

import httpx
import pytest
import respx
from PIL import Image

from snapbridge.adapters.base import QuotaExceededError
from snapbridge.adapters.google_photos import (
    GOOGLE_PHOTOS_BASE,
    OAUTH_SETTING_KEY,
    GooglePhotosAdapter,
    parse_google_client_secret_json,
)
from snapbridge.adapters.icloud import ICloudPhotosAdapter
from snapbridge.adapters.immich import ImmichAdapter
from snapbridge.adapters.local import LocalFolderAdapter
from snapbridge.models import ProcessedItem
from snapbridge.state import StateStore


def _make_processed_item(tmp_path: Path, name: str = "2025-07-04_11-30-10_aaaa1111.jpg", key: str = "mem_1") -> ProcessedItem:
    p = tmp_path / name
    Image.new("RGB", (32, 32), (120, 180, 90)).save(p, format="JPEG")
    return ProcessedItem(
        item_key=key,
        file_path=str(p),
        filename=name,
        mime_type="image/jpeg",
        media_type="Image",
        sha256=f"sha_{key}",
        size_bytes=p.stat().st_size,
        capture_iso="2025-07-04T11:30:10-07:00",
        capture_epoch=1751653810.0,
        latitude=34.05,
        longitude=-118.24,
        overlay_merged=False,
        description="Exported from Snapchat Memories via SnapBridge",
    )


def test_local_adapter_organizes_by_year_month(tmp_path: Path) -> None:
    store = StateStore(tmp_path / "data")
    adapter = LocalFolderAdapter()
    out_dir = tmp_path / "export"
    cfg = {"output_dir": str(out_dir), "layout": "year_month"}

    assert adapter.test_connection(cfg, store).ok is True
    ctx = adapter.prepare_run(cfg, store)
    item = _make_processed_item(tmp_path)
    results = adapter.upload_batch([item], ctx, store)
    assert results[0].status == "done"
    expected = out_dir / "2025" / "07" / item.filename
    assert expected.is_file()
    assert abs(expected.stat().st_mtime - item.capture_epoch) < 2.0


def test_icloud_adapter_creates_bundle_on_non_macos(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.setattr("snapbridge.adapters.icloud.sys.platform", "linux")
    store = StateStore(tmp_path / "data")
    adapter = ICloudPhotosAdapter()
    bundle = tmp_path / "icloud_ready"
    cfg = {"bundle_dir": str(bundle), "album_name": "Snapchat Memories", "auto_import_photos_app": True}

    check = adapter.test_connection(cfg, store)
    assert check.ok is True
    assert check.details["auto_import"] is False

    ctx = adapter.prepare_run(cfg, store)
    item = _make_processed_item(tmp_path)
    results = adapter.upload_batch([item], ctx, store)
    assert results[0].status == "done"
    assert (bundle / item.filename).is_file()


@respx.mock
def test_google_photos_adapter_batches_uploads_and_handles_daily_quota(tmp_path: Path) -> None:
    store = StateStore(tmp_path / "data")
    store.set_setting(
        OAUTH_SETTING_KEY,
        {
            "client_id": "cid",
            "client_secret": "csec",
            "access_token": "tok_live",
            "refresh_token": "ref_live",
            "expires_at": 9_999_999_999,
        },
    )

    cid, csec = parse_google_client_secret_json({"web": {"client_id": "id1", "client_secret": "sec1"}})
    assert (cid, csec) == ("id1", "sec1")

    respx.post(f"{GOOGLE_PHOTOS_BASE}/albums").mock(return_value=httpx.Response(200, json={"id": "alb_123"}))
    respx.post(f"{GOOGLE_PHOTOS_BASE}/uploads").mock(
        side_effect=[
            httpx.Response(200, text="upload_tok_1"),
            httpx.Response(200, text="upload_tok_2"),
        ]
    )
    batch_route = respx.post(f"{GOOGLE_PHOTOS_BASE}/mediaItems:batchCreate").mock(
        return_value=httpx.Response(
            200,
            json={
                "newMediaItemResults": [
                    {"status": {"code": 0}, "mediaItem": {"id": "gp_1", "productUrl": "https://photos.google.com/1"}},
                    {"status": {"code": 0}, "mediaItem": {"id": "gp_2", "productUrl": "https://photos.google.com/2"}},
                ]
            },
        )
    )

    with httpx.Client() as client:
        adapter = GooglePhotosAdapter(http_client=client, sleep_fn=lambda _: None)
        ctx = adapter.prepare_run({"album_name": "Snapchat Memories"}, store)
        assert ctx.album_id == "alb_123"

        items = [
            _make_processed_item(tmp_path, "a.jpg", "mem_1"),
            _make_processed_item(tmp_path, "b.jpg", "mem_2"),
        ]
        results = adapter.upload_batch(items, ctx, store)
        assert [r.status for r in results] == ["done", "done"]
        assert batch_route.call_count == 1  # Both committed in a single batchCreate!

        # Verify daily quota triggers clean QuotaExceededError
        respx.post(f"{GOOGLE_PHOTOS_BASE}/uploads").mock(
            return_value=httpx.Response(429, text="Quota exceeded for quota metric 'All requests' per day")
        )
        with pytest.raises(QuotaExceededError):
            adapter.upload_batch([items[0]], ctx, store)


@respx.mock
def test_immich_adapter_uploads_handles_duplicate_and_adds_to_album(tmp_path: Path) -> None:
    store = StateStore(tmp_path / "data")
    cfg = {"server_url": "https://immich.local", "api_key": "secret_key", "album_name": "Snap"}

    respx.get("https://immich.local/api/users/me").mock(return_value=httpx.Response(200, json={"email": "rudy@test"}))
    respx.get("https://immich.local/api/albums").mock(return_value=httpx.Response(200, json=[]))
    respx.post("https://immich.local/api/albums").mock(return_value=httpx.Response(201, json={"id": "im_alb_1"}))
    respx.post("https://immich.local/api/assets").mock(
        side_effect=[
            httpx.Response(201, json={"id": "asset_1", "status": "created"}),
            httpx.Response(200, json={"id": "asset_2", "status": "duplicate"}),
        ]
    )
    album_put = respx.put("https://immich.local/api/albums/im_alb_1/assets").mock(return_value=httpx.Response(200, json=[]))

    with httpx.Client() as client:
        adapter = ImmichAdapter(http_client=client)
        assert adapter.test_connection(cfg, store).ok is True
        ctx = adapter.prepare_run(cfg, store)
        items = [
            _make_processed_item(tmp_path, "a.jpg", "mem_1"),
            _make_processed_item(tmp_path, "b.jpg", "mem_2"),
        ]
        results = adapter.upload_batch(items, ctx, store)
        assert [r.status for r in results] == ["done", "skipped"]
        assert album_put.call_count == 1
