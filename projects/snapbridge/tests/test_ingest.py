from __future__ import annotations

import io
import json
import zipfile
from pathlib import Path

from PIL import Image

from snapbridge.ingest import scan_sources


def _make_jpeg(color: tuple[int, int, int] = (200, 100, 50), size: tuple[int, int] = (64, 64)) -> bytes:
    buf = io.BytesIO()
    Image.new("RGB", size, color).save(buf, format="JPEG")
    return buf.getvalue()


def _make_overlay_png(size: tuple[int, int] = (64, 64)) -> bytes:
    buf = io.BytesIO()
    img = Image.new("RGBA", size, (0, 0, 0, 0))
    for x in range(10, 30):
        for y in range(10, 30):
            img.putpixel((x, y), (255, 255, 0, 200))
    img.save(buf, format="PNG")
    return buf.getvalue()


def _write_zip_entry(zf: zipfile.ZipFile, name: str, data: bytes, dt_tuple: tuple[int, int, int, int, int, int]) -> None:
    zi = zipfile.ZipInfo(filename=name, date_time=dt_tuple)
    zf.writestr(zi, data)


def test_multipart_bundled_zip_matches_exact_timestamps_and_cross_part_overlay(tmp_path: Path) -> None:
    part1 = tmp_path / "mydata.zip"
    part2 = tmp_path / "mydata-2.zip"

    history = {
        "Saved Media": [
            {
                "Date": "2025-07-04 18:30:10 UTC",
                "Media Type": "Image",
                "Location": "Latitude, Longitude: 34.052235, -118.243683",
                "Download Link": "",
            },
            {
                "Date": "2025-07-04 19:00:00 UTC",
                "Media Type": "Image",
                "Location": "Latitude, Longitude: 0.0, 0.0",  # Null Island should be stripped
                "Download Link": "",
            },
        ]
    }

    with zipfile.ZipFile(part1, "w") as z1:
        z1.writestr("json/memories_history.json", json.dumps(history))
        _write_zip_entry(
            z1,
            "memories/2025-07-04_abc111-main.jpg",
            _make_jpeg((10, 20, 30)),
            (2025, 7, 4, 18, 30, 10),
        )
        _write_zip_entry(
            z1,
            "memories/2025-07-04_def222-main.jpg",
            _make_jpeg((40, 50, 60)),
            (2025, 7, 4, 19, 0, 0),
        )

    # Put overlay in part 2 to prove cross-ZIP pairing works!
    with zipfile.ZipFile(part2, "w") as z2:
        _write_zip_entry(
            z2,
            "memories/2025-07-04_abc111-overlay.png",
            _make_overlay_png(),
            (2025, 7, 4, 18, 30, 10),
        )

    summary = scan_sources([part1, part2])
    assert summary.export_format == "bundled_zip"
    assert summary.total_items == 2
    assert summary.images == 2
    assert summary.videos == 0
    assert summary.with_overlays == 1
    assert summary.with_gps == 1  # (0.0, 0.0) filtered out!

    by_name = {i.original_name: i for i in summary.items}
    la_item = by_name["2025-07-04_abc111-main.jpg"]
    assert la_item.match_method == "timestamp"
    assert la_item.has_overlay()
    assert la_item.overlay_location == str(part2.resolve())
    assert abs((la_item.latitude or 0) - 34.052235) < 1e-5

    zero_item = by_name["2025-07-04_def222-main.jpg"]
    assert not zero_item.has_gps()
    assert zero_item.latitude is None


def test_legacy_html_export_parsing(tmp_path: Path) -> None:
    html_file = tmp_path / "memories_history.html"
    html_file.write_text(
        """
        <table>
          <tr>
            <td>2024-11-15 05:12:33 UTC</td>
            <td>Video</td>
            <td>Latitude, Longitude: 40.7128, -74.0060</td>
            <td><a onclick="downloadMemories('https://snap.example/dl?id=1', this, false)">Download</a></td>
          </tr>
        </table>
        """,
        encoding="utf-8",
    )

    summary = scan_sources([html_file])
    assert summary.export_format == "legacy_html"
    assert summary.total_items == 1
    assert summary.videos == 1
    item = summary.items[0]
    assert item.source_kind == "remote_url"
    assert item.is_get_request is False
    assert item.main_location == "https://snap.example/dl?id=1"
    assert abs((item.latitude or 0) - 40.7128) < 1e-4
