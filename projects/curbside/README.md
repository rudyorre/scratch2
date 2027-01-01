# Curbside

Zero-AI, self-hosted household decluttering hub and Chrome Side Panel assistant for cross-posting and closing out local classifieds (**Facebook Marketplace**, **Nextdoor**, **Craigslist**, and optional **eBay**).

Designed specifically to be dead simple for a non-technical parent using an **iPhone** (snapping photos in the garage, tapping *Mark as Sold* in the driveway) and a **Windows PC with Chrome** (guided Side Panel posting & one-sweep closeouts).

## Architecture

- **`shared/`** — Canonical types, plain-English labels, pickup footer builder, eBay Sold Comps URL builder, and Craigslist 48h/12h guardrails.
- **`hub/`** — Lightweight Node 22 + Hono + built-in `node:sqlite` (WAL) + `sharp` server. Strips EXIF GPS coordinates and resizes photos to max 1600px JPEGs on upload. Secures all routes and photos behind username/password sessions (`scrypt` + 90-day `HttpOnly` cookie + login rate-limiting + optional 1-tap QR login link) and revocable extension bearer tokens.
- **`web/`** — 60+-friendly responsive web app (18px+ text, 50px+ labeled buttons, scoreboard, 3-field item form, live iPhone QR photo bridge, 14-day stale-item price-drop / free / donate nudges).
- **`extension/`** — Manifest V3 Chrome Side Panel extension built with **WXT**. Runs one uniform guided flow across Facebook Marketplace, Nextdoor, Craigslist, and eBay:
  - Background service worker proxies all Hub API & image fetches (avoiding Chrome Local Network Access & page CSP blocks).
  - Human-paced form filling with React native setter + Lexical `contenteditable` support + `DataTransfer` photo injection.
  - Never auto-clicks final **Publish** or irreversible **Delete**; includes a built-in **Copy Fields** fallback drawer and a sanitized **Copy Page Info** diagnostic button.

## Quick Start (Devbox / Local)

Requires **Node.js 22+**.

```bash
cd projects/curbside
npm install
npm run build
npm start
```

Open `http://127.0.0.1:8787` to create the initial login (or pass `CURBSIDE_ADMIN_USER` and `CURBSIDE_ADMIN_PASS` via environment variables).

### Environment Variables

| Variable | Default | Purpose |
| :--- | :--- | :--- |
| `PORT` | `8787` | HTTP listen port |
| `HOST` | `127.0.0.1` | Bind address (keep `127.0.0.1` behind Cloudflare Tunnel / Caddy) |
| `CURBSIDE_DATA_DIR` | `./data` | Directory for `curbside.db` and EXIF-stripped `uploads/` |
| `CURBSIDE_SECURE_COOKIE` | auto (`https`) | Force `Secure` cookie flag (`1` or `0`) |
| `CURBSIDE_ADMIN_USER` | *(optional)* | Seed initial username when DB has no users |
| `CURBSIDE_ADMIN_PASS` | *(optional)* | Seed initial password (min 6 chars) when DB has no users |
| `CURBSIDE_CF_TEAM_DOMAIN` | *(optional)* | Cloudflare Access team domain (e.g. `rudbase.cloudflareaccess.com`) for Google Sign-In JWT verification |
| `CURBSIDE_CF_AUD` | *(optional)* | Cloudflare Access Application Audience (`AUD`) tag (must be set with `CURBSIDE_CF_TEAM_DOMAIN`) |

## Hosting on a Devbox (No Tailscale Required on Dad's Phone)

Expose `http://127.0.0.1:8787` over HTTPS via **Cloudflare Tunnel** (`cloudflared tunnel --url http://127.0.0.1:8787`) or **Caddy** at a clean subdomain (e.g. `https://curbside.rudbase.com`).

1. Open `https://curbside.rudbase.com`, create Dad's username/password, and fill out **Setup** (cross streets, default pickup note, default sites).
2. **Pair Dad's iPhone:** Click **Generate iPhone Sign-In QR** in Setup → scan once with his iPhone camera → in Safari tap **Share → Add to Home Screen**.
3. **Install Chrome Extension on Dad's Windows PC:**
   - Copy `projects/curbside/extension/.output/chrome-mv3` (built via `npm run build:ext`).
   - In Windows Chrome open `chrome://extensions`, enable **Developer mode**, click **Load unpacked**, and select `chrome-mv3`.
   - Pin the **Curbside** icon to Chrome's toolbar, click it, and paste the Hub URL + an **Extension Connection Key** from Setup.

## Development & Verification

```bash
npm run typecheck
npm test
npm run build
```

### Testing (Unit, Deterministic E2E, Snapshots & Safe Live Probe)

- `npm test` — Hub SQLite/auth/EXIF tests + extension adapter unit tests (offline).
- `npm run test:e2e` — Deterministic Playwright E2E against the built web app & real MV3 extension with mocked marketplaces and DNS blocked (`npm run build` required first).
- `npm run test:e2e:snapshots` — Replays committed, PII-free DOM snapshots in `e2e/fixtures/snapshots/` through the real extension.
- `npm run test:live:login` / `npm run test:live -- --platform facebook --mode fill-only` — Operator-watched headed real-account draft probe (never publishes).

See [`e2e/TESTING.md`](./e2e/TESTING.md) and [`e2e/live/README.md`](./e2e/live/README.md) for prerequisites, safety rules, and CLI flags.

For live dev with hot reload:

```bash
npm run dev:hub   # http://127.0.0.1:8787
npm run dev:web   # http://localhost:5173 (proxies /api to hub)
npm run dev:ext   # WXT dev browser
```
