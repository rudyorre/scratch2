from __future__ import annotations

import random
import time
import urllib.parse
from pathlib import Path
from typing import Any

import httpx

from snapbridge.adapters.base import (
    AdapterMeta,
    AdapterRunContext,
    ConfigField,
    ConnectionCheckResult,
    DestinationAdapter,
    QuotaExceededError,
    UploadResult,
)
from snapbridge.models import ProcessedItem
from snapbridge.state import StateStore

GOOGLE_AUTH_URL = "https://accounts.google.com/o/oauth2/v2/auth"
GOOGLE_TOKEN_URL = "https://oauth2.googleapis.com/token"
GOOGLE_PHOTOS_BASE = "https://photoslibrary.googleapis.com/v1"
GOOGLE_PHOTOS_SCOPE = "https://www.googleapis.com/auth/photoslibrary.appendonly"
OAUTH_SETTING_KEY = "google_photos_oauth"
ALBUM_CACHE_KEY = "google_photos_albums"


def build_google_auth_url(client_id: str, redirect_uri: str, state: str) -> str:
    params = {
        "client_id": client_id,
        "redirect_uri": redirect_uri,
        "response_type": "code",
        "scope": GOOGLE_PHOTOS_SCOPE,
        "access_type": "offline",
        "prompt": "consent",
        "state": state,
    }
    return f"{GOOGLE_AUTH_URL}?{urllib.parse.urlencode(params)}"


def exchange_google_code(
    *,
    client_id: str,
    client_secret: str,
    code: str,
    redirect_uri: str,
    client: httpx.Client | None = None,
) -> dict[str, Any]:
    own_client = client is None
    http = client or httpx.Client(timeout=30.0)
    try:
        resp = http.post(
            GOOGLE_TOKEN_URL,
            data={
                "code": code,
                "client_id": client_id,
                "client_secret": client_secret,
                "redirect_uri": redirect_uri,
                "grant_type": "authorization_code",
            },
        )
        resp.raise_for_status()
        payload = resp.json()
        payload["expires_at"] = time.time() + int(payload.get("expires_in", 3600)) - 60
        return payload
    finally:
        if own_client:
            http.close()


def refresh_google_token(
    *,
    client_id: str,
    client_secret: str,
    refresh_token: str,
    client: httpx.Client | None = None,
) -> dict[str, Any]:
    own_client = client is None
    http = client or httpx.Client(timeout=30.0)
    try:
        resp = http.post(
            GOOGLE_TOKEN_URL,
            data={
                "client_id": client_id,
                "client_secret": client_secret,
                "refresh_token": refresh_token,
                "grant_type": "refresh_token",
            },
        )
        resp.raise_for_status()
        payload = resp.json()
        payload["expires_at"] = time.time() + int(payload.get("expires_in", 3600)) - 60
        payload.setdefault("refresh_token", refresh_token)
        return payload
    finally:
        if own_client:
            http.close()


def parse_google_client_secret_json(raw: dict[str, Any]) -> tuple[str, str]:
    block = raw.get("installed") or raw.get("web") or raw
    client_id = (block.get("client_id") or "").strip()
    client_secret = (block.get("client_secret") or "").strip()
    if not client_id or not client_secret:
        raise ValueError("JSON must contain 'client_id' and 'client_secret' (Google OAuth Desktop/Web client JSON).")
    return client_id, client_secret


