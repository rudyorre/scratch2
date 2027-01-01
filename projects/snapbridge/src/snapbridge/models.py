from __future__ import annotations

from dataclasses import asdict, dataclass, field
from typing import Any, Literal

MediaType = Literal["Image", "Video"]
SourceKind = Literal["zip_entry", "local_file", "remote_url"]
ItemPhase = Literal["pending", "running", "done", "failed", "skipped"]


@dataclass
class MemorySource:
    """Normalized record for a single Snapchat Memory discovered from any export format."""

    item_key: str
    source_kind: SourceKind
    media_type: MediaType
    capture_utc: str | None  # "YYYY-MM-DD HH:MM:SS UTC"
    latitude: float | None = None
    longitude: float | None = None
    # For local_file: filesystem path; for zip_entry: path to zip; for remote_url: download URL
    main_location: str = ""
    # Only used when source_kind == "zip_entry"
    main_zip_member: str | None = None
    overlay_location: str | None = None
    overlay_zip_member: str | None = None
    is_get_request: bool = True
    original_name: str = ""
    match_method: str = "exact"  # timestamp | fallback_date | html | json | filename_only

    def has_overlay(self) -> bool:
        return bool(self.overlay_location)

    def has_gps(self) -> bool:
        if self.latitude is None or self.longitude is None:
            return False
        # Snapchat emits (0.0, 0.0) when location is missing; skip Null Island.
        return not (abs(self.latitude) < 1e-6 and abs(self.longitude) < 1e-6)

    def to_dict(self) -> dict[str, Any]:
        return asdict(self)


@dataclass
class ScanSummary:
    """Dry-run summary returned before running a pipeline job."""

    export_format: str  # "bundled_zip" | "bundled_folder" | "legacy_html" | "legacy_json" | "mixed"
    sources: list[str]
    total_items: int
    images: int
    videos: int
    with_overlays: int
    with_gps: int
    with_dates: int
    earliest_utc: str | None
    latest_utc: str | None
    warnings: list[str] = field(default_factory=list)
    ffmpeg_available: bool = False
    items: list[MemorySource] = field(default_factory=list)

    def to_public_dict(self) -> dict[str, Any]:
        d = asdict(self)
        d.pop("items", None)
        return d


@dataclass
class ProcessingOptions:
    merge_overlays: bool = True
    use_local_timezone: bool = True
    deduplicate: bool = True
    media_filter: Literal["all", "images", "videos"] = "all"
    album_name: str = "Snapchat Memories"
    keep_staging: bool = False
    concurrency: int = 4

    def to_dict(self) -> dict[str, Any]:
        return asdict(self)

    @classmethod
    def from_dict(cls, data: dict[str, Any] | None) -> ProcessingOptions:
        if not data:
            return cls()
        known = {k: v for k, v in data.items() if k in cls.__dataclass_fields__}
        return cls(**known)


@dataclass
class ProcessedItem:
    """Metadata for a locally processed media file ready to be handed to a DestinationAdapter."""

    item_key: str
    file_path: str
    filename: str
    mime_type: str
    media_type: MediaType
    sha256: str
    size_bytes: int
    capture_iso: str | None  # ISO-8601 (local with offset if GPS available, else UTC Z)
    capture_epoch: float | None
    latitude: float | None = None
    longitude: float | None = None
    overlay_merged: bool = False
    description: str = ""
