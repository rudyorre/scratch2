# Curbside E2E Testing Guide

Curbside uses a **three-layer testing pyramid** so we can ship with confidence without risking personal marketplace accounts or leaving flaky browser tests in CI.

| Layer | Command | Network | Purpose |
| :--- | :--- | :--- | :--- |
| **Unit & API** | `npm test` | Offline | Hub SQLite/auth/EXIF API tests + extension adapter host/URL unit tests |
| **Layer 1: Deterministic E2E** | `npm run test:e2e` | Offline (DNS-blocked) | Real Hub + real `web/dist` + real built MV3 extension + high-fidelity mocked marketplaces |
| **Layer 3: Snapshot Replay** | `npm run test:e2e:snapshots` | Offline (DNS-blocked) | Replays committed, sanitized marketplace HTML snapshots against real extension adapters |
| **Layer 2: Live Draft Probe** | `npm run test:live` | Real headed browser | Operator-watched probe against real logged-in personal accounts (never publishes) |

---

## Prerequisites & Setup

1. **Install dependencies and build both apps** (Layer 1, 2, and 3 test the real built `web/dist` and `extension/.output/chrome-mv3`):

   ```bash
   cd projects/curbside
   npm install
   npm run build
   ```

2. **Install Playwright's full Chromium binary**:

   ```bash
   npx playwright install chromium
   ```

   > **Important:** Chrome Manifest V3 extensions (`--load-extension`) require **full Chromium** (`channel: 'chromium'` with `--headless=new`). Playwright's smaller `chromium_headless_shell` cannot load MV3 extensions.

3. **Linux shared libraries (headless devboxes / CI)**:
   - With sudo: `sudo npx playwright install-deps chromium`
   - Without sudo: on Linux (`process.platform === 'linux'`), `e2e/playwright.config.ts`, `e2e/live/login.ts`, and `e2e/live/probe.ts` automatically prepend `~/.local/opt/chromium-deps/usr/lib/x86_64-linux-gnu` to `LD_LIBRARY_PATH` if present (no-op on macOS/Windows).

---

## Layer 1: Deterministic Mock-Site E2E (`npm run test:e2e`)

Runs the entire Curbside stack locally in headless Chromium:

- **Real Curbside Hub** (`e2e/lib/hub-fixture.ts`): boots `hub/src/app.ts` on an ephemeral `127.0.0.1:0` port backed by a temporary SQLite database, temporary uploads directory, and built `web/dist`.
- **Real MV3 Extension**: loads `extension/.output/chrome-mv3` unmodified, discovers the service worker & `extensionId`, and drives `chrome-extension://<id>/sidepanel.html`.
- **Hard Network Isolation**: launches Chromium with `--host-resolver-rules=MAP * ~NOTFOUND , EXCLUDE 127.0.0.1 , EXCLUDE localhost` so Layer 1 tests **cannot leak requests to real marketplaces**.
- **Mock Marketplaces** (`e2e/lib/mock-sites.ts`): intercepts the real marketplace URLs (`facebook.com/marketplace/*`, `nextdoor.com/*`, `*.craigslist.org/*`, `ebay.com/*`) via Playwright `context.route(...)`, allowing the production content script (`content-scripts/content.js`) to inject naturally and verifying:
  - EXIF GPS stripping & resizing on uploaded photos (`createExifTestJpeg`)
  - React native input setters, Facebook Lexical `contenteditable` paste/input handling, and `DataTransfer` photo byte injection
  - Craigslist multi-step wizard (Step 1 type → Step 2 fields → Step 3 photos → Publish)
  - Auto-capture of live listing URLs via `chrome.tabs.onUpdated`
  - Sold item delist cascade & highlight sweep
  - Graceful degradation (`brokenPlatforms`): `missingFields` warning, Copy Fields drawer, and sanitized `Copy Page Info` diagnostic

Run all deterministic tests (Layer 1 + Layer 3):

```bash
npm run test:e2e
```

---

## Layer 2: Safe Real-Account Draft Probe (`npm run test:live`)

Use Layer 2 manually when you want to verify that real marketplace DOM layouts still accept Curbside's form fills and photo injection.

### Step 1: One-Time Manual Sign-In

