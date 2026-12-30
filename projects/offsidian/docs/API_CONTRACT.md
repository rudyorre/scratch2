# offsidian HTTP API Contract

All JSON responses use `Content-Type: application/json; charset=utf-8`.
Error responses return `{ "error": "<message>", "code"?: "<machine_code>", "retryAfterSec"?: <number> }`.
All vault paths are relative POSIX paths without a leading slash (e.g. `README.md`, `Projects/Architecture Design.md`).

Mutating endpoints (`PUT`, `POST`, `DELETE`) verify `Origin` / `Sec-Fetch-Site` when cookie-authenticated (CSRF protection).
All endpoints under `/api/*` EXCEPT `/api/health` and `/api/auth/*` require authentication whenever auth is enabled.

---

## Health & Auth

### `GET /api/health`
Unauthenticated liveness probe.
- `200`: `{ "ok": true }`

### `GET /api/auth/status`
Returns active session and enabled auth methods.
- `200`:
```json
{
  "authenticated": true,
  "authRequired": true,
  "user": { "email": "rudyorre@gmail.com", "method": "google" },
  "methods": { "google": true, "cloudflare": false, "pin": true }
}
```
(`user` is `null` when unauthenticated; `method` is `"google" | "cloudflare" | "pin" | "none"`.)

### `GET /api/auth/google/login`
Redirects (`302`) to Google OIDC authorization URL using PKCE + state cookie. Optional `?next=/...` (relative path only).

### `GET /api/auth/google/callback`
Handles OAuth callback, verifies `state`, PKCE `code_verifier`, `id_token` / userinfo `email_verified === true`, and `email` in allowlist. Sets signed `HttpOnly; SameSite=Lax; Path=/` session cookie (`Secure` on HTTPS / forwarded HTTPS) and redirects to `/`.

### `POST /api/auth/pin`
- Request: `{ "pin": "..." }`
- `200`: `{ "ok": true }` (sets signed HttpOnly session cookie)
- `401`: `{ "error": "invalid passcode", "code": "invalid_pin" }`
- `429`: `{ "error": "too many attempts", "code": "rate_limited", "retryAfterSec": 60 }`

### `POST /api/auth/logout`
Clears session cookie.
- `200`: `{ "ok": true }`

---

## Vault Config & Tree

### `GET /api/config`
Reads `.obsidian/app.json` & `.obsidian/appearance.json` hints (read-only) plus server capabilities.
- `200`:
```json
{
  "vaultName": "vault",
  "vimMode": true,
  "showLineNumber": true,
  "alwaysUpdateLinks": true,
  "accentColor": "#de38ff",
  "theme": "light",
  "gitEnabled": true,
  "dailyNotes": [
    {
      "vault": "",
      "label": "vault",
      "enabled": true,
      "folder": "",
      "format": "YYYY-MM-DD",
      "template": "",
      "hasCustomConfig": false
    },
    {
      "vault": "Projects",
      "label": "Projects",
      "enabled": true,
      "folder": "Daily",
      "format": "YYYY/MM/YYYY-MM-DD-dddd",
      "template": "",
      "hasCustomConfig": true
    }
  ]
}
```

### `GET /api/tree`
Returns the directory tree of vault notes and viewable assets (excluding `.git`, `.obsidian`, `.trash`, `.DS_Store`, `node_modules`). Folders sorted first, then files case-insensitively.
- `200`:
```json
{
  "root": [
    {
      "name": "Projects",
      "path": "Projects",
      "type": "dir",
      "children": [
        { "name": "Architecture Design.md", "path": "Projects/Architecture Design.md", "type": "file", "ext": ".md", "size": 2607, "mtime": "2025-01-01T00:00:00Z" }
      ]
    }
  ],
  "noteCount": 127,
  "indexedAt": "2026-12-26T09:40:00Z"
}
```

---

## Notes & Folders

### `GET /api/note?path=<relpath>`
Reads a markdown note plus parsed metadata and backlinks.
- `200`:
```json
{
  "path": "README.md",
  "name": "README.md",
  "content": "# Overview\n...",
  "etag": "sha256-...",
  "mtime": "2026-12-26T09:40:00Z",
  "size": 520,
  "isExcalidraw": false,
  "frontmatter": {},
  "headings": [{ "level": 1, "text": "Overview", "line": 1 }],
  "links": [
    { "raw": "[[Why Plain Text]]", "target": "Why Plain Text", "resolvedPath": "Why Plain Text.md", "heading": "", "alias": "", "embed": false }
  ],
  "backlinks": [
    { "path": "Other.md", "name": "Other.md", "context": "See [[README]] for details", "line": 12 }
  ],
  "tags": ["obsidian", "notes/workflow"]
}
```
- `404`: note not found; `400`: invalid/disallowed path.

