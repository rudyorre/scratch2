from __future__ import annotations

import os
import shutil
from datetime import datetime, timezone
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


class LocalFolderAdapter(DestinationAdapter):
    """Export metadata-fixed & overlay-merged memories into a clean local folder hierarchy."""

    meta = AdapterMeta(
        id="local",
        name="Local Folder / NAS",
        tagline="Write organized, EXIF-fixed files to any local directory, external drive, or Syncthing/NAS folder.",
        supports_albums=False,
        batch_size=50,
        fields=[
            ConfigField(
                key="output_dir",
                label="Output Directory",
                field_type="path",
                required=True,
                default="~/Snapchat-Memories-Export",
                placeholder="~/Snapchat-Memories-Export",
                help_text="Destination folder (created automatically if it does not exist).",
            ),
            ConfigField(
                key="layout",
                label="Folder Layout",
                field_type="select",
                required=False,
                default="year_month",
                options=[
                    {"value": "year_month", "label": "By Year / Month (2025/08/)"},
                    {"value": "year", "label": "By Year (2025/)"},
                    {"value": "flat", "label": "Flat (single folder)"},
                ],
                help_text="How exported files are organized inside the output directory.",
            ),
        ],
        setup_steps=[
            "Pick any folder on your disk, external drive, or NAS mount.",
            "Click 'Test Connection' to verify the folder is writable.",
        ],
    )

    @staticmethod
    def _resolve_output_dir(config: dict[str, Any]) -> Path:
        raw = str(config.get("output_dir") or "~/Snapchat-Memories-Export").strip()
        return Path(raw).expanduser().resolve()

    def test_connection(self, config: dict[str, Any], store: StateStore) -> ConnectionCheckResult:
        errors = self.validate_config(config, store)
        if errors:
            return ConnectionCheckResult(ok=False, message=" ".join(errors))
        out_dir = self._resolve_output_dir(config)
        try:
            out_dir.mkdir(parents=True, exist_ok=True)
            probe = out_dir / ".snapbridge_write_test"
            probe.write_text("ok", encoding="utf-8")
            probe.unlink()
            return ConnectionCheckResult(ok=True, message=f"Writable destination ready: {out_dir}")
        except OSError as exc:
            return ConnectionCheckResult(ok=False, message=f"Cannot write to {out_dir}: {exc}")

    def prepare_run(
        self,
        config: dict[str, Any],
        store: StateStore,
        album_name: str | None = None,
    ) -> AdapterRunContext:
        out_dir = self._resolve_output_dir(config)
        out_dir.mkdir(parents=True, exist_ok=True)
        return AdapterRunContext(config=config, album_name=album_name, extra={"output_dir": str(out_dir)})

    def upload_batch(
        self,
        items: list[ProcessedItem],
        ctx: AdapterRunContext,
        store: StateStore,
    ) -> list[UploadResult]:
        out_dir = Path(ctx.extra.get("output_dir") or self._resolve_output_dir(ctx.config))
        layout = str(ctx.config.get("layout") or "year_month")
        results: list[UploadResult] = []

        for item in items:
            try:
                sub = out_dir
                if layout in ("year_month", "year") and item.capture_epoch is not None:
                    dt = datetime.fromtimestamp(item.capture_epoch, tz=timezone.utc)
                    sub = out_dir / f"{dt.year:04d}" / f"{dt.month:02d}" if layout == "year_month" else out_dir / f"{dt.year:04d}"
                sub.mkdir(parents=True, exist_ok=True)

                dest = sub / item.filename
                shutil.copy2(item.file_path, dest)
                if item.capture_epoch is not None:
                    try:
                        os.utime(dest, (item.capture_epoch, item.capture_epoch))
                    except OSError:
                        pass
                results.append(UploadResult(item_key=item.item_key, status="done", remote_id=str(dest)))
            except Exception as exc:
                results.append(UploadResult(item_key=item.item_key, status="failed", error=str(exc)))
        return results
