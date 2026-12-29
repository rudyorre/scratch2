from __future__ import annotations

import bisect
import hashlib
import json
import os
import re
import shutil
import zipfile
from collections import defaultdict, deque
from datetime import datetime, timedelta
from html.parser import HTMLParser
from pathlib import Path
from typing import Any

from snapbridge.models import MediaType, MemorySource, ScanSummary

IMAGE_EXTS = {".jpg", ".jpeg", ".png", ".webp", ".gif", ".bmp", ".tiff", ".tif", ".heic"}
VIDEO_EXTS = {".mp4", ".mov", ".m4v", ".avi", ".mkv", ".webm", ".3gp"}
LOCAL_JOIN_TOLERANCE = timedelta(seconds=5)
DATE_PREFIX_RE = re.compile(r"(\d{4}-\d{2}-\d{2})")
LOC_RE = re.compile(r"Latitude,\s*Longitude:\s*([-\d.]+),\s*([-\d.]+)")


def ffmpeg_available() -> bool:
    return shutil.which("ffmpeg") is not None


def media_type_from_suffix(suffix: str) -> MediaType:
    return "Video" if suffix.lower() in VIDEO_EXTS else "Image"


def parse_utc_naive(date_str: str | None) -> datetime | None:
    if not date_str or date_str == "Unknown":
        return None
    s = date_str.strip()
    if s.endswith("UTC"):
        s = s[:-3].strip()
    for fmt in ("%Y-%m-%d %H:%M:%S", "%Y-%m-%dT%H:%M:%S", "%Y-%m-%d"):
        try:
            return datetime.strptime(s, fmt)
        except ValueError:
            continue
    return None


def _clean_coords(lat: float | None, lon: float | None) -> tuple[float | None, float | None]:
    if lat is None or lon is None:
        return None, None
    # Snapchat emits (0.0, 0.0) when location was unavailable.
    if abs(lat) < 1e-6 and abs(lon) < 1e-6:
        return None, None
    if not (-90.0 <= lat <= 90.0 and -180.0 <= lon <= 180.0):
        return None, None
    return lat, lon


def _parse_location(raw: str | None) -> tuple[float | None, float | None]:
    if not raw:
        return None, None
    m = LOC_RE.search(raw)
    if not m:
        return None, None
    try:
        return _clean_coords(float(m.group(1)), float(m.group(2)))
    except ValueError:
        return None, None


def _date_prefix(text: str | None) -> str | None:
    if not text:
        return None
    m = DATE_PREFIX_RE.search(text)
    return m.group(1) if m else None


def _stable_key(*parts: str) -> str:
    h = hashlib.sha1("|".join(parts).encode("utf-8")).hexdigest()[:16]
    return f"mem_{h}"


class _LegacyHTMLParser(HTMLParser):
    """Parse legacy Snapchat html/memories_history.html download rows."""

    def __init__(self) -> None:
        super().__init__()
        self.rows: list[dict[str, Any]] = []
        self._in_tr = False
        self._in_td = False
        self._cur: dict[str, Any] = {}

    def handle_starttag(self, tag: str, attrs: list[tuple[str, str | None]]) -> None:
        if tag == "tr":
            self._in_tr = True
            self._cur = {}
        elif tag == "td" and self._in_tr:
            self._in_td = True
        elif tag == "a" and self._in_tr:
            for k, v in attrs:
                if k == "onclick" and v and "downloadMemories" in v:
                    m = re.search(r"downloadMemories\('([^']+)',\s*this,\s*(true|false)\)", v)
                    if m:
                        self._cur["url"] = m.group(1)
                        self._cur["is_get"] = m.group(2) == "true"
                    else:
                        m2 = re.search(r"downloadMemories\('([^']+)'", v)
                        if m2:
                            self._cur["url"] = m2.group(1)
                            self._cur["is_get"] = True

    def handle_data(self, data: str) -> None:
        if not self._in_td:
            return
        text = data.strip()
        if not text:
            return
        if "UTC" in text and DATE_PREFIX_RE.search(text):
            self._cur["date"] = text
        elif text in ("Image", "Video"):
            self._cur["media_type"] = text
        elif "Latitude, Longitude:" in text:
            lat, lon = _parse_location(text)
            self._cur["latitude"] = lat
            self._cur["longitude"] = lon

    def handle_endtag(self, tag: str) -> None:
        if tag == "td":
            self._in_td = False
        elif tag == "tr" and self._in_tr:
            if self._cur.get("url") and self._cur.get("date"):
                self.rows.append(self._cur.copy())
            self._in_tr = False
            self._cur = {}


