# VALF // VCT Americas Fantasy

Self-hosted, fast PWA fantasy league for **VCT Americas**, built on a reverse-engineered implementation of the [Valorant Fantasy League](https://www.valorantfantasyleague.net/) (VFL) 6-player scoring algorithm (analyzed with `morluto/rea` — see [REVERSE_ENGINEERING.md](./REVERSE_ENGINEERING.md)).

## Features

- **VCT Americas Only (Live 2027 Kickoff)**: Tracks **VCT 2027: Americas Kickoff** (`vlr.gg/event/3178`) with all 12 participating Americas teams, live 2027 active rosters, recent VLR.gg form (Rating/ACS/KPR/top agents), and all 31 scheduled bracket matches across GW 1–4.
- **Direct VLR.gg Live Scraper (No Third-Party API Needed)**: Scrapes teams, active rosters, recent agent stats, bracket matchups, and completed match box scores directly from `vlr.gg` via 1-click UI sync (`POST /api/admin/sync-event`), CLI (`sync-event`), and a polite background poller (`-sync-interval 30m`).
- **Exact Verified VFL Algorithm**: 6-player squad (`1 Duelist · 1 Initiator · 1 Controller · 1 Sentinel · 2 Wildcards`), `50 VP` budget cap, max 2 players per VCT team, `1 IGL (2×)` captain (doubles positive & negative points), 3 free transfers/GW after initial draft, top-2 gameweek cap, automatic stand-in attribution, and exact VLR.gg kill/map/rating scoring.
- **Zero-Friction Handle Sign-Up**: No SSO, no OAuth, no passwords — open the URL, pick a handle, draft your 6 players, and compete.
- **6 Minimum Managers (Unlimited Scale)**: Readiness tracker highlights league launch at 6+ valid squads and scales cleanly to any number of managers.
- **Persistent Rankings & Leaderboard**: Single-binary Go server with **SQLite WAL** persistence (`leaderboard_snapshots`, per-GW locked rosters, rank deltas `▲`/`▼`).
- **Live VLR.gg Sync**: Paste any VCT Americas `https://www.vlr.gg/<id>/...` match URL to scrape, score, and immediately update the persistent leaderboard.
- **Fast Installable PWA**: Vanilla TypeScript + Vite frontend embedded directly into the Go binary (`//go:embed`) with service-worker caching and offline viewing.

## Quick Start

```bash
# Build PWA + run all tests + compile static Go binary
npm --prefix web install && npm --prefix web run build
CGO_ENABLED=0 go vet ./... && CGO_ENABLED=0 go test -v ./...
CGO_ENABLED=0 go build -trimpath -ldflags="-s -w" -o vfl-americas ./cmd/vfl-americas

# Run locally (auto-seeds VCT Americas SQLite WAL database on first boot)
./vfl-americas serve -addr 127.0.0.1:8084 -db ~/.local/share/vfl-americas/vfl.db
```

CLI commands:

```bash
./vfl-americas serve -addr 127.0.0.1:8084 -db ~/.local/share/vfl-americas/vfl.db
./vfl-americas sync-vlr -gw 1 https://www.vlr.gg/706349/leviat-n-vs-furia-vct-2026-americas-stage-2-w1
./vfl-americas rescore
```

## Free Devbox Hosting (`rudbase.com`)

1. **Systemd user service** (`~/.config/systemd/user/vfl-americas.service`):
   ```ini
   [Unit]
   Description=VALF VCT Americas Fantasy PWA
   After=network-online.target
   Wants=network-online.target

   [Service]
   Type=simple
   ExecStart=%h/.local/bin/vfl-americas serve -addr 127.0.0.1:8084 -db %h/.local/share/vfl-americas/vfl.db
   Restart=on-failure
   RestartSec=5s

   [Install]
   WantedBy=default.target
   ```
   ```bash
   make install
   systemctl --user daemon-reload
   systemctl --user enable --now vfl-americas.service
   ```
2. **Expose publicly for $0**:
   - **Instant (Tailscale Funnel)**: `tailscale funnel --bg 8084` -> live public HTTPS at `https://<node>.<tailnet>.ts.net/`. Pair with a free Namecheap URL Redirect from `vfl.rudbase.com` -> your Funnel URL (or add a slot to `rudbase.com`).
   - **Native custom domain (`https://vfl.rudbase.com`) for $0**: Create a free Cloudflare Tunnel (`cloudflared`) pointing `vfl.rudbase.com` -> `http://127.0.0.1:8084` (requires using Cloudflare's free DNS for `rudbase.com`).