### `PUT /api/note?path=<relpath>`
Creates or updates a markdown note atomically (preserving CRLF if the existing file used CRLF).
- Request: `{ "content": "...", "etag"?: "sha256-...", "force"?: false }`
- `200` (updated) / `201` (created):
```json
{ "path": "README.md", "etag": "sha256-...", "mtime": "2026-12-26T09:41:00Z", "size": 540 }
```
- `409` (when `etag` mismatches current file and `force` is false):
```json
{ "error": "note modified externally", "code": "conflict", "currentEtag": "sha256-...", "currentMtime": "2026-12-26T09:40:30Z" }
```

### `POST /api/note/rename`
Renames or moves a note (or folder) within the vault. If `updateLinks` is omitted or `true`, updates `[[wikilinks]]` and `![[embeds]]` across vault markdown files referencing the moved note(s).
- Request: `{ "from": "Old.md", "to": "Folder/New.md", "updateLinks": true }`
- `200`: `{ "from": "Old.md", "to": "Folder/New.md", "updatedFiles": ["README.md"] }`

### `DELETE /api/note?path=<relpath>`
Moves the note or empty folder to `.trash/<timestamp>-<relpath>` inside the vault (preventing accidental data loss).
- `200`: `{ "deleted": "Old.md", "trashedTo": ".trash/20261226T094100Z/Old.md" }`

### `POST /api/folder`
Creates a folder (and parent folders).
- Request: `{ "path": "Projects/2026" }`
- `201`: `{ "path": "Projects/2026" }`

### `POST /api/daily-note`
Opens or creates today's daily note using the root vault or nested sub-vault's `.obsidian/daily-notes.json` (and optional `.obsidian/templates.json`). Existing notes are never overwritten.
- Request: `{ "vault"?: "Projects", "from"?: "Projects/Tickets/Foo.md", "date"?: "2026-12-30", "time"?: "09:15" }`
  - If `vault` is provided (including `""` for root), uses that vault/sub-vault; otherwise infers the deepest sub-vault ancestor from `from`.
- `200` (existing) / `201` (created): `{ "path": "Projects/Daily/2026/12/2026-12-30-Wednesday.md", "vault": "Projects", "created": true }`

---

## Assets (Images / Attachments)

### `GET /api/asset?path=<relpath>`
Serves non-markdown vault attachments (`.png`, `.jpg`, `.jpeg`, `.gif`, `.webp`, `.svg`, `.pdf`). SVG responses include `Content-Security-Policy: sandbox` to prevent script execution.

### `POST /api/asset?path=<relpath>`
Uploads raw binary body (max 15 MiB) for pasted images/attachments. Rejects dangerous paths and overwrites only if `?overwrite=1`.
- `201`: `{ "path": "attachments/paste-123.png", "size": 12345 }`

---

## Search, Quick Switcher, Tags & Resolution

### `GET /api/files?q=<query>`
Fast note list for Quick Switcher (`Cmd+K`) and `[[wikilink]]` autocomplete, ranked by filename/path/alias match.
- `200`:
```json
{
  "files": [
    { "path": "Why Plain Text.md", "name": "Why Plain Text.md", "basename": "Why Plain Text", "aliases": [], "mtime": "2025-01-01T00:00:00Z" }
  ]
}
```

### `GET /api/search?q=<query>&tag=<tag>&limit=<n>`
Full-text + filename + tag search across indexed markdown files (case-insensitive; supports multi-word AND queries and optional `tag` filter). Default `limit=50`.
- `200`:
```json
{
  "query": "obsidian",
  "results": [
    {
      "path": "README.md",
      "name": "README.md",
      "score": 100,
      "matches": [{ "line": 2, "text": "Why use Obsidian and Git?", "start": 8, "end": 16 }]
    }
  ]
}
```

### `GET /api/tags`
Lists all tags across the vault sorted by descending count.
- `200`: `{ "tags": [{ "tag": "work", "count": 5 }] }`

### `GET /api/resolve?target=<target>&from=<currentNotePath>`
Resolves an Obsidian wikilink/embed target (`Why Plain Text`, `Projects/Architecture Design`, `image.png`) using Obsidian shortest-path + relative resolution rules.
- `200`: `{ "found": true, "path": "Why Plain Text.md", "candidates": ["Why Plain Text.md"] }`

---

## Git Sync

### `GET /api/git/status`
- `200`:
```json
{
  "enabled": true,
  "branch": "master",
  "ahead": 0,
  "behind": 0,
  "changed": 2,
  "dirty": true,
  "files": ["M README.md", "?? New Note.md"],
  "lastCommit": "2026-12-20T12:00:00Z vault backup"
}
```

### `POST /api/git/pull`
Runs `git pull --rebase --autostash` in the vault and refreshes the in-memory index.
- `200`: `{ "ok": true, "output": "..." }`

### `POST /api/git/sync`
Stages changes (respecting `.gitignore`), commits if dirty (default message `"offsidian: web edit"`), pulls `--rebase`, and pushes to remote. Serialized with a server-side mutex.
- Request: `{ "message"?: "edit notes" }`
- `200`: `{ "ok": true, "committed": true, "pushed": true, "output": "..." }`
