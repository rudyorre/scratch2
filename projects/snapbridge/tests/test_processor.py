from __future__ import annotations

import io
from pathlib import Path

import piexif
from PIL import Image

from snapbridge.models import MemorySource, ProcessingOptions
from snapbridge.processor import process_memory_item


def test_process_image_merges_overlay_and_writes_local_timezone_exif(tmp_path: Path) -> None:
    main_path = tmp_path / "2025-07-04_aaa-main.jpg"
    ovr_path = tmp_path / "2025-07-04_aaa-overlay.png"

    Image.new("RGB", (60, 60), (0, 0, 200)).save(main_path, format="JPEG")
    ovr = Image.new("RGBA", (30, 30), (255, 255, 0, 255))  # different size -> must resize cleanly
    ovr.save(ovr_path, format="PNG")

    src = MemorySource(
        item_key="mem_1234567890abcdef",
        source_kind="local_file",
        media_type="Image",
        capture_utc="2025-07-04 18:30:10 UTC",  # 11:30:10 AM PDT (-07:00) in Los Angeles
        latitude=34.052235,
        longitude=-118.243683,
        main_location=str(main_path),
        overlay_location=str(ovr_path),
        original_name=main_path.name,
    )

    processed = process_memory_item(src, tmp_path / "staging", ProcessingOptions(merge_overlays=True, use_local_timezone=True))
    assert processed.overlay_merged is True
    assert processed.capture_iso == "2025-07-04T11:30:10-07:00"
    assert processed.filename.startswith("2025-07-04_11-30-10_")

    out_bytes = Path(processed.file_path).read_bytes()
    with Image.open(io.BytesIO(out_bytes)) as img:
        # Overlay was opaque yellow -> center pixel should be close to yellow (after JPEG compression)
        r, g, b = img.getpixel((30, 30))
        assert r > 220 and g > 220 and b < 40
        exif = piexif.load(img.info["exif"])

    assert exif["Exif"][piexif.ExifIFD.DateTimeOriginal] == b"2025:07:04 11:30:10"
    assert exif["Exif"][piexif.ExifIFD.OffsetTimeOriginal] == b"-07:00"
    assert exif["GPS"][piexif.GPSIFD.GPSLatitudeRef] == b"N"
    assert exif["GPS"][piexif.GPSIFD.GPSLongitudeRef] == b"W"
