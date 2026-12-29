from __future__ import annotations

import argparse
import json
import sys
import webbrowser
from pathlib import Path

import uvicorn

from snapbridge import __version__
from snapbridge.adapters import list_adapters_meta
from snapbridge.ingest import scan_sources
from snapbridge.models import ProcessingOptions
from snapbridge.runner import PipelineRunner
from snapbridge.state import StateStore
from snapbridge.web.app import create_app


def _cmd_ui(args: argparse.Namespace) -> int:
    store = StateStore(Path(args.data_dir) if args.data_dir else None)
    app = create_app(store=store)
    url = f"http://{args.host}:{args.port}"
    print(f"SnapBridge v{__version__} running at {url}")
    if not args.no_open:
        try:
            webbrowser.open(url)
        except Exception:
            pass
    uvicorn.run(app, host=args.host, port=args.port, log_level="warning")
    return 0


def _cmd_scan(args: argparse.Namespace) -> int:
    summary = scan_sources(args.paths)
    if args.json:
        print(json.dumps(summary.to_public_dict(), indent=2))
        return 0
    print(f"Format:   {summary.export_format}")
    print(f"Total:    {summary.total_items} ({summary.images} images, {summary.videos} videos)")
    print(f"Overlays: {summary.with_overlays}")
    print(f"GPS:      {summary.with_gps}/{summary.total_items}")
    print(f"Range:    {summary.earliest_utc or '?'} -> {summary.latest_utc or '?'}")
    print(f"FFmpeg:   {'available' if summary.ffmpeg_available else 'missing'}")
    for w in summary.warnings:
        print(f"Warning:  {w}")
    return 0


def _cmd_adapters(_args: argparse.Namespace) -> int:
    for meta in list_adapters_meta():
        print(f"- {meta['id']:14s} {meta['name']}: {meta['tagline']}")
    return 0


def _cmd_run(args: argparse.Namespace) -> int:
    store = StateStore(Path(args.data_dir) if args.data_dir else None)
    runner = PipelineRunner(store)
    adapter_config: dict = {}
    if args.output_dir:
        adapter_config["output_dir"] = args.output_dir
        adapter_config["bundle_dir"] = args.output_dir
    if args.layout:
        adapter_config["layout"] = args.layout
    if args.album is not None:
        adapter_config["album_name"] = args.album
    if args.server_url:
        adapter_config["server_url"] = args.server_url
    if args.api_key:
        adapter_config["api_key"] = args.api_key

    opts = ProcessingOptions(
        merge_overlays=not args.no_overlays,
        use_local_timezone=not args.utc,
        deduplicate=not args.no_dedupe,
        media_filter=args.filter,
        album_name=args.album or "Snapchat Memories",
    )

    job, summary = runner.create_job_from_paths(
        paths=args.paths,
        adapter_id=args.to,
        adapter_config=adapter_config,
        options=opts,
    )
    print(f"Created {job['id']} ({summary.total_items} items, format={summary.export_format}) -> adapter '{args.to}'")
    for w in summary.warnings:
        print(f"Warning: {w}")

    def _log(evt: dict) -> None:
        t = evt.get("type")
        c = evt["job"]["counts"]
        if t in ("progress", "completed", "quota_paused", "error"):
            print(
                f"\r[{evt['job']['status']}] processed={c['processed_done']}/{c['total']} "
                f"uploaded={c['uploaded_done']}/{c['total']} failed={c['processed_failed'] + c['uploaded_failed']}",
                end="",
                flush=True,
            )

    runner.subscribe(job["id"], _log)
    result = runner.run_job(job["id"])
    print()
    if result.get("error_message"):
        print(f"Note: {result['error_message']}")
    return 0 if result["status"] in ("completed", "quota_paused") else 1


def _cmd_resume(args: argparse.Namespace) -> int:
    store = StateStore(Path(args.data_dir) if args.data_dir else None)
    runner = PipelineRunner(store)
    if args.retry_failed:
        n = store.reset_failed_items(args.job_id)
        print(f"Reset {n} failed item(s).")
    result = runner.run_job(args.job_id)
    print(json.dumps({"id": result["id"], "status": result["status"], "counts": result["counts"]}, indent=2))
    return 0 if result["status"] in ("completed", "quota_paused") else 1


def _cmd_jobs(args: argparse.Namespace) -> int:
    store = StateStore(Path(args.data_dir) if args.data_dir else None)
    for j in store.list_jobs():
        c = j["counts"]
        print(f"{j['id']}  {j['status']:12s}  {j['adapter_id']:14s}  {c['uploaded_done']}/{c['total']} uploaded  ({j['created_at']})")
    return 0


def build_parser() -> argparse.ArgumentParser:
    p = argparse.ArgumentParser(prog="snapbridge", description="Seamless Snapchat Memories exporter with destination adapters.")
    p.add_argument("--data-dir", help="Override SnapBridge state/DB directory (default: ~/.local/share/snapbridge)")
    sub = p.add_subparsers(dest="cmd", required=True)

    ui = sub.add_parser("ui", help="Launch the local guided web wizard")
    ui.add_argument("--host", default="127.0.0.1")
    ui.add_argument("--port", type=int, default=8788)
    ui.add_argument("--no-open", action="store_true", help="Do not open a browser window automatically")
    ui.set_defaults(func=_cmd_ui)

    scan = sub.add_parser("scan", help="Dry-run inspect Snapchat export ZIP(s) or folder")
    scan.add_argument("paths", nargs="+")
    scan.add_argument("--json", action="store_true")
    scan.set_defaults(func=_cmd_scan)

    adapters = sub.add_parser("adapters", help="List available destination adapters")
    adapters.set_defaults(func=_cmd_adapters)

    run = sub.add_parser("run", help="Run a headless export to a destination adapter")
    run.add_argument("paths", nargs="+")
    run.add_argument("--to", required=True, help="Adapter ID (google_photos, immich, local, icloud)")
    run.add_argument("--album", default="Snapchat Memories")
    run.add_argument("--output-dir", help="Destination folder for local / icloud adapters")
    run.add_argument("--layout", choices=["year_month", "year", "flat"], default="year_month")
    run.add_argument("--server-url", help="Immich server URL")
    run.add_argument("--api-key", help="Immich API key")
    run.add_argument("--filter", choices=["all", "images", "videos"], default="all")
    run.add_argument("--no-overlays", action="store_true")
    run.add_argument("--no-dedupe", action="store_true")
    run.add_argument("--utc", action="store_true", help="Keep UTC timestamps instead of GPS local timezone")
    run.set_defaults(func=_cmd_run)

    resume = sub.add_parser("resume", help="Resume a paused or quota-paused job")
    resume.add_argument("job_id")
    resume.add_argument("--retry-failed", action="store_true")
    resume.set_defaults(func=_cmd_resume)

    jobs = sub.add_parser("jobs", help="List saved migration jobs")
    jobs.set_defaults(func=_cmd_jobs)

    return p


def main(argv: list[str] | None = None) -> int:
    parser = build_parser()
    args = parser.parse_args(argv)
    return int(args.func(args))


if __name__ == "__main__":
    sys.exit(main())
