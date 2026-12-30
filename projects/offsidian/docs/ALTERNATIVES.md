# Self-Hosted Obsidian Web Editors & Sync Alternatives

Evaluation of existing self-hosted Obsidian servers, web editors, and sync protocols against a self-hosted devbox setup:

- **Vault:** `~/vault` (a Git-backed Obsidian vault), Git-backed (`master`, synced via `obsidian-git`), 261 `.md` files across nested folders (`Projects/`, `Work/`, `Interview Prep/`, `Excalidraw/`, `blogs/`), 14 Excalidraw files, 3 `.png` attachments, 115 CRLF files, and 2 nested `.obsidian/` sub-vaults.
- **Host:** `devbox` (always-on Linux machine behind Tailscale, needing secure non-Tailnet browser/mobile access).
- **Requirements:** Zero lock-in (plain Markdown + Git), native Obsidian desktop/mobile compatibility (shortest-path `[[wikilinks]]`, `.obsidian/` untouched), Google Sign-In or passcode auth for public web access, good mobile browser UX, and tiny resource footprint.

---

## Comparison Matrix

| Solution | Architecture | Obsidian Compat | Git / Plain-File Preservation | Public Web Auth / Google Sign-In | Mobile Browser UX | Devbox Footprint |
| :--- | :--- | :--- | :--- | :--- | :--- | :--- |
| **SilverBullet** (v2/v3) | Self-hosted PWA + Go/Rust server | **Partial** — explicit full-path `[[dir/note]]` links; breaks Obsidian shortest-path links & `![[img]]` embeds | **High** (plain `.md` on disk, optional git plug; adds own config/plug pages) | **Built-in** (local users + native OIDC / Google Workspace) | **Excellent** (offline-capable PWA) | **Low** (~20–40 MB RAM, single binary / tiny container) |
| **Obsidian LiveSync** | Obsidian community plugin + CouchDB | **Full** (runs native Obsidian apps) | **Poor on server** (stores chunked docs in CouchDB; no plain-file Git tree on server without a headless bridge) | **No web UI** (CouchDB Basic Auth + E2EE passphrase for apps) | **N/A** (requires native Obsidian app) | **Medium** (CouchDB Docker container, ~150–300 MB RAM) |
| **`linuxserver/obsidian`** | Dockerized Linux desktop Obsidian streamed via KasmVNC / Selkies | **Full** (literal desktop Obsidian + plugins) | **Full** (reads/writes vault folder directly; supports `obsidian-git`) | **Proxy-only** (HTTP Basic or reverse proxy / Cloudflare Access) | **Poor** (desktop Electron UI streamed over VNC on touchscreen) | **Heavy** (~1–2 GB RAM + Chromium/Electron + X11/VNC stack) |
| **Obsidian Local REST API** | Community plugin inside running Obsidian desktop | **Full** (API delegates to live Obsidian instance) | **Full** (via Obsidian) | **API Bearer token only** (no web editor UI) | **N/A** (headless API, requires desktop GUI running) | **Heavy** (requires running desktop Obsidian continuously) |
| **Flatnotes** (vanilla / Enhanced) | Python FastAPI + Vue single container | **Low** — vanilla is strictly flat-directory (weak/no nested folder tree); no shortest-path wikilink resolver or Excalidraw guard | **High** (plain `.md` files, no DB; no built-in Git sync) | **Basic** (`none`, `password`, `totp`; OIDC only via community forks or proxy) | **Good** (clean responsive web UI) | **Low** (~50–100 MB RAM, single Docker container) |
| **TriliumNext** | Node.js server + SQLite database | **None** (proprietary hierarchical tree + HTML/CKEditor notes) | **None** (SQLite blob storage; breaks Git & Obsidian interoperability) | **Basic / Proxy** (password; OIDC via reverse proxy) | **Good** (responsive web UI) | **Medium** (~150–300 MB RAM, Node.js + SQLite) |
| **Foam** (+ `code-server`) | VS Code extensions (+ browser IDE for web) | **Moderate** (wikilinks & backlinks, no `.obsidian/` config, weak embed/callout fidelity) | **Full** (plain `.md` + native Git in VS Code) | **Proxy / Password** (`code-server` password or Cloudflare Access) | **Poor** (full IDE cramped on phone screens) | **Heavy** (`code-server` ~300–600 MB+ RAM) |
| **Quartz** (v4) | Node.js static site generator | **High (read-only)** (strong OFM parser: wikilinks, callouts, embeds, graph) | **Full (read-only)** (builds static HTML from Git repo) | **Proxy-only** (static files behind Cloudflare Access / Nginx) | **Excellent (read-only)** | **Low at serve** (static HTML; Node.js at build time) |
| **Syncthing + web editors** | P2P file sync daemon + generic editor (FileBrowser / Gitea / HedgeDoc) | **Low** (generic editors lack wikilinks, shortest-path resolve, backlinks, OFM) | **High** (plain files; Syncthing conflict files can clash with Git if unmanaged) | **Depends on editor / proxy** | **Varies** (generic textareas; iOS Syncthing needs paid Möbius Sync + no true background sync) | **Low–Medium** (Syncthing ~50–100 MB + editor) |
| **Obsidian Headless + Official Sync** | Official `ob` CLI (`obsidian-headless`) + paid Obsidian Sync ($4–$8/mo) | **Full** (1st-party E2EE sync engine) | **Full on server** (syncs plain vault folder to `devbox` for Git/scripts; still **no official web editor**) | **No web UI** (native apps + CLI only) | **N/A for browser** (uses native Obsidian mobile app) | **Low** (Node.js 22 CLI daemon, ~50–100 MB RAM) |
| **`offsidian` (this repo)** | Single static Go binary + embedded CodeMirror 6 SPA | **High** (shortest-path wikilinks, embeds, OFM, `.obsidian/` hints, Excalidraw guard, `alwaysUpdateLinks`) | **Full** (atomic writes, CRLF preservation, `.trash/`, built-in `obsidian-git`-compatible sync) | **Built-in** (Google OIDC + email allowlist, Cloudflare Access RS256 JWT, rate-limited PIN) | **Good** (mobile-first off-canvas sidebar + touch toolbar) | **Minimal** (~10–25 MB RAM, single `CGO_ENABLED=0` binary, zero external DB) |