def parse_memories_json_bytes(raw: bytes) -> list[dict[str, Any]]:
    try:
        data = json.loads(raw.decode("utf-8"))
    except (UnicodeDecodeError, json.JSONDecodeError):
        return []
    entries = data.get("Saved Media", []) if isinstance(data, dict) else []
    out: list[dict[str, Any]] = []
    for entry in entries:
        if not isinstance(entry, dict):
            continue
        date = (entry.get("Date") or "").strip() or None
        raw_type = (entry.get("Media Type") or "").strip()
        media_type: MediaType | None = raw_type if raw_type in ("Image", "Video") else None  # type: ignore[assignment]
        lat, lon = _parse_location(entry.get("Location"))
        download_url = (entry.get("Media Download Url") or entry.get("Download Link") or "").strip() or None
        is_get = bool(entry.get("Media Download Url"))
        out.append(
            {
                "date": date,
                "media_type": media_type,
                "latitude": lat,
                "longitude": lon,
                "url": download_url,
                "is_get": is_get,
            }
        )
    return out


def _parse_gallery_order(html_text: str) -> list[str]:
    return [os.path.basename(m.group(1)) for m in re.finditer(r'src\s*=\s*"([^"]*?-main\.[^"]+)"', html_text)]


def _base_prefix_for_main(name: str) -> str | None:
    if "-main" not in name:
        return None
    return name[: name.rindex("-main")]


def _base_prefix_for_overlay(name: str) -> str | None:
    if "-overlay" not in name:
        return None
    return name[: name.rindex("-overlay")]


def _match_media_to_metadata(
    media_entries: list[dict[str, Any]],
    meta_entries: list[dict[str, Any]],
    gallery_order: list[str],
) -> tuple[list[MemorySource], list[str]]:
    """Pair bundled -main files with memories_history.json using exact capture timestamps first."""
    warnings: list[str] = []

    # Order media entries by gallery HTML order when present, then filename.
    by_name = {m["name"]: m for m in media_entries}
    ordered: list[dict[str, Any]] = []
    seen: set[str] = set()
    for fname in gallery_order:
        if fname in by_name and fname not in seen:
            ordered.append(by_name[fname])
            seen.add(fname)
    for m in sorted(media_entries, key=lambda x: x["name"]):
        if m["name"] not in seen:
            ordered.append(m)
            seen.add(m["name"])

    records: list[dict[str, Any]] = []
    by_date: dict[str, deque[dict[str, Any]]] = defaultdict(deque)
    for entry in sorted(meta_entries, key=lambda e: e.get("date") or ""):
        rec = {"m": entry, "dt": parse_utc_naive(entry.get("date")), "used": False}
        records.append(rec)
        day = _date_prefix(entry.get("date"))
        if day:
            by_date[day].append(rec)

    dated = sorted((r for r in records if r["dt"] is not None), key=lambda r: r["dt"])
    dated_times = [r["dt"] for r in dated]

    def _match_by_ts(dt: datetime | None, want_type: MediaType) -> dict[str, Any] | None:
        if dt is None or not dated:
            return None
        lo = bisect.bisect_left(dated_times, dt - LOCAL_JOIN_TOLERANCE)
        hi = bisect.bisect_right(dated_times, dt + LOCAL_JOIN_TOLERANCE)
        best = None
        best_rank = None
        for r in dated[lo:hi]:
            if r["used"]:
                continue
            delta = abs((r["dt"] - dt).total_seconds())
            rank = (0 if r["m"].get("media_type") == want_type else 1, delta)
            if best_rank is None or rank < best_rank:
                best, best_rank = r, rank
        return best

    items: list[MemorySource] = []
    fb_matched = 0
    unmatched = 0

    for entry in ordered:
        want_type: MediaType = media_type_from_suffix(Path(entry["name"]).suffix)
        rec = _match_by_ts(entry.get("mtime_dt"), want_type)
        match_method = "timestamp"
        if rec is None:
            file_day = _date_prefix(entry["name"])
            queue = by_date.get(file_day or "")
            if queue:
                while queue:
                    cand = queue.popleft()
                    if not cand["used"]:
                        rec = cand
                        fb_matched += 1
                        match_method = "fallback_date"
                        break

        meta: dict[str, Any] = {}
        if rec is not None:
            rec["used"] = True
            meta = rec["m"]
        else:
            match_method = "filename_only"
            if meta_entries:
                unmatched += 1

        file_day = _date_prefix(entry["name"])
        capture_utc = meta.get("date")
        if not capture_utc and entry.get("mtime_dt"):
            capture_utc = entry["mtime_dt"].strftime("%Y-%m-%d %H:%M:%S UTC")
        elif not capture_utc and file_day:
            capture_utc = f"{file_day} 00:00:00 UTC"

        items.append(
            MemorySource(
                item_key=_stable_key(entry["source_kind"], entry["main_location"], entry.get("main_zip_member") or ""),
                source_kind=entry["source_kind"],
                media_type=meta.get("media_type") or want_type,
                capture_utc=capture_utc,
                latitude=meta.get("latitude"),
                longitude=meta.get("longitude"),
                main_location=entry["main_location"],
                main_zip_member=entry.get("main_zip_member"),
                overlay_location=entry.get("overlay_location"),
                overlay_zip_member=entry.get("overlay_zip_member"),
                original_name=entry["name"],
                match_method=match_method,
            )
        )

    if not meta_entries:
        warnings.append(
            "No json/memories_history.json found — falling back to archive/filename timestamps (GPS coordinates unavailable). "
            "Include 'Export JSON Files' when requesting your Snapchat export for full GPS & exact timestamps."
        )
    if fb_matched:
        warnings.append(
            f"{fb_matched} file(s) matched metadata by date fallback instead of exact timestamp "
            "(passing raw .zip files directly preserves exact ZIP timestamps)."
        )
    if unmatched:
        warnings.append(f"{unmatched} media file(s) had no matching JSON entry; used archive/filename date only.")

    return items, warnings


