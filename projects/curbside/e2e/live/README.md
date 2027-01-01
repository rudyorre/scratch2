# Curbside Live Probe & Snapshot Sanitizer (Layer 2 + Layer 3)

Safe, **headed-only** verification of the real Curbside MV3 Chrome extension against your logged-in personal marketplace accounts — **never publishes a listing**, never stores credentials, and strips all PII before saving any DOM snapshot.

---

## Hard Safety Guarantees

- **Never publishes:** Every programmatic click is checked on its exact DOM element against a hard-coded denylist (`Publish`, `Repost`, `Post`, `Post item`, `List it`, `List with displayed fees`, `List`, `Submit`, `Complete listing`, `Create listing`, `Next`, `Continue`, plus bulk-delete guards) and an explicit allowlist (`Save draft`, `Save for later`, `Discard`, `Delete` strictly scoped to a verified single-item `[TEST DO NOT BUY]` card/row and popup menu).
- **Always headed:** Chromium always opens visibly so you watch every step.
- **No stored passwords / no automated login:** You sign in manually once in a local persistent profile (`~/.local/share/curbside-e2e-profile`, outside git). If a login wall or CAPTCHA/checkpoint appears, the probe stops immediately.
- **Facebook anti-velocity cooldown:** A local lockfile (`~/.local/share/curbside-e2e-profile/.last-live-run.json`) blocks repeat Facebook runs within **15 minutes** unless you explicitly pass `--force`.
- **Synthetic test data only:** Boots a temporary isolated Curbside Hub on `127.0.0.1` seeded with `[TEST DO NOT BUY] Vintage Red Lamp Test` (`$99`) and a generated synthetic SVG-to-JPEG image (zero personal photos or EXIF data). Your real Hub config in the browser profile is restored on exit.

---

## Prerequisites

From the Curbside directory (`projects/curbside`):

```bash
npm run build:ext
```

---

## 1. One-Time Manual Login

Open a persistent headed Chromium window with the built Curbside extension loaded:

```bash
npm run test:live:login
# or target one site:
node e2e/live/login.ts --platform facebook
```

Sign into Facebook Marketplace, Nextdoor, Craigslist, and/or eBay manually (completing any 2FA or CAPTCHA prompts yourself), then press **Enter** in the terminal or close Chromium. Cookies remain only in `~/.local/share/curbside-e2e-profile` (override with `CURBSIDE_E2E_PROFILE=/path/to/profile`).

---

## 2. Run a Safe `fill-only` Probe (Default)

Fills the live create form using the real MV3 extension, reads back actual DOM values (Photos / Title / Price / Description), captures a screenshot and a sanitized DOM snapshot in `e2e/artifacts/`, and leaves the browser open for visual inspection without publishing:

```bash
# Recommended: pass your name(s) via --redact (or CURBSIDE_REDACT="First,Last")
node e2e/live/probe.ts --platform facebook --mode fill-only --redact "Rudy,Orre"

# Or via npm script:
npm run test:live -- --platform nextdoor --redact "Rudy,Orre"

# Multiple platforms:
node e2e/live/probe.ts --platform facebook,nextdoor,ebay --redact "Rudy,Orre"
```

### Craigslist Interactive Flow

Craigslist requires manual city/category selection to avoid wizard automation or SMS triggers:

```bash
node e2e/live/probe.ts --platform craigslist --redact "Rudy,Orre"
```

1. Manually select your city, **for sale by owner**, and category in the open Chromium window until the Title/Price/Description form appears, then press **Enter**.
2. Optionally click **Continue** in the browser to reach the **Add Images** step and press **Enter** again to verify photo injection (or type `skip` + Enter).
3. The probe clicks `discard` if present and closes without ever clicking **Publish**.

---

## 3. Run `draft-and-delete` Verification (Facebook & eBay)

Saves a real draft, verifies it appears in your drafts/selling view, deletes **only** the draft containing `[TEST DO NOT BUY]`, and confirms removal:

```bash
node e2e/live/probe.ts --platform facebook --mode draft-and-delete --redact "Rudy,Orre"
node e2e/live/probe.ts --platform ebay --mode draft-and-delete --redact "Rudy,Orre"
```

*(Nextdoor and Craigslist do not use persistent drafts here; they discard/close without clicking Post or Publish.)*

---

## 4. Save a Sanitized Snapshot When a Site Breaks (Layer 2 → Layer 3)

Every probe run writes a sanitized snapshot to `e2e/artifacts/live-<platform>-snapshot.html` (gitignored) and a structured report to `e2e/artifacts/live-report.json`. Pass `--save-snapshot` to print the exact promotion command:

```bash
node e2e/live/probe.ts --platform facebook --save-snapshot --redact "Rudy,Orre"
```

1. Open `e2e/artifacts/live-facebook-snapshot.html` and verify no personal info remains.
2. Copy it into `e2e/fixtures/snapshots/facebook-create.html` (git-tracked).
3. Fix the adapter in `extension/lib/adapters/` and run Layer 3 snapshot replay tests:

```bash
npm run test:e2e:snapshots
```

### Standalone HTML Sanitizer CLI

You can also sanitize any raw saved HTML file directly:

```bash
node e2e/live/sanitize-snapshot.ts \
  --input /tmp/raw-marketplace.html \
  --output e2e/fixtures/snapshots/facebook-create.html \
  --origin https://www.facebook.com \
  --redact "Rudy,Orre"
```

---

## CLI Reference

| Script | Flags |
| --- | --- |
| `e2e/live/login.ts` | `--platform, -p facebook\|nextdoor\|craigslist\|ebay\|all` (default: `all`), `--profile <dir>`, `--help, -h` |
| `e2e/live/probe.ts` | `--platform, -p <list\|all>` (required), `--mode, -m fill-only\|draft-and-delete` (default: `fill-only`), `--redact "Name1,Name2"`, `--save-snapshot`, `--force`, `--no-pause`, `--profile <dir>`, `--help, -h` |
| `e2e/live/sanitize-snapshot.ts` | `--input, -i <file\|->`, `--output, -o <file>`, `--origin <url>`, `--redact "Name1,Name2"`, `--help, -h` |
