from __future__ import annotations

import hashlib
import io
import mimetypes
import os
import subprocess
import tempfile
import threading
import zipfile
from datetime import datetime, timezone
from pathlib import Path
from zoneinfo import ZoneInfo

import httpx
import piexif
from PIL import Image, ImageOps
from timezonefinder import TimezoneFinder

from snapbridge.ingest import ffmpeg_available, parse_utc_naive
from snapbridge.models import MemorySource, ProcessedItem, ProcessingOptions

_tf_lock = threading.Lock()
_tf_instance: TimezoneFinder | None = None


def _get_timezone_finder() -> TimezoneFinder:
    global _tf_instance
    if _tf_instance is None:
        with _tf_lock:
            if _tf_instance is None:
                _tf_instance = TimezoneFinder()
    return _tf_instance


def resolve_capture_datetime(
    capture_utc: str | None,
    latitude: float | None,
    longitude: float | None,
    use_local_timezone: bool = True,
) -> tuple[datetime | None, str | None, float | None]:
    """Return (aware_dt, iso_string, unix_epoch). Converts UTC -> local tz from GPS when available."""
    naive = parse_utc_naive(capture_utc)
    if naive is None:
        return None, None, None
    utc_dt = naive.replace(tzinfo=timezone.utc)
    epoch = utc_dt.timestamp()

    if use_local_timezone and latitude is not None and longitude is not None:
        try:
            tz_name = _get_timezone_finder().timezone_at(lat=latitude, lng=longitude)
            if tz_name:
                local_dt = utc_dt.astimezone(ZoneInfo(tz_name))
                return local_dt, local_dt.isoformat(), epoch
        except Exception:
            pass

    return utc_dt, utc_dt.strftime("%Y-%m-%dT%H:%M:%SZ"), epoch


def _decimal_to_dms(decimal: float) -> tuple[tuple[int, int], tuple[int, int], tuple[int, int]]:
    val = abs(decimal)
    deg = int(val)
    min_dec = (val - deg) * 60
    mins = int(min_dec)
    secs = (min_dec - mins) * 60
    return ((deg, 1), (mins, 1), (int(round(secs * 100)), 100))