def _scan_zip_bundle(zip_paths: list[Path]) -> tuple[str, list[MemorySource], list[str]]:
    """Read one or more Snapchat export ZIPs directly without extracting them first."""
    media_entries: list[dict[str, Any]] = []
    overlays_by_base: dict[str, tuple[str, str]] = {}
    meta_entries: list[dict[str, Any]] = []
    gallery_order: list[str] = []
    legacy_html_blobs: list[tuple[str, bytes]] = []
    warnings: list[str] = []

    for zpath in sorted(zip_paths):
        try:
            with zipfile.ZipFile(zpath, "r") as zf:
                for info in zf.infolist():
                    if info.is_dir():
                        continue
                    norm = info.filename.replace("\\", "/")
                    base_name = os.path.basename(norm)
                    lower = norm.lower()

                    if lower.endswith("memories_history.json"):
                        meta_entries.extend(parse_memories_json_bytes(zf.read(info)))
                    elif lower.endswith("memories_history.html"):
                        legacy_html_blobs.append((str(zpath), zf.read(info)))
                    elif lower.endswith("memories.html"):
                        gallery_order.extend(_parse_gallery_order(zf.read(info).decode("utf-8", errors="ignore")))
                    else:
                        ext = Path(base_name).suffix.lower()
                        if ext not in IMAGE_EXTS and ext not in VIDEO_EXTS:
                            continue
                        if "-overlay" in base_name:
                            prefix = _base_prefix_for_overlay(base_name)
                            if prefix:
                                overlays_by_base[prefix] = (str(zpath), info.filename)
                        elif "-main" in base_name or "/memories/" in f"/{lower}":
                            try:
                                mtime_dt = datetime(*info.date_time)
                            except ValueError:
                                mtime_dt = None
                            media_entries.append(
                                {
                                    "name": base_name,
                                    "source_kind": "zip_entry",
                                    "main_location": str(zpath),
                                    "main_zip_member": info.filename,
                                    "mtime_dt": mtime_dt,
                                }
                            )
        except zipfile.BadZipFile:
            warnings.append(f"Skipped corrupted or invalid ZIP file: {zpath.name}")

    # Pair overlays across all ZIP parts.
    for entry in media_entries:
        prefix = _base_prefix_for_main(entry["name"])
        if prefix and prefix in overlays_by_base:
            entry["overlay_location"], entry["overlay_zip_member"] = overlays_by_base[prefix]

    if media_entries:
        items, match_warnings = _match_media_to_metadata(media_entries, meta_entries, gallery_order)
        return "bundled_zip", items, warnings + match_warnings

    # Fall back to legacy download-link export inside ZIP.
    if legacy_html_blobs:
        items = []
        for src, blob in legacy_html_blobs:
            items.extend(_parse_legacy_html_bytes(blob, src))
        return "legacy_html", items, warnings

    legacy_json = _legacy_items_from_json(meta_entries)
    if legacy_json:
        return "legacy_json", legacy_json, warnings

    warnings.append("No Snapchat memories found inside the provided ZIP archive(s).")
    return "bundled_zip", [], warnings