---

## Detailed Option Notes

### 1. SilverBullet (v2/v3)
- **What it is:** Local-first, browser-native Markdown PKM with CodeMirror 6, Service Worker offline sync, Space Lua scripting, and native OIDC support. Rewritten from Deno to Go in v2.1 (late 2025) and subsequently converging on a Rust/TypeScript stack.
- **Why it is tempting:** Best-in-class self-hosted Markdown PWA, lightweight footprint, native Google/OIDC auth, plain `.md` files on disk.
- **Dealbreakers for a Git-backed Obsidian vault:**
  - **Wikilink incompatibility:** SilverBullet resolves `[[Note]]` relative to the space root rather than Obsidian's shortest-path lookup. In a Git-backed Obsidian vault, **39 of 50** resolved wikilinks rely on shortest-path resolution into subfolders (`Projects/`, `Interview Prep/`, `Work/`) — SilverBullet treats them as missing root notes and creates duplicate empty files at root.
  - **Embeds & config:** Obsidian `![[Drawing.excalidraw|500]]` and `![[Screenshot.png]]` embeds do not match SilverBullet's standard Markdown image conventions, and SilverBullet ignores `.obsidian/` while introducing its own `CONFIG`/plug files into the Git repo.

### 2. Obsidian LiveSync (Self-Hosted CouchDB)
- **What it is:** Community plugin syncing Obsidian vaults in real time over a self-hosted CouchDB instance with end-to-end encryption.
- **Dealbreakers:** Not a web editor — you still need native Obsidian installed on every device (doesn't help on a locked-down browser or quick phone web session). Also stores vault content as E2EE CouchDB chunks rather than a Git working tree on `devbox`, conflicting with the existing `obsidian-git` workflow.

### 3. `linuxserver/obsidian`
- **What it is:** Docker image running the actual Linux Electron desktop app inside an X11/KasmVNC (or Selkies) web-streamed session.
- **Dealbreakers:** Massive overkill for `devbox` (1–2 GB RAM, heavy container image, desktop rendering overhead) and painful on mobile phones (scrolling, virtual keyboard, and Vim/desktop hotkeys fight VNC touch input). No built-in Google Sign-In without an external auth proxy.

### 4. Obsidian Local REST API
- **What it is:** Community plugin exposing an authenticated local HTTPS API from a running Obsidian desktop app (great for MCP/AI agents and scripts).
- **Dealbreakers:** Requires a live GUI Obsidian instance running 24/7 and provides no web editor UI of its own.

### 5. Flatnotes (and Flatnotes-Enhanced)
- **What it is:** Database-less Python/FastAPI web notepad over a directory of Markdown files with password/TOTP auth.
- **Dealbreakers:** Vanilla Flatnotes is explicitly built for a **flat** folder of `.md` files; a Git-backed Obsidian vault has 4-level hierarchies (`Projects/Daily/2025/05/...`, `Interview Prep/System Design/Practice/...`). Even community forks (`flatnotes-enhanced`) lack Obsidian shortest-path wikilink resolution, `alwaysUpdateLinks` renames, Excalidraw file protection, CRLF preservation, and Git sync.

### 6. TriliumNext
- **What it is:** Active community continuation of Trilium Notes — powerful self-hosted hierarchical knowledge base.
- **Dealbreakers:** Stores everything in SQLite (HTML/rich-text nodes), completely abandoning plain Markdown files, Git history, and Obsidian desktop compatibility.

### 7. Foam (+ `code-server`)
- **What it is:** VS Code extension pack adding `[[wikilinks]]`, backlinks, and graph views on top of plain Markdown + Git.
- **Dealbreakers:** Browser access requires hosting `code-server` (heavy memory footprint, poor phone UX). Also lacks Obsidian callouts, `.obsidian/` integration, and Excalidraw protection.

### 8. Quartz (v4)
- **What it is:** Fast static site generator built specifically for Obsidian vaults with high-fidelity OFM rendering.
- **Dealbreakers:** Strictly **read-only**. Great for publishing a public digital garden; cannot edit notes, toggle checkboxes, paste screenshots, or push Git commits.

### 9. Syncthing + Generic Web Editors
- **What it is:** Peer-to-peer folder sync across devices paired with a generic web file editor (e.g., FileBrowser, Gitea web UI, HedgeDoc).
- **Dealbreakers:** Syncthing only syncs files (and has weak iOS background sync via Möbius Sync); pairing it with a generic web editor sacrifices wikilink autocomplete, shortest-path resolution, backlinks, OFM preview, and safe Excalidraw handling. Concurrent Syncthing + `obsidian-git` also risks conflict copies (`*.sync-conflict-*`) getting committed to Git.

### 10. Obsidian Headless (`ob`) & Official Obsidian Sync
- **What it is:** Official CLI client (`npm i -g obsidian-headless`) that syncs an E2EE Obsidian Sync vault ($4/mo Standard, $8/mo Plus) to a headless Linux server/VPS without running Electron.
- **Dealbreakers:** Obsidian still has **no official first-party web editor** (only native desktop/mobile apps, Web Clipper, and read-only Obsidian Publish). `obsidian-headless` solves server-side sync to `devbox`, not browser-based editing. *(Note: if you ever switch from `obsidian-git` to Obsidian Sync, `obsidian-headless` + `offsidian` compose cleanly — `ob sync --continuous` syncs the directory while `offsidian` serves the web editor.)*

---

## Build vs. Adopt Recommendation

**Verdict: Build a deliberately small `offsidian` (and adopt Cloudflare Access or Google OIDC for auth rather than writing a full identity provider).**

### Honest Assessment
- **When you should ADOPT instead of build:**
  - If you only need **native app sync** across laptop + phone (no browser editor): adopt **Official Obsidian Sync** ($4/mo, optionally with `obsidian-headless` on `devbox`) or keep **`obsidian-git`**.
  - If you only need **read-only web browsing**: adopt **Quartz** behind Cloudflare Access.
  - If you are willing to **leave Obsidian behind** and migrate wikilinks to explicit full paths: adopt **SilverBullet**.
- **Why building `offsidian` is justified here:**
  - No existing open-source tool hits the exact combination required for a Git-backed Obsidian vault on `devbox`:
    1. **True Obsidian vault compatibility** (shortest-path wikilinks, nested `.obsidian/` sub-vaults, Excalidraw safety, CRLF preservation, `alwaysUpdateLinks` renames, zero stray files polluting Git).
    2. **Direct browser + mobile editing** over the live `~/vault` Git working tree with `obsidian-git`-compatible pull/commit/push.
    3. **Zero-ops security outside Tailnet** (single Go binary with built-in Google OIDC / Cloudflare Access JWT verification + PIN fallback).
    4. **Negligible `devbox` footprint** (~15 MB RAM, zero Docker/CouchDB/Electron/Node runtime daemon).

### Scope Guardrails (How to Keep `offsidian` Worth Maintaining)
To prevent `offsidian` from becoming a maintenance burden, treat it strictly as a **thin web companion to Obsidian**, not an Obsidian replacement:
- **Keep in scope:** Fast tree/quick-switcher, CodeMirror 6 Markdown + Vim mode, OFM preview + interactive checkboxes, shortest-path wikilinks/backlinks/rename updates, image paste upload, Git pull/sync, rock-solid auth and path safety.
- **Explicit non-goals:** No Excalidraw canvas editor (safe read-only guard + raw opt-in only), no Obsidian community plugin runtime, no Dataview query engine, no Graph View, no Kanban drag-and-drop UI, no server-side database, and no multi-user collaboration/CRDTs (ETag optimistic locking is sufficient for a single-user vault).
