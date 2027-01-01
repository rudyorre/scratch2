from __future__ import annotations

import os
import shutil
import subprocess
import sys
from pathlib import Path
from typing import Any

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


class ICloudPhotosAdapter(DestinationAdapter):
    """Apple Photos / iCloud Photos adapter.

    Apple provides no public cloud upload API for iCloud Photos. On macOS, this adapter imports
    metadata-fixed files (including com.apple.quicktime.creationdate) straight into Photos.app via
    AppleScript so iCloud Photos syncs them automatically. On Linux/Windows, it writes a clean
    Apple-Photos-ready bundle folder you can drag straight into Photos.app or iCloud.com.
    """

    meta = AdapterMeta(
        id="icloud",
        name="Apple Photos / iCloud",
        tagline="Imports into macOS Photos.app (auto-syncs to iCloud Photos) or builds a ready-to-import bundle on Linux/Windows.",
        supports_albums=True,
        batch_size=20,
        fields=[
            ConfigField(
                key="bundle_dir",
                label="Staging / Export Bundle Folder",
                field_type="path",
                required=True,
                default="~/Snapchat-iCloud-Ready",
                placeholder="~/Snapchat-iCloud-Ready",
                help_text="Apple-Photos-ready files (with QuickTime creationdate + EXIF GPS) are written here.",
            ),
            ConfigField(
                key="album_name",
                label="Photos.app Album Name (macOS)",
                field_type="text",
                required=False,
                default="Snapchat Memories",
                placeholder="Snapchat Memories",
                help_text="Used when auto-importing into macOS Photos.app.",
            ),
            ConfigField(
                key="auto_import_photos_app",
                label="Auto-import into macOS Photos.app",
                field_type="boolean",
                required=False,
                default=True,
                help_text="On macOS, calls AppleScript to import each batch into Photos.app (which syncs to iCloud). Ignored on Linux/Windows.",
            ),
        ],
        setup_steps=[
            "Apple has no public iCloud Photos HTTP upload API — macOS Photos.app is the official sync bridge.",
            "On macOS: keep 'Auto-import into macOS Photos.app' enabled and grant Automation permission when prompted.",
            "On Linux/Windows: SnapBridge builds a QuickTime/EXIF-fixed folder you can drag into macOS Photos.app or iCloud Photos on the web.",
        ],
    )

    @staticmethod
    def _bundle_dir(config: dict[str, Any]) -> Path:
        return Path(str(config.get("bundle_dir") or "~/Snapchat-iCloud-Ready")).expanduser().resolve()

    def test_connection(self, config: dict[str, Any], store: StateStore) -> ConnectionCheckResult:
        out_dir = self._bundle_dir(config)
        try:
            out_dir.mkdir(parents=True, exist_ok=True)
        except OSError as exc:
            return ConnectionCheckResult(ok=False, message=f"Cannot create bundle folder {out_dir}: {exc}")

        if sys.platform == "darwin" and shutil.which("osascript"):
            return ConnectionCheckResult(
                ok=True,
                message=f"macOS Photos.app bridge available; staging folder ready at {out_dir}.",
                details={"platform": "darwin", "auto_import": bool(config.get("auto_import_photos_app", True))},
            )
        return ConnectionCheckResult(
            ok=True,
            message=(
                f"Running on {sys.platform} (non-macOS): will create an Apple-Photos/iCloud-ready bundle at {out_dir} "
                "with QuickTime & EXIF metadata intact for drag-and-drop import."
            ),
            details={"platform": sys.platform, "auto_import": False},
        )

    def prepare_run(
        self,
        config: dict[str, Any],
        store: StateStore,
        album_name: str | None = None,
    ) -> AdapterRunContext:
        out_dir = self._bundle_dir(config)
        out_dir.mkdir(parents=True, exist_ok=True)
        target_album = str(config.get("album_name") if config.get("album_name") is not None else (album_name or "")).strip()
        return AdapterRunContext(config=config, album_name=target_album or None, extra={"bundle_dir": str(out_dir)})

    @staticmethod
    def _import_into_macos_photos(paths: list[Path], album_name: str | None) -> tuple[bool, str]:
        safe_album = (album_name or "").replace('"', '\\"')
        file_list = ", ".join(f'POSIX file "{str(p).replace(chr(34), chr(92) + chr(34))}"' for p in paths)
        if safe_album:
            script = (
                'tell application "Photos"\n'
                f'  if not (exists album "{safe_album}") then make new album named "{safe_album}"\n'
                f'  set targetAlbum to album "{safe_album}"\n'
                f"  import {{{file_list}}} into targetAlbum skip check duplicates no\n"
                "end tell"
            )
        else:
            script = f'tell application "Photos" to import {{{file_list}}} skip check duplicates no'

        res = subprocess.run(["osascript", "-e", script], stdout=subprocess.PIPE, stderr=subprocess.PIPE, text=True, check=False)
        if res.returncode != 0:
            return False, res.stderr.strip() or f"osascript exited with {res.returncode}"
        return True, "imported"

    def upload_batch(
        self,
        items: list[ProcessedItem],
        ctx: AdapterRunContext,
        store: StateStore,
    ) -> list[UploadResult]:
        out_dir = Path(ctx.extra.get("bundle_dir") or self._bundle_dir(ctx.config))
        out_dir.mkdir(parents=True, exist_ok=True)
        copied: list[tuple[ProcessedItem, Path]] = []
        results: dict[str, UploadResult] = {}

        for item in items:
            try:
                dest = out_dir / item.filename
                shutil.copy2(item.file_path, dest)
                if item.capture_epoch is not None:
                    try:
                        os.utime(dest, (item.capture_epoch, item.capture_epoch))
                    except OSError:
                        pass
                copied.append((item, dest))
            except Exception as exc:
                results[item.item_key] = UploadResult(item_key=item.item_key, status="failed", error=str(exc))

        auto_import = bool(ctx.config.get("auto_import_photos_app", True)) and sys.platform == "darwin" and shutil.which("osascript")
        if auto_import and copied:
            ok, msg = self._import_into_macos_photos([p for _, p in copied], ctx.album_name)
            for item, dest in copied:
                if ok:
                    results[item.item_key] = UploadResult(item_key=item.item_key, status="done", remote_id=f"photos:{dest.name}")
                else:
                    results[item.item_key] = UploadResult(item_key=item.item_key, status="failed", error=f"Photos.app import failed: {msg}")
        else:
            for item, dest in copied:
                results[item.item_key] = UploadResult(item_key=item.item_key, status="done", remote_id=str(dest))

        return [results[item.item_key] for item in items]