def _parse_legacy_html_bytes(raw: bytes, source_label: str) -> list[MemorySource]:
    parser = _LegacyHTMLParser()
    parser.feed(raw.decode("utf-8", errors="ignore"))
    items: list[MemorySource] = []
    for idx, row in enumerate(parser.rows, start=1):
        media_type: MediaType = row.get("media_type") if row.get("media_type") in ("Image", "Video") else "Image"
        url = row["url"]
        items.append(
            MemorySource(
                item_key=_stable_key("remote_url", url, row.get("date") or str(idx)),
                source_kind="remote_url",
                media_type=media_type,
                capture_utc=row.get("date"),
                latitude=row.get("latitude"),
                longitude=row.get("longitude"),
                main_location=url,
                is_get_request=bool(row.get("is_get", True)),
                original_name=f"memory_{idx:05d}",
                match_method="html",
            )
        )
    return items


def _legacy_items_from_json(meta_entries: list[dict[str, Any]]) -> list[MemorySource]:
    items: list[MemorySource] = []
    for idx, entry in enumerate(meta_entries, start=1):
        url = entry.get("url")
        if not url:
            continue
        media_type: MediaType = entry.get("media_type") or "Image"
        items.append(
            MemorySource(
                item_key=_stable_key("remote_url", url, entry.get("date") or str(idx)),
                source_kind="remote_url",
                media_type=media_type,
                capture_utc=entry.get("date"),
                latitude=entry.get("latitude"),
                longitude=entry.get("longitude"),
                main_location=url,
                is_get_request=bool(entry.get("is_get", True)),
                original_name=f"memory_{idx:05d}",
                match_method="json",
            )
        )
    return items


def _scan_directory(root: Path) -> tuple[str, list[MemorySource], list[str]]:
    # If the folder contains Snapchat export ZIPs, scan those directly.
    zips = sorted(p for p in root.iterdir() if p.is_file() and p.suffix.lower() == ".zip")
    # Locate bundled media dir
    media_dir = None
    for cand in (root / "memories", root):
        if cand.is_dir() and any(cand.glob("*-main.*")):
            media_dir = cand
            break

    if media_dir is None and zips:
        return _scan_zip_bundle(zips)

    meta_entries: list[dict[str, Any]] = []
    for cand in (
        root / "json" / "memories_history.json",
        root / "memories_history.json",
        root.parent / "json" / "memories_history.json",
    ):
        if cand.is_file():
            meta_entries = parse_memories_json_bytes(cand.read_bytes())
            break

    if media_dir is not None:
        overlays_by_base: dict[str, Path] = {}
        media_entries: list[dict[str, Any]] = []
        for f in sorted(media_dir.iterdir()):
            if not f.is_file():
                continue
            ext = f.suffix.lower()
            if ext not in IMAGE_EXTS and ext not in VIDEO_EXTS:
                continue
            if "-overlay" in f.name:
                prefix = _base_prefix_for_overlay(f.name)
                if prefix:
                    overlays_by_base[prefix] = f
            elif "-main" in f.name:
                try:
                    mtime_dt = datetime.fromtimestamp(f.stat().st_mtime)
                except OSError:
                    mtime_dt = None
                media_entries.append(
                    {
                        "name": f.name,
                        "source_kind": "local_file",
                        "main_location": str(f.resolve()),
                        "mtime_dt": mtime_dt,
                    }
                )

        for entry in media_entries:
            prefix = _base_prefix_for_main(entry["name"])
            if prefix and prefix in overlays_by_base:
                entry["overlay_location"] = str(overlays_by_base[prefix].resolve())

        gallery_html = media_dir / "memories.html"
        gallery_order = (
            _parse_gallery_order(gallery_html.read_text(encoding="utf-8", errors="ignore"))
            if gallery_html.is_file()
            else []
        )
        items, warnings = _match_media_to_metadata(media_entries, meta_entries, gallery_order)
        return "bundled_folder", items, warnings

    # Check legacy HTML file in folder
    for cand in (root / "html" / "memories_history.html", root / "memories_history.html"):
        if cand.is_file():
            items = _parse_legacy_html_bytes(cand.read_bytes(), str(cand))
            return "legacy_html", items, []

    legacy_json = _legacy_items_from_json(meta_entries)
    if legacy_json:
        return "legacy_json", legacy_json, []

    return "bundled_folder", [], [f"No Snapchat memories or history files found in {root}"]