def _format_exif_offset(dt: datetime) -> str:
    offset = dt.utcoffset()
    if offset is None:
        return "+00:00"
    total_min = int(offset.total_seconds() // 60)
    sign = "+" if total_min >= 0 else "-"
    total_min = abs(total_min)
    return f"{sign}{total_min // 60:02d}:{total_min % 60:02d}"


def merge_image_overlay(main_bytes: bytes, overlay_bytes: bytes) -> bytes:
    """Composite a transparent Snapchat overlay onto a photo while preserving image format."""
    with Image.open(io.BytesIO(main_bytes)) as base_raw:
        orig_format = (base_raw.format or "JPEG").upper()
        base = ImageOps.exif_transpose(base_raw).convert("RGBA")

    with Image.open(io.BytesIO(overlay_bytes)) as ovr_raw:
        ovr = ovr_raw.convert("RGBA")
        if ovr.size != base.size:
            ovr = ovr.resize(base.size, Image.Resampling.LANCZOS)
        merged = Image.alpha_composite(base, ovr)

    out = io.BytesIO()
    if orig_format in ("JPEG", "JPG"):
        merged.convert("RGB").save(out, format="JPEG", quality=95, subsampling=0)
    elif orig_format == "WEBP":
        merged.save(out, format="WEBP", quality=95)
    elif orig_format == "PNG":
        merged.save(out, format="PNG")
    else:
        merged.convert("RGB").save(out, format="JPEG", quality=95)
    return out.getvalue()


def embed_image_exif(
    image_bytes: bytes,
    capture_dt: datetime | None,
    latitude: float | None,
    longitude: float | None,
) -> bytes:
    """Inject EXIF DateTimeOriginal, OffsetTimeOriginal, and GPS into JPEG/WebP/PNG bytes."""
    with Image.open(io.BytesIO(image_bytes)) as img:
        orig_format = (img.format or "JPEG").upper()
        if orig_format not in ("JPEG", "JPG", "WEBP", "PNG"):
            return image_bytes

        try:
            existing = img.info.get("exif")
            exif_dict = piexif.load(existing) if existing else {"0th": {}, "Exif": {}, "GPS": {}, "1st": {}}
        except Exception:
            exif_dict = {"0th": {}, "Exif": {}, "GPS": {}, "1st": {}}

        exif_dict.setdefault("0th", {})[piexif.ImageIFD.Software] = b"SnapBridge"

        if capture_dt is not None:
            exif_date = capture_dt.strftime("%Y:%m:%d %H:%M:%S").encode("ascii")
            offset_bytes = _format_exif_offset(capture_dt).encode("ascii")
            exif_dict["0th"][piexif.ImageIFD.DateTime] = exif_date
            exif_dict.setdefault("Exif", {})[piexif.ExifIFD.DateTimeOriginal] = exif_date
            exif_dict["Exif"][piexif.ExifIFD.DateTimeDigitized] = exif_date
            exif_dict["Exif"][piexif.ExifIFD.OffsetTime] = offset_bytes
            exif_dict["Exif"][piexif.ExifIFD.OffsetTimeOriginal] = offset_bytes
            exif_dict["Exif"][piexif.ExifIFD.OffsetTimeDigitized] = offset_bytes

        if latitude is not None and longitude is not None:
            gps = exif_dict.setdefault("GPS", {})
            gps[piexif.GPSIFD.GPSLatitudeRef] = b"N" if latitude >= 0 else b"S"
            gps[piexif.GPSIFD.GPSLatitude] = _decimal_to_dms(latitude)
            gps[piexif.GPSIFD.GPSLongitudeRef] = b"E" if longitude >= 0 else b"W"
            gps[piexif.GPSIFD.GPSLongitude] = _decimal_to_dms(longitude)

        exif_bytes = piexif.dump(exif_dict)
        out = io.BytesIO()
        if orig_format in ("JPEG", "JPG"):
            save_img = img.convert("RGB") if img.mode not in ("RGB", "L") else img
            save_img.save(out, format="JPEG", quality=95, exif=exif_bytes)
        elif orig_format == "WEBP":
            img.save(out, format="WEBP", quality=95, exif=exif_bytes)
        else:
            img.save(out, format="PNG", exif=exif_bytes)
        return out.getvalue()


def _quicktime_creation_date(dt: datetime) -> str:
    iso = dt.isoformat()
    if len(iso) >= 6 and iso[-3] == ":" and iso[-6] in ("+", "-"):
        return iso[:-3] + iso[-2:]
    return iso.replace("+00:00", "Z")


def _video_metadata_args(
    capture_dt: datetime | None,
    latitude: float | None,
    longitude: float | None,
) -> list[str]:
    args: list[str] = ["-metadata", "com.apple.quicktime.make=Snapchat"]
    if capture_dt is not None:
        utc_iso = capture_dt.astimezone(timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ")
        qt_date = _quicktime_creation_date(capture_dt)
        args.extend(
            [
                "-metadata",
                f"creation_time={utc_iso}",
                "-metadata",
                f"com.apple.quicktime.creationdate={qt_date}",
            ]
        )
    if latitude is not None and longitude is not None:
        args.extend(
            [
                "-metadata",
                f"location={latitude:+.6f}{longitude:+.6f}/",
                "-metadata",
                f"location-eng={latitude:.6f}, {longitude:.6f}",
                "-metadata",
                f"com.apple.quicktime.location.ISO6709={latitude:+08.4f}{longitude:+09.4f}/",
            ]
        )
    return args


def _process_video_with_ffmpeg(
    video_path: Path,
    overlay_bytes: bytes | None,
    output_path: Path,
    capture_dt: datetime | None,
    latitude: float | None,
    longitude: float | None,
) -> bool:
    """Merge optional overlay and embed QuickTime/MP4 creation_time + GPS via FFmpeg."""
    if not ffmpeg_available():
        return False

    meta_args = _video_metadata_args(capture_dt, latitude, longitude)
    if overlay_bytes:
        with tempfile.NamedTemporaryFile(suffix=".png", delete=False) as tf:
            tf.write(overlay_bytes)
            ovr_path = Path(tf.name)
        try:
            cmd = [
                "ffmpeg",
                "-y",
                "-i",
                str(video_path),
                "-i",
                str(ovr_path),
                "-filter_complex",
                "[1:v][0:v]scale2ref[ovr][base];[base][ovr]overlay=0:0:format=auto,format=yuv420p[v]",
                "-map",
                "[v]",
                "-map",
                "0:a?",
                "-c:v",
                "libx264",
                "-crf",
                "20",
                "-preset",
                "veryfast",
                "-c:a",
                "copy",
                *meta_args,
                "-movflags",
                "+faststart+use_metadata_tags",
                str(output_path),
            ]
            res = subprocess.run(cmd, stdout=subprocess.PIPE, stderr=subprocess.PIPE, timeout=600, check=False)
            return res.returncode == 0 and output_path.is_file()
        finally:
            ovr_path.unlink(missing_ok=True)
    else:
        cmd = [
            "ffmpeg",
            "-y",
            "-i",
            str(video_path),
            "-c",
            "copy",
            *meta_args,
            "-movflags",
            "+faststart+use_metadata_tags",
            str(output_path),
        ]
        res = subprocess.run(cmd, stdout=subprocess.PIPE, stderr=subprocess.PIPE, timeout=120, check=False)
        return res.returncode == 0 and output_path.is_file()


def _detect_ext(data: bytes, fallback: str) -> str:
    if data.startswith(b"\xff\xd8\xff"):
        return ".jpg"
    if data.startswith(b"\x89PNG\r\n\x1a\n"):
        return ".png"
    if data.startswith(b"RIFF") and data[8:12] == b"WEBP":
        return ".webp"
    if len(data) >= 12 and data[4:8] == b"ftyp":
        return ".mp4"
    return fallback


def _read_source_bytes(source: MemorySource) -> tuple[bytes, bytes | None, str]:
    """Return (main_bytes, overlay_bytes, extension)."""
    if source.source_kind == "zip_entry":
        with zipfile.ZipFile(source.main_location, "r") as zf:
            main_bytes = zf.read(source.main_zip_member or "")
        ext = Path(source.main_zip_member or source.original_name).suffix.lower() or _detect_ext(main_bytes, ".jpg")
        overlay_bytes = None
        if source.overlay_location and source.overlay_zip_member:
            with zipfile.ZipFile(source.overlay_location, "r") as zf:
                overlay_bytes = zf.read(source.overlay_zip_member)
        return main_bytes, overlay_bytes, ext

    if source.source_kind == "local_file":
        p = Path(source.main_location)
        main_bytes = p.read_bytes()
        ext = p.suffix.lower() or _detect_ext(main_bytes, ".jpg")
        overlay_bytes = Path(source.overlay_location).read_bytes() if source.overlay_location else None
        return main_bytes, overlay_bytes, ext

    # Legacy remote URL download (supports Snapchat POST-to-signed-URL and ZIP responses)
    with httpx.Client(timeout=120.0, follow_redirects=True) as client:
        if source.is_get_request:
            resp = client.get(source.main_location)
            resp.raise_for_status()
            payload = resp.content
        else:
            # Snapchat legacy POST returns a plain-text signed URL to GET
            if "?" in source.main_location:
                base_url, query = source.main_location.split("?", 1)
                post_resp = client.post(
                    base_url,
                    content=query,
                    headers={"Content-Type": "application/x-www-form-urlencoded"},
                )
            else:
                post_resp = client.post(source.main_location)
            post_resp.raise_for_status()
            signed_url = post_resp.text.strip()
            media_resp = client.get(signed_url)
            media_resp.raise_for_status()
            payload = media_resp.content

    if payload.startswith(b"PK\x03\x04"):
        with zipfile.ZipFile(io.BytesIO(payload), "r") as zf:
            main_bytes = b""
            overlay_bytes = None
            ext = ".mp4" if source.media_type == "Video" else ".jpg"
            for info in zf.infolist():
                if info.is_dir():
                    continue
                if "-overlay" in info.filename:
                    overlay_bytes = zf.read(info)
                elif "-main" in info.filename or not main_bytes:
                    main_bytes = zf.read(info)
                    ext = Path(info.filename).suffix.lower() or _detect_ext(main_bytes, ext)
            return main_bytes, overlay_bytes, ext

    fallback_ext = ".mp4" if source.media_type == "Video" else ".jpg"
    return payload, None, _detect_ext(payload, fallback_ext)


def build_staged_filename(source: MemorySource, capture_dt: datetime | None, ext: str) -> str:
    short_id = source.item_key.replace("mem_", "")[:8]
    if capture_dt is not None:
        stamp = capture_dt.strftime("%Y-%m-%d_%H-%M-%S")
        return f"{stamp}_{short_id}{ext}"
    stem = Path(source.original_name or source.item_key).stem
    safe = "".join(c if c.isalnum() or c in "-_." else "_" for c in stem)[:48]
    return f"{safe}_{short_id}{ext}"


def process_memory_item(
    source: MemorySource,
    staging_dir: Path,
    options: ProcessingOptions,
) -> ProcessedItem:
    """Extract/download, merge overlay, inject EXIF/QuickTime metadata, and stage ready for upload."""
    staging_dir.mkdir(parents=True, exist_ok=True)
    main_bytes, overlay_bytes, ext = _read_source_bytes(source)

    lat = source.latitude if source.has_gps() else None
    lon = source.longitude if source.has_gps() else None
    capture_dt, capture_iso, capture_epoch = resolve_capture_datetime(
        source.capture_utc,
        lat,
        lon,
        use_local_timezone=options.use_local_timezone,
    )

    filename = build_staged_filename(source, capture_dt, ext)
    out_path = staging_dir / filename
    overlay_merged = False

    if source.media_type == "Image":
        data = main_bytes
        if overlay_bytes and options.merge_overlays:
            data = merge_image_overlay(data, overlay_bytes)
            overlay_merged = True
        data = embed_image_exif(data, capture_dt, lat, lon)
        out_path.write_bytes(data)
    else:
        raw_tmp = staging_dir / f".raw_{filename}"
        raw_tmp.write_bytes(main_bytes)
        try:
            wants_overlay = overlay_bytes if options.merge_overlays else None
            if ffmpeg_available():
                ok = _process_video_with_ffmpeg(
                    raw_tmp,
                    wants_overlay,
                    out_path,
                    capture_dt,
                    lat,
                    lon,
                )
                if ok:
                    overlay_merged = bool(wants_overlay)
                else:
                    # Fallback: preserve raw video rather than failing the memory.
                    raw_tmp.replace(out_path)
            else:
                raw_tmp.replace(out_path)
        finally:
            raw_tmp.unlink(missing_ok=True)

    if capture_epoch is not None:
        try:
            os.utime(out_path, (capture_epoch, capture_epoch))
        except OSError:
            pass

    final_bytes = out_path.read_bytes()
    sha256 = hashlib.sha256(final_bytes).hexdigest()
    mime_type = mimetypes.guess_type(filename)[0] or (
        "video/mp4" if source.media_type == "Video" else "image/jpeg"
    )

    return ProcessedItem(
        item_key=source.item_key,
        file_path=str(out_path.resolve()),
        filename=filename,
        mime_type=mime_type,
        media_type=source.media_type,
        sha256=sha256,
        size_bytes=len(final_bytes),
        capture_iso=capture_iso,
        capture_epoch=capture_epoch,
        latitude=lat,
        longitude=lon,
        overlay_merged=overlay_merged,
        description="Exported from Snapchat Memories via SnapBridge",
    )
