from __future__ import annotations

import asyncio
import json
import secrets
import shutil
import sys
import uuid
from pathlib import Path
from typing import Any

from fastapi import FastAPI, File, HTTPException, Query, Request, UploadFile
from fastapi.responses import HTMLResponse, RedirectResponse, StreamingResponse
from fastapi.staticfiles import StaticFiles
from pydantic import BaseModel, Field

from snapbridge import __version__
from snapbridge.adapters import get_adapter, list_adapters_meta
from snapbridge.adapters.google_photos import (
    OAUTH_SETTING_KEY,
    build_google_auth_url,
    exchange_google_code,
    parse_google_client_secret_json,
)
from snapbridge.ingest import ffmpeg_available, scan_sources
from snapbridge.models import ProcessingOptions
from snapbridge.runner import PipelineRunner
from snapbridge.state import StateStore

STATIC_DIR = Path(__file__).parent / "static"


class ScanRequest(BaseModel):
    paths: list[str] = Field(min_length=1)


class GoogleCredentialsRequest(BaseModel):
    client_id: str | None = None
    client_secret: str | None = None
    raw_json: dict[str, Any] | None = None


class AdapterTestRequest(BaseModel):
    config: dict[str, Any] = Field(default_factory=dict)


class CreateJobRequest(BaseModel):
    paths: list[str] = Field(min_length=1)
    adapter_id: str
    adapter_config: dict[str, Any] = Field(default_factory=dict)
    options: dict[str, Any] = Field(default_factory=dict)
    auto_start: bool = True


def _merge_saved_secrets(adapter_id: str, config: dict[str, Any], store: StateStore) -> dict[str, Any]:
    """Allow UI to omit already-saved secret fields when running/testing."""
    merged = dict(config)
    saved = store.get_setting(f"adapter_cfg_{adapter_id}") or {}
    for k, v in saved.items():
        if not merged.get(k) and v:
            merged[k] = v
    return merged


def _save_adapter_config(adapter_id: str, config: dict[str, Any], store: StateStore) -> None:
    existing = store.get_setting(f"adapter_cfg_{adapter_id}") or {}
    updated = {**existing}
    for k, v in config.items():
        if v not in (None, "", "***"):
            updated[k] = v
    store.set_setting(f"adapter_cfg_{adapter_id}", updated)


