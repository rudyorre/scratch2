# SnapBridge

Local-first Snapchat Memories exporter with a guided browser wizard, resumable SQLite ledger, and pluggable destination adapters (**Google Photos**, **Immich**, **Local Folder / NAS**, and **Apple Photos / iCloud**).

Built to improve on single-script local downloaders by reading multi-part export ZIPs directly (preserving exact internal timestamps for GPS matching), fixing EXIF/QuickTime metadata and overlays automatically, and pushing straight to your photo library with quota-safe pause/resume.

## Why SnapBridge?

- **Drop raw `.zip` files directly** — reads multi-part `mydata*.zip` archives in place without unzipping, using exact ZIP header timestamps (`ZipInfo.date_time`) to pair every memory to its `json/memories_history.json` GPS & timestamp entry. Also supports extracted folders and legacy `memories_history.html` download links.
- **Metadata & overlay fidelity** — composites transparent `-overlay` captions/stickers onto photos (Pillow) and videos (FFmpeg), writes EXIF `DateTimeOriginal` + `OffsetTimeOriginal` + GPS (converting UTC to local capture time via GPS coordinates and skipping Snapchat's `(0.0, 0.0)` Null Island coords), and injects QuickTime `com.apple.quicktime.creationdate` + ISO 6709 GPS for MP4s.
- **Pluggable destination adapters** — clean `DestinationAdapter` interface (`src/snapbridge/adapters/`) so switching from Google Photos to Immich, a NAS folder, or Apple Photos/iCloud is one click.
- **Resumable & quota-aware** — SQLite WAL state store tracks each memory independently across `process` and `upload`. If Google Photos hits its 10,000 req/day API quota, SnapBridge auto-pauses (`quota_paused`) so you can click **Resume** the next day with zero duplicate work.
- **100% local & private** — no third-party servers. OAuth tokens and API keys stay in a `0600` local SQLite database (`~/.local/share/snapbridge/snapbridge.db`).

## Quick Start

Requires Python 3.10+ and [`uv`](https://docs.astral.sh/uv/). Optional: install `ffmpeg` (`brew install ffmpeg` / `sudo apt install ffmpeg`) for video overlay merging and MP4 metadata rewriting.

```bash
cd projects/snapbridge
uv sync
uv run snapbridge ui
```

This opens the 4-step migration wizard at `http://127.0.0.1:8788`:

1. **Get Export** — checklist for requesting **Memories** + **JSON Files** at `accounts.snapchat.com`.
2. **Load & Inspect** — paste local path(s) (zero-copy for multi-GB ZIPs) or drag-and-drop `mydata*.zip`; inspect photos, videos, overlays, GPS coverage, and warnings before running.
3. **Choose Destination** — pick **Google Photos**, **Immich**, **Local Folder / NAS**, or **Apple Photos / iCloud**, follow the inline setup steps, and click **Test Connection**.
4. **Migrate** — watch live two-stage progress over SSE, pause/resume anytime, and retry any failed items individually.

## CLI Usage

Every feature works headlessly too:

```bash
# Dry-run inspect multi-part ZIPs or an extracted export folder
uv run snapbridge scan ~/Downloads/mydata.zip ~/Downloads/mydata-2.zip

# List installed destination adapters
uv run snapbridge adapters

# Export to Google Photos (after connecting OAuth once in `snapbridge ui`)
uv run snapbridge run ~/Downloads/mydata*.zip --to google_photos --album "Snapchat Memories"

# Export to Immich
uv run snapbridge run ~/Downloads/mydata*.zip --to immich \
  --server-url https://photos.example.com --api-key "$IMMICH_API_KEY" --album "Snapchat Memories"

# Export organized EXIF-fixed files to a local folder / NAS
uv run snapbridge run ~/Downloads/mydata*.zip --to local --output-dir ~/Snapchat-Archive --layout year_month

# Resume a paused or quota-paused job
uv run snapbridge jobs
uv run snapbridge resume <job_id> --retry-failed
```

## Destination Adapters

| Adapter ID | Destination | How It Works |
| :--- | :--- | :--- |
| `google_photos` | Google Photos | OAuth2 (`photoslibrary.appendonly`), 2-step `/v1/uploads` + batched `/v1/mediaItems:batchCreate` (up to 50/req ≈ 9,800 items/day under the 10k req/day quota), album creation, 429 exponential backoff + `quota_paused` auto-pause. |
| `immich` | Immich | `POST /api/assets` with SHA-256 `deviceAssetId` dedupe, original `fileCreatedAt`, and automatic album assignment. |
| `local` | Local Folder / NAS | Writes files organized by `YYYY/MM`, `YYYY`, or flat, preserving exact capture `mtime`. |
| `icloud` | Apple Photos / iCloud | Apple has no public iCloud upload API. On macOS, imports QuickTime/EXIF-fixed batches into Photos.app via AppleScript (which syncs to iCloud Photos). On Linux/Windows, writes a ready-to-import bundle folder. |

### Adding a New Adapter

Subclass `DestinationAdapter` in `src/snapbridge/adapters/`, define `meta = AdapterMeta(...)`, implement `test_connection()` and `upload_batch()`, and register it via `register_adapter(MyAdapter)` (or add it to `ADAPTER_REGISTRY` in `src/snapbridge/adapters/__init__.py`). The web wizard renders its config form and setup steps dynamically from `AdapterMeta`.

## Tests

```bash
uv sync --extra dev
uv run pytest
```

## Attribution

Snapchat export layout detection, EXIF/QuickTime metadata tags, and overlay pairing incorporate and build upon MIT-licensed ideas from [`andrefecto/Snapchat-Memories-Downloader`](https://github.com/andrefecto/Snapchat-Memories-Downloader).
