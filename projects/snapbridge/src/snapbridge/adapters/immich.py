from __future__ import annotations

from datetime import datetime, timezone
from pathlib import Path
from typing import Any

import httpx

from snapbridge.adapters.base import (
    AdapterMeta,
    AdapterRunContext,
    ConfigField,
    ConnectionCheckResult,
    DestinationAdapter,
    UploadResult,
)
from snapbridge.models import ProcessedItem
from snapbridge.state import StateStore


class ImmichAdapter(DestinationAdapter):
    """Upload memories directly to a self-hosted Immich server with native dedupe & album support."""

    meta = AdapterMeta(
        id="immich",
        name="Immich",
        tagline="Direct upload to your self-hosted Immich server with automatic SHA-256 deduplication and albums.",
        supports_albums=True,
        batch_size=10,
        fields=[
            ConfigField(
                key="server_url",
                label="Immich Server URL",
                field_type="text",
                required=True,
                placeholder="https://photos.example.com",
                help_text="Base URL of your Immich instance (without trailing /api).",
            ),
            ConfigField(
                key="api_key",
                label="Immich API Key",
                field_type="password",
                required=True,
                placeholder="your-immich-api-key",
                help_text="Generate in Immich → Account Settings → API Keys.",
            ),
            ConfigField(
                key="album_name",
                label="Target Album Name (optional)",
                field_type="text",
                required=False,
                default="Snapchat Memories",
                placeholder="Snapchat Memories",
                help_text="Creates or reuses an Immich album and attaches uploaded memories to it.",
            ),
        ],
        setup_steps=[
            "Open your Immich web UI → Account Settings → API Keys → New API Key.",
            "Paste your Immich server URL and API key below, then click 'Test Connection'.",
        ],
    )

    def __init__(self, http_client: httpx.Client | None = None):
        self._http_client = http_client

    def _client(self) -> tuple[httpx.Client, bool]:
        if self._http_client is not None:
            return self._http_client, False
        return httpx.Client(timeout=180.0), True

    @staticmethod
    def _api_base(config: dict[str, Any]) -> str:
        url = str(config.get("server_url", "")).strip().rstrip("/")
        return url if url.endswith("/api") else f"{url}/api"

    @staticmethod
    def _headers(config: dict[str, Any]) -> dict[str, str]:
        return {"x-api-key": str(config.get("api_key", "")).strip(), "Accept": "application/json"}

    def test_connection(self, config: dict[str, Any], store: StateStore) -> ConnectionCheckResult:
        errors = self.validate_config(config, store)
        if errors:
            return ConnectionCheckResult(ok=False, message=" ".join(errors))
        http, own = self._client()
        try:
            resp = http.get(f"{self._api_base(config)}/users/me", headers=self._headers(config))
            if resp.status_code != 200:
                return ConnectionCheckResult(
                    ok=False,
                    message=f"Immich auth failed (HTTP {resp.status_code}): {resp.text[:200]}",
                )
            user = resp.json()
            label = user.get("email") or user.get("name") or "authenticated user"
            return ConnectionCheckResult(ok=True, message=f"Connected to Immich as {label}.", details={"user": label})
        except Exception as exc:
            return ConnectionCheckResult(ok=False, message=f"Could not reach Immich: {exc}")
        finally:
            if own:
                http.close()

    def prepare_run(
        self,
        config: dict[str, Any],
        store: StateStore,
        album_name: str | None = None,
    ) -> AdapterRunContext:
        target_album = str(config.get("album_name") if config.get("album_name") is not None else (album_name or "")).strip()
        album_id: str | None = None
        if target_album:
            http, own = self._client()
            try:
                base = self._api_base(config)
                headers = self._headers(config)
                list_resp = http.get(f"{base}/albums", headers=headers)
                if list_resp.status_code == 200:
                    for alb in list_resp.json():
                        if alb.get("albumName") == target_album:
                            album_id = alb.get("id")
                            break
                if not album_id:
                    create_resp = http.post(f"{base}/albums", headers=headers, json={"albumName": target_album})
                    if create_resp.status_code < 400:
                        album_id = create_resp.json().get("id")
            finally:
                if own:
                    http.close()
        return AdapterRunContext(config=config, album_name=target_album or None, album_id=album_id)

    def upload_batch(
        self,
        items: list[ProcessedItem],
        ctx: AdapterRunContext,
        store: StateStore,
    ) -> list[UploadResult]:
        if not items:
            return []
        base = self._api_base(ctx.config)
        headers = self._headers(ctx.config)
        http, own = self._client()
        results: list[UploadResult] = []
        asset_ids_for_album: list[str] = []

        try:
            for item in items:
                created_at = item.capture_iso or datetime.now(timezone.utc).isoformat()
                try:
                    data = Path(item.file_path).read_bytes()
                    resp = http.post(
                        f"{base}/assets",
                        headers=headers,
                        data={
                            "deviceAssetId": f"snapbridge-{item.sha256[:24]}",
                            "deviceId": "snapbridge",
                            "fileCreatedAt": created_at,
                            "fileModifiedAt": created_at,
                            "isFavorite": "false",
                        },
                        files={"assetData": (item.filename, data, item.mime_type)},
                    )
                    if resp.status_code >= 400:
                        results.append(
                            UploadResult(
                                item_key=item.item_key,
                                status="failed",
                                error=f"Immich upload failed (HTTP {resp.status_code}): {resp.text[:240]}",
                            )
                        )
                        continue

                    body = resp.json()
                    asset_id = body.get("id")
                    status = "skipped" if body.get("status") == "duplicate" else "done"
                    if asset_id:
                        asset_ids_for_album.append(asset_id)
                    results.append(UploadResult(item_key=item.item_key, status=status, remote_id=asset_id))
                except Exception as exc:
                    results.append(UploadResult(item_key=item.item_key, status="failed", error=str(exc)))

            if ctx.album_id and asset_ids_for_album:
                try:
                    http.put(
                        f"{base}/albums/{ctx.album_id}/assets",
                        headers=headers,
                        json={"ids": asset_ids_for_album},
                    )
                except Exception:
                    pass
        finally:
            if own:
                http.close()

        return results