```bash
npm run test:live:login
# Or a single platform:
npm run test:live:login -- --platform facebook
```

This opens a **headed** Chromium window backed by a persistent profile at `~/.local/share/curbside-e2e-profile` (overridable via `CURBSIDE_E2E_PROFILE`). Sign into your accounts manually and complete any 2FA or CAPTCHA prompts yourself. Curbside **never** stores passwords or automates login.

### Step 2: Run the Draft Probe

```bash
# Default safe fill-only inspection (fills fields & photos, never publishes):
npm run test:live -- --platform facebook --mode fill-only

# Save draft + verify in drafts + delete only the synthetic [TEST DO NOT BUY] draft:
npm run test:live -- --platform ebay --mode draft-and-delete

# Capture a sanitized HTML snapshot + screenshot with personal name redaction:
npm run test:live -- --platform facebook --mode fill-only --redact "Rudy,Orre" --save-snapshot
```

### Non-Negotiable Anti-Ban & Safety Rules

1. **Never publishes:** Hard-coded button guards refuse to click `Publish`, `Post`, `Post item`, `List it`, or final submit controls.
2. **Always headed:** Runs visibly so an operator watches every action and sees any login wall or challenge immediately.
3. **Facebook pacing cooldown:** Enforces a local lockfile (`~/.local/share/curbside-e2e-profile/.last-live-run.json`) blocking repeat Facebook runs within **15 minutes** (override only deliberately with `--force`) to avoid Meta velocity flags.
4. **Synthetic test data only:** Boots an isolated local temp Hub seeded with a clearly tagged synthetic item (`[TEST DO NOT BUY] Vintage Red Lamp Test`) and a generated synthetic JPEG (no real household photos).
5. **Craigslist manual wizard pauses:** Pauses in the terminal for city/category selection and image-step advancement so zero automated wizard clicking or SMS triggers occur.
6. **Scoped cleanup:** `draft-and-delete` deletes **only** drafts whose title matches `[TEST DO NOT BUY]`.

See [`e2e/live/README.md`](./live/README.md) for the full operator quickstart and CLI flag reference.

---

## Layer 3: Sanitized DOM Snapshot Replay (`npm run test:e2e:snapshots`)

Snapshot tests replay committed, PII-free HTML files in `e2e/fixtures/snapshots/` through `context.route(...)` against the real built MV3 extension, locking in selector coverage across real marketplace layouts without network access.

```bash
npm run test:e2e:snapshots
```

### Turning a Broken Live Marketplace into a Permanent Regression Test

When a marketplace changes its DOM and auto-fill misses a field:

1. **Capture a sanitized snapshot** using Layer 2 (always pass `--redact` with any personal names/cities shown on screen):

   ```bash
   npm run test:live -- --platform facebook --mode fill-only --redact "First,Last" --save-snapshot
   ```

   Or sanitize a manually saved HTML file via `e2e/live/sanitize-snapshot.ts`.

2. **Audit the sanitized HTML before committing:**
   Open `e2e/artifacts/live-<platform>-snapshot.html` and verify there are **zero** scripts, emails, phone numbers, street addresses, ZIP codes, profile URLs, avatars, or CSRF/hidden input values.
3. **Commit the baseline fixture:**
   Copy the audited file into `e2e/fixtures/snapshots/<platform>-<case>.html` (or update the matching baseline file).
4. **Add/run the snapshot replay test** so it reproduces the missed field:

   ```bash
   npm run test:e2e:snapshots
   ```

5. **Fix the selector** in `extension/lib/adapters/<platform>.ts` (or `extension/lib/dom.ts`), rebuild the extension, and confirm green:

   ```bash
   npm run build:ext
   npm run test:e2e:snapshots
   npm run test:e2e
   ```

---

## Artifacts & Git Hygiene

These paths are gitignored and safe for local runs/debugging:

- `e2e/artifacts/` — live probe screenshots, `live-report.json`, unsaved snapshots
- `test-results/` — Playwright failure traces and screenshots
- `playwright-report/` — Playwright HTML report
- `.auth/` — local auth exports if any (note: Layer 2 persistent profile lives outside the repo at `~/.local/share/curbside-e2e-profile`)

**Never commit** raw (unsanitized) HTML captures, screenshots of personal accounts, or profile directories.