def create_app(store: StateStore | None = None, runner: PipelineRunner | None = None) -> FastAPI:
    state_store = store or StateStore()
    pipeline = runner or PipelineRunner(state_store)
    oauth_states: dict[str, str] = {}  # state_token -> redirect_uri

    app = FastAPI(title="SnapBridge", version=__version__)
    app.state.store = state_store
    app.state.runner = pipeline

    app.mount("/static", StaticFiles(directory=str(STATIC_DIR)), name="static")

    @app.get("/", response_class=HTMLResponse)
    def index() -> HTMLResponse:
        return HTMLResponse((STATIC_DIR / "index.html").read_text(encoding="utf-8"))

    @app.get("/api/health")
    def health() -> dict[str, Any]:
        oauth = state_store.get_setting(OAUTH_SETTING_KEY) or {}
        return {
            "ok": True,
            "version": __version__,
            "ffmpeg_available": ffmpeg_available(),
            "platform": sys.platform,
            "data_dir": str(state_store.data_dir),
            "google_oauth_connected": bool(oauth.get("refresh_token") or oauth.get("access_token")),
            "google_oauth_has_client": bool(oauth.get("client_id") and oauth.get("client_secret")),
        }

    @app.get("/api/adapters")
    def get_adapters() -> dict[str, Any]:
        oauth = state_store.get_setting(OAUTH_SETTING_KEY) or {}
        adapters = []
        for meta in list_adapters_meta():
            saved = state_store.get_setting(f"adapter_cfg_{meta['id']}") or {}
            safe_saved = {
                k: ("" if any(s in k.lower() for s in ("secret", "key", "token", "password")) else v)
                for k, v in saved.items()
            }
            has_secrets = {
                k: bool(v)
                for k, v in saved.items()
                if any(s in k.lower() for s in ("secret", "key", "token", "password"))
            }
            if meta["id"] == "google_photos" and oauth.get("client_id"):
                safe_saved.setdefault("client_id", oauth["client_id"])
                has_secrets["client_secret"] = bool(oauth.get("client_secret"))
            adapters.append({**meta, "saved_config": safe_saved, "has_secrets": has_secrets})
        return {
            "adapters": adapters,
            "google_oauth": {
                "connected": bool(oauth.get("refresh_token") or oauth.get("access_token")),
                "has_client": bool(oauth.get("client_id") and oauth.get("client_secret")),
                "client_id": oauth.get("client_id") or "",
            },
        }

    @app.post("/api/scan")
    def scan_local_paths(req: ScanRequest) -> dict[str, Any]:
        cleaned = [p.strip().strip('"').strip("'") for p in req.paths if p.strip()]
        if not cleaned:
            raise HTTPException(status_code=400, detail="Provide at least one file or folder path.")
        try:
            summary = scan_sources(cleaned)
        except FileNotFoundError as exc:
            raise HTTPException(status_code=404, detail=str(exc)) from exc
        except Exception as exc:
            raise HTTPException(status_code=400, detail=str(exc)) from exc
        return summary.to_public_dict()

    @app.post("/api/upload-export")
    async def upload_export_files(files: list[UploadFile] = File(...)) -> dict[str, Any]:
        if not files:
            raise HTTPException(status_code=400, detail="No files uploaded.")
        session_dir = state_store.uploads_dir / f"drop_{uuid.uuid4().hex[:10]}"
        session_dir.mkdir(parents=True, exist_ok=True)
        saved_paths: list[str] = []
        for uf in files:
            safe_name = Path(uf.filename or f"upload_{len(saved_paths)}.zip").name
            dest = session_dir / safe_name
            with dest.open("wb") as out:
                while True:
                    chunk = await uf.read(1024 * 1024)
                    if not chunk:
                        break
                    out.write(chunk)
            saved_paths.append(str(dest))
        summary = scan_sources(saved_paths)
        return summary.to_public_dict()

    # --- Google OAuth2 local loopback flow ---

    @app.post("/api/oauth/google/credentials")
    def save_google_credentials(req: GoogleCredentialsRequest) -> dict[str, Any]:
        if req.raw_json:
            try:
                client_id, client_secret = parse_google_client_secret_json(req.raw_json)
            except ValueError as exc:
                raise HTTPException(status_code=400, detail=str(exc)) from exc
        else:
            client_id = (req.client_id or "").strip()
            client_secret = (req.client_secret or "").strip()
            if not client_id or not client_secret:
                raise HTTPException(status_code=400, detail="Provide client_id and client_secret or a Google client_secret JSON.")

        existing = state_store.get_setting(OAUTH_SETTING_KEY) or {}
        existing["client_id"] = client_id
        existing["client_secret"] = client_secret
        state_store.set_setting(OAUTH_SETTING_KEY, existing)
        return {"ok": True, "client_id": client_id, "has_client": True}

    @app.get("/api/oauth/google/start")
    def start_google_oauth(request: Request) -> RedirectResponse:
        oauth = state_store.get_setting(OAUTH_SETTING_KEY) or {}
        client_id = oauth.get("client_id")
        client_secret = oauth.get("client_secret")
        if not client_id or not client_secret:
            raise HTTPException(
                status_code=400,
                detail="Save your Google OAuth Client ID and Client Secret first.",
            )
        redirect_uri = str(request.url_for("google_oauth_callback"))
        state_token = secrets.token_urlsafe(24)
        oauth_states[state_token] = redirect_uri
        return RedirectResponse(build_google_auth_url(client_id, redirect_uri, state_token))

    @app.get("/api/oauth/google/callback", name="google_oauth_callback", response_class=HTMLResponse)
    def google_oauth_callback(
        code: str | None = None,
        state: str | None = None,
        error: str | None = None,
    ) -> HTMLResponse:
        if error:
            return HTMLResponse(
                f"<h2>Google sign-in cancelled</h2><p>{error}</p><script>window.opener?.postMessage({{type:'snapbridge-google-oauth',ok:false,error:{json.dumps(error)}}},'*');</script>",
                status_code=400,
            )
        if not state or state not in oauth_states or not code:
            return HTMLResponse("<h2>Invalid OAuth state</h2><p>Please retry from SnapBridge.</p>", status_code=400)

        redirect_uri = oauth_states.pop(state)
        oauth = state_store.get_setting(OAUTH_SETTING_KEY) or {}
        try:
            tokens = exchange_google_code(
                client_id=oauth["client_id"],
                client_secret=oauth["client_secret"],
                code=code,
                redirect_uri=redirect_uri,
            )
        except Exception as exc:
            return HTMLResponse(
                f"<h2>Token exchange failed</h2><pre>{exc}</pre><script>window.opener?.postMessage({{type:'snapbridge-google-oauth',ok:false,error:{json.dumps(str(exc))}}},'*');</script>",
                status_code=400,
            )

        merged = {**oauth, **tokens}
        state_store.set_setting(OAUTH_SETTING_KEY, merged)
        return HTMLResponse(
            """<!doctype html><html><body style="font-family:system-ui;padding:2rem;background:#111;color:#f5f5f5">
            <h2>Google Photos connected!</h2>
            <p>You can close this tab and return to SnapBridge.</p>
            <script>
              window.opener?.postMessage({type:'snapbridge-google-oauth', ok:true}, '*');
              setTimeout(() => window.close(), 900);
            </script></body></html>"""
        )

    @app.post("/api/oauth/google/disconnect")
    def disconnect_google_oauth() -> dict[str, Any]:
        oauth = state_store.get_setting(OAUTH_SETTING_KEY) or {}
        for k in ("access_token", "refresh_token", "expires_at", "scope", "token_type"):
            oauth.pop(k, None)
        state_store.set_setting(OAUTH_SETTING_KEY, oauth)
        return {"ok": True}

    @app.post("/api/adapters/{adapter_id}/test")
    def test_adapter(adapter_id: str, req: AdapterTestRequest) -> dict[str, Any]:
        try:
            adapter = get_adapter(adapter_id)
        except KeyError as exc:
            raise HTTPException(status_code=404, detail=str(exc)) from exc
        merged = _merge_saved_secrets(adapter_id, req.config, state_store)
        _save_adapter_config(adapter_id, merged, state_store)
        result = adapter.test_connection(merged, state_store)
        return result.to_dict()

    # --- Jobs ---

    @app.post("/api/jobs")
    def create_job(req: CreateJobRequest) -> dict[str, Any]:
        try:
            get_adapter(req.adapter_id)
        except KeyError as exc:
            raise HTTPException(status_code=404, detail=str(exc)) from exc

        merged_cfg = _merge_saved_secrets(req.adapter_id, req.adapter_config, state_store)
        _save_adapter_config(req.adapter_id, merged_cfg, state_store)
        opts = ProcessingOptions.from_dict(req.options)

        try:
            job, summary = pipeline.create_job_from_paths(
                paths=req.paths,
                adapter_id=req.adapter_id,
                adapter_config=merged_cfg,
                options=opts,
            )
        except FileNotFoundError as exc:
            raise HTTPException(status_code=404, detail=str(exc)) from exc

        if req.auto_start:
            pipeline.start_background(job["id"])
        return {"job": state_store.get_job_summary(job["id"]), "scan": summary.to_public_dict()}

    @app.get("/api/jobs")
    def list_jobs() -> dict[str, Any]:
        return {"jobs": state_store.list_jobs(limit=25)}

    @app.get("/api/jobs/{job_id}")
    def get_job(job_id: str) -> dict[str, Any]:
        try:
            return {"job": state_store.get_job_summary(job_id), "running": pipeline.is_running(job_id)}
        except KeyError as exc:
            raise HTTPException(status_code=404, detail=str(exc)) from exc

    @app.get("/api/jobs/{job_id}/items")
    def get_job_items(
        job_id: str,
        status: str | None = Query(default=None),
        limit: int = Query(default=100, ge=1, le=500),
        offset: int = Query(default=0, ge=0),
    ) -> dict[str, Any]:
        if not state_store.get_job_raw(job_id):
            raise HTTPException(status_code=404, detail=f"Job not found: {job_id}")
        items = state_store.list_items(job_id, status_filter=status, limit=limit, offset=offset)
        return {"items": items}

    @app.post("/api/jobs/{job_id}/start")
    def start_or_resume_job(job_id: str) -> dict[str, Any]:
        if not state_store.get_job_raw(job_id):
            raise HTTPException(status_code=404, detail=f"Job not found: {job_id}")
        pipeline.start_background(job_id)
        return {"job": state_store.get_job_summary(job_id), "running": True}

    @app.post("/api/jobs/{job_id}/pause")
    def pause_job(job_id: str) -> dict[str, Any]:
        if not state_store.get_job_raw(job_id):
            raise HTTPException(status_code=404, detail=f"Job not found: {job_id}")
        pipeline.request_pause(job_id)
        return {"ok": True}

    @app.post("/api/jobs/{job_id}/retry-failed")
    def retry_failed(job_id: str) -> dict[str, Any]:
        if not state_store.get_job_raw(job_id):
            raise HTTPException(status_code=404, detail=f"Job not found: {job_id}")
        reset_count = state_store.reset_failed_items(job_id)
        if reset_count > 0:
            pipeline.start_background(job_id)
        return {"reset_count": reset_count, "job": state_store.get_job_summary(job_id)}

    @app.get("/api/jobs/{job_id}/events")
    async def stream_job_events(job_id: str) -> StreamingResponse:
        if not state_store.get_job_raw(job_id):
            raise HTTPException(status_code=404, detail=f"Job not found: {job_id}")

        loop = asyncio.get_running_loop()
        queue: asyncio.Queue[dict[str, Any]] = asyncio.Queue()

        def _on_event(payload: dict[str, Any]) -> None:
            loop.call_soon_threadsafe(queue.put_nowait, payload)

        unsubscribe = pipeline.subscribe(job_id, _on_event)

        async def _gen():
            try:
                initial = {"type": "snapshot", "job": state_store.get_job_summary(job_id)}
                yield f"data: {json.dumps(initial)}\n\n"
                while True:
                    try:
                        event = await asyncio.wait_for(queue.get(), timeout=15.0)
                        yield f"data: {json.dumps(event)}\n\n"
                        if event.get("type") in ("completed", "failed", "paused", "quota_paused", "error"):
                            break
                    except asyncio.TimeoutError:
                        yield ": keepalive\n\n"
                        snap = state_store.get_job_summary(job_id)
                        if not pipeline.is_running(job_id) and snap["status"] in (
                            "completed",
                            "failed",
                            "paused",
                            "quota_paused",
                        ):
                            yield f"data: {json.dumps({'type': 'snapshot', 'job': snap})}\n\n"
                            break
            finally:
                unsubscribe()

        return StreamingResponse(_gen(), media_type="text/event-stream")

    return app