class GooglePhotosAdapter(DestinationAdapter):
    """Upload memories via Google Photos Library API (appendonly) with 50-item batchCreate & quota pause."""

    meta = AdapterMeta(
        id="google_photos",
        name="Google Photos",
        tagline="Direct append-only upload via Google Photos Library API with album support and quota-safe resume.",
        supports_albums=True,
        batch_size=25,  # Google allows up to 50 per batchCreate; 25 keeps retry windows tight.
        fields=[
            ConfigField(
                key="client_id",
                label="Google OAuth Client ID",
                field_type="text",
                required=False,
                placeholder="123456789-abc.apps.googleusercontent.com",
                help_text="From Google Cloud Console (or import client_secret_*.json below).",
            ),
            ConfigField(
                key="client_secret",
                label="Google OAuth Client Secret",
                field_type="password",
                required=False,
                placeholder="GOCSPX-...",
                help_text="Stored locally in your 0600 SQLite database, never uploaded anywhere.",
            ),
            ConfigField(
                key="album_name",
                label="Target Album Name (optional)",
                field_type="text",
                required=False,
                default="Snapchat Memories",
                placeholder="Snapchat Memories",
                help_text="Leave blank to upload straight to your main library without creating an album.",
            ),
            ConfigField(
                key="max_retries",
                label="Rate-Limit Retries",
                field_type="text",
                required=False,
                default="4",
                help_text="Exponential backoff attempts on HTTP 429 before pausing for daily quota.",
            ),
        ],
        setup_steps=[
            "Open Google Cloud Console → Create/select a project → Enable 'Photos Library API'.",
            "Go to Google Auth Platform → Audience → Add your Google email under 'Test users' (keeps setup instant without public app review).",
            "Go to Clients → Create OAuth Client ID → choose 'Web application' → add Authorized Redirect URI: http://127.0.0.1:8788/api/oauth/google/callback",
            "Download the JSON (or copy Client ID & Client Secret), paste below, and click 'Connect Google Photos'.",
        ],
    )

    def __init__(self, http_client: httpx.Client | None = None, sleep_fn=time.sleep):
        self._http_client = http_client
        self._sleep = sleep_fn

    def _client(self) -> tuple[httpx.Client, bool]:
        if self._http_client is not None:
            return self._http_client, False
        return httpx.Client(timeout=180.0), True

    def _get_credentials(self, config: dict[str, Any], store: StateStore) -> dict[str, Any]:
        saved = store.get_setting(OAUTH_SETTING_KEY) or {}
        return {
            "client_id": config.get("client_id") or saved.get("client_id") or "",
            "client_secret": config.get("client_secret") or saved.get("client_secret") or "",
            "access_token": config.get("access_token") or saved.get("access_token") or "",
            "refresh_token": config.get("refresh_token") or saved.get("refresh_token") or "",
            "expires_at": saved.get("expires_at", 0),
        }

    def _ensure_access_token(self, config: dict[str, Any], store: StateStore, http: httpx.Client) -> str:
        creds = self._get_credentials(config, store)
        if creds["access_token"] and (not creds["expires_at"] or time.time() < float(creds["expires_at"])):
            return creds["access_token"]
        if creds["refresh_token"] and creds["client_id"] and creds["client_secret"]:
            refreshed = refresh_google_token(
                client_id=creds["client_id"],
                client_secret=creds["client_secret"],
                refresh_token=creds["refresh_token"],
                client=http,
            )
            merged = {**creds, **refreshed}
            store.set_setting(OAUTH_SETTING_KEY, merged)
            return merged["access_token"]
        if creds["access_token"]:
            return creds["access_token"]
        raise RuntimeError(
            "Google Photos is not connected yet. Paste your OAuth Client ID/Secret and click 'Connect Google Photos'."
        )

    def validate_config(self, config: dict[str, Any], store: StateStore) -> list[str]:
        creds = self._get_credentials(config, store)
        if not creds["access_token"] and not creds["refresh_token"]:
            return ["Google Photos OAuth is not connected yet. Complete 'Connect Google Photos' first."]
        return []

    def _request_with_backoff(
        self,
        http: httpx.Client,
        method: str,
        url: str,
        *,
        max_retries: int = 4,
        **kwargs: Any,
    ) -> httpx.Response:
        last_resp: httpx.Response | None = None
        for attempt in range(max_retries + 1):
            resp = http.request(method, url, **kwargs)
            last_resp = resp
            if resp.status_code < 400:
                return resp
            if resp.status_code == 429:
                body_lower = resp.text.lower()
                if "quota" in body_lower and ("day" in body_lower or "daily" in body_lower):
                    raise QuotaExceededError(
                        "Google Photos daily API quota reached (10,000 requests/day). "
                        "Progress is saved — resume this job tomorrow to continue seamlessly."
                    )
                if attempt < max_retries:
                    delay = min(30.0, (2 ** attempt) + random.uniform(0.1, 0.7))
                    self._sleep(delay)
                    continue
                raise QuotaExceededError(
                    "Google Photos rate limit persisted after retries (HTTP 429). "
                    "Paused safely — click Resume later to continue."
                )
            if resp.status_code >= 500 and attempt < max_retries:
                self._sleep(min(20.0, (2 ** attempt) + 0.3))
                continue
            return resp
        assert last_resp is not None
        return last_resp

    def test_connection(self, config: dict[str, Any], store: StateStore) -> ConnectionCheckResult:
        http, own = self._client()
        try:
            token = self._ensure_access_token(config, store, http)
            # Verify token via Google's tokeninfo endpoint without mutating library
            resp = http.get("https://oauth2.googleapis.com/tokeninfo", params={"access_token": token})
            if resp.status_code != 200:
                return ConnectionCheckResult(
                    ok=False,
                    message=f"OAuth token check failed (HTTP {resp.status_code}). Reconnect Google Photos.",
                )
            info = resp.json()
            scope = info.get("scope", "")
            if "photoslibrary.appendonly" not in scope and "photoslibrary" not in scope:
                return ConnectionCheckResult(
                    ok=False,
                    message="Connected token is missing the photoslibrary.appendonly scope. Please reconnect.",
                )
            return ConnectionCheckResult(
                ok=True,
                message="Connected to Google Photos (append-only scope verified).",
                details={"expires_in": info.get("expires_in"), "scope": scope},
            )
        except Exception as exc:
            return ConnectionCheckResult(ok=False, message=str(exc))
        finally:
            if own:
                http.close()

    def prepare_run(
        self,
        config: dict[str, Any],
        store: StateStore,
        album_name: str | None = None,
    ) -> AdapterRunContext:
        target_album = (config.get("album_name") if config.get("album_name") is not None else album_name) or ""
        target_album = str(target_album).strip()
        album_id: str | None = None

        if target_album:
            cache = store.get_setting(ALBUM_CACHE_KEY) or {}
            album_id = cache.get(target_album)
            if not album_id:
                http, own = self._client()
                try:
                    token = self._ensure_access_token(config, store, http)
                    resp = self._request_with_backoff(
                        http,
                        "POST",
                        f"{GOOGLE_PHOTOS_BASE}/albums",
                        headers={"Authorization": f"Bearer {token}", "Content-Type": "application/json"},
                        json={"album": {"title": target_album}},
                    )
                    if resp.status_code < 400:
                        album_id = resp.json().get("id")
                        if album_id:
                            cache[target_album] = album_id
                            store.set_setting(ALBUM_CACHE_KEY, cache)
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
        max_retries = int(ctx.config.get("max_retries") or 4)
        http, own = self._client()
        results_by_key: dict[str, UploadResult] = {}
        staged_tokens: list[tuple[ProcessedItem, str]] = []

        try:
            token = self._ensure_access_token(ctx.config, store, http)

            # Step 1: Upload raw bytes for each item -> uploadToken
            for item in items:
                try:
                    data = Path(item.file_path).read_bytes()
                    resp = self._request_with_backoff(
                        http,
                        "POST",
                        f"{GOOGLE_PHOTOS_BASE}/uploads",
                        max_retries=max_retries,
                        headers={
                            "Authorization": f"Bearer {token}",
                            "Content-Type": "application/octet-stream",
                            "X-Goog-Upload-Content-Type": item.mime_type,
                            "X-Goog-Upload-Protocol": "raw",
                            "X-Goog-Upload-File-Name": item.filename,
                        },
                        content=data,
                    )
                    if resp.status_code >= 400:
                        results_by_key[item.item_key] = UploadResult(
                            item_key=item.item_key,
                            status="failed",
                            error=f"Upload bytes failed (HTTP {resp.status_code}): {resp.text[:240]}",
                        )
                    else:
                        staged_tokens.append((item, resp.text.strip()))
                except QuotaExceededError:
                    raise
                except Exception as exc:
                    results_by_key[item.item_key] = UploadResult(
                        item_key=item.item_key,
                        status="failed",
                        error=str(exc),
                    )

            # Step 2: Commit up to 50 tokens in one mediaItems:batchCreate call
            for start in range(0, len(staged_tokens), 50):
                chunk = staged_tokens[start : start + 50]
                body: dict[str, Any] = {
                    "newMediaItems": [
                        {
                            "description": item.description,
                            "simpleMediaItem": {
                                "fileName": item.filename,
                                "uploadToken": upload_token,
                            },
                        }
                        for item, upload_token in chunk
                    ]
                }
                if ctx.album_id:
                    body["albumId"] = ctx.album_id

                resp = self._request_with_backoff(
                    http,
                    "POST",
                    f"{GOOGLE_PHOTOS_BASE}/mediaItems:batchCreate",
                    max_retries=max_retries,
                    headers={"Authorization": f"Bearer {token}", "Content-Type": "application/json"},
                    json=body,
                )
                if resp.status_code >= 400:
                    err = f"batchCreate failed (HTTP {resp.status_code}): {resp.text[:240]}"
                    for item, _ in chunk:
                        results_by_key[item.item_key] = UploadResult(item_key=item.item_key, status="failed", error=err)
                    continue

                api_results = resp.json().get("newMediaItemResults", [])
                for idx, (item, _) in enumerate(chunk):
                    entry = api_results[idx] if idx < len(api_results) else {}
                    status_obj = entry.get("status", {})
                    code = status_obj.get("code", 0)
                    media_item = entry.get("mediaItem") or {}
                    if code in (0, None) and media_item.get("id"):
                        results_by_key[item.item_key] = UploadResult(
                            item_key=item.item_key,
                            status="done",
                            remote_id=media_item.get("id"),
                            remote_url=media_item.get("productUrl"),
                        )
                    else:
                        results_by_key[item.item_key] = UploadResult(
                            item_key=item.item_key,
                            status="failed",
                            error=status_obj.get("message") or f"Google Photos error code {code}",
                        )
        finally:
            if own:
                http.close()

        return [
            results_by_key.get(
                item.item_key,
                UploadResult(item_key=item.item_key, status="failed", error="Missing upload result"),
            )
            for item in items
        ]