def scan_sources(paths: list[str | Path]) -> ScanSummary:
    """Auto-detect and scan one or more Snapchat export ZIPs, folders, or history files."""
    resolved = [Path(p).expanduser().resolve() for p in paths]
    missing = [str(p) for p in resolved if not p.exists()]
    if missing:
        raise FileNotFoundError(f"Export path(s) not found: {', '.join(missing)}")

    zip_paths = [p for p in resolved if p.is_file() and p.suffix.lower() == ".zip"]
    other_paths = [p for p in resolved if p not in zip_paths]

    formats: set[str] = set()
    all_items: list[MemorySource] = []
    warnings: list[str] = []

    if zip_paths:
        fmt, items, warns = _scan_zip_bundle(zip_paths)
        formats.add(fmt)
        all_items.extend(items)
        warnings.extend(warns)

    for p in other_paths:
        if p.is_dir():
            fmt, items, warns = _scan_directory(p)
            formats.add(fmt)
            all_items.extend(items)
            warnings.extend(warns)
        elif p.suffix.lower() == ".html":
            formats.add("legacy_html")
            all_items.extend(_parse_legacy_html_bytes(p.read_bytes(), str(p)))
        elif p.suffix.lower() == ".json":
            entries = parse_memories_json_bytes(p.read_bytes())
            legacy = _legacy_items_from_json(entries)
            if legacy:
                formats.add("legacy_json")
                all_items.extend(legacy)
            else:
                # User pointed directly at json/memories_history.json inside a bundled export
                fmt, items, warns = _scan_directory(p.parent.parent if p.parent.name == "json" else p.parent)
                formats.add(fmt)
                all_items.extend(items)
                warnings.extend(warns)

    # Deduplicate discovered MemorySource entries by item_key (e.g. same ZIP selected twice)
    deduped: list[MemorySource] = []
    seen_keys: set[str] = set()
    for item in all_items:
        if item.item_key not in seen_keys:
            seen_keys.add(item.item_key)
            deduped.append(item)

    has_ffmpeg = ffmpeg_available()
    videos_with_overlays = sum(1 for i in deduped if i.media_type == "Video" and i.has_overlay())
    total_videos = sum(1 for i in deduped if i.media_type == "Video")
    if not has_ffmpeg and total_videos > 0:
        msg = "FFmpeg is not installed on this machine — "
        if videos_with_overlays:
            msg += f"{videos_with_overlays} video overlay(s) won't be burned in and "
        msg += (
            "MP4 container metadata (creation_time/GPS) won't be rewritten. "
            "Install FFmpeg (`brew install ffmpeg` or `sudo apt install ffmpeg`) for full video support."
        )
        warnings.append(msg)

    dated_strings = sorted(i.capture_utc for i in deduped if i.capture_utc)
    export_format = next(iter(formats)) if len(formats) == 1 else ("mixed" if formats else "unknown")

    return ScanSummary(
        export_format=export_format,
        sources=[str(p) for p in resolved],
        total_items=len(deduped),
        images=sum(1 for i in deduped if i.media_type == "Image"),
        videos=total_videos,
        with_overlays=sum(1 for i in deduped if i.has_overlay()),
        with_gps=sum(1 for i in deduped if i.has_gps()),
        with_dates=len(dated_strings),
        earliest_utc=dated_strings[0] if dated_strings else None,
        latest_utc=dated_strings[-1] if dated_strings else None,
        warnings=warnings,
        ffmpeg_available=has_ffmpeg,
        items=deduped,
    )
