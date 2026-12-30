# Obsidian Vault & Markdown Compatibility Specification (`offsidian`)

## 1. Standardization Status

There is **no official, formally published RFC, BNF grammar, or wire protocol** from Obsidian (Dynalist Inc.) for Obsidian vaults or Markdown. Obsidian's desktop/mobile parser and link resolver are proprietary.

In practice, ecosystem interoperability rests on:
1. **CommonMark 0.31** + **GitHub Flavored Markdown (GFM)** (tables, strikethrough, task lists, autolinks).
2. **Obsidian Flavored Markdown (OFM)** — Obsidian's documented syntax extensions at `help.obsidian.md` (YAML properties, `[[wikilinks]]`, `![[embeds]]`, `#tags`, `> [!callout]`, `==highlights==`, `%%comments%%`, `^block-id`, LaTeX `$...$`/`$$...$$`) plus de facto community parser specs (e.g., Quartz's OFM transformer, `remark-obsidian`).
3. **Filesystem & `.obsidian/` conventions** — plain UTF-8 `.md` files in a standard directory tree with optional JSON config hints under `.obsidian/`.

This document formalizes the exact subset and edge-case rules `offsidian` implements so any note created or edited in `offsidian` stays 100% lossless in Obsidian desktop/mobile and Git.

---

## 2. Empirical Baseline: `~/vault` Audit

Read-only inventory of the reference vault (a Git-backed Obsidian vault, branch `master`, reference vault snapshot) grounding every rule below:

| Dimension | Measured in `~/vault` | Spec / Implementation Implication |
| :--- | :--- | :--- |
| **Files** | 261 `.md` files (177 in `Projects/`, 53 root, 15 `Work/`, 10 `Interview Prep/`, 5 `Excalidraw/`, 1 `blogs/`), 3 `.png`, `.gitignore`, 2 `.DS_Store` | Recursive tree indexing; ignore `.DS_Store`; support deep nesting (`Projects/Daily/YYYY/MM/...`). |
| **Empty & Line Endings** | 115 CRLF (`\r\n`), 102 LF (`\n`), 13 single-line (no newline), **31 empty (0 bytes)**, 0 mixed, 0 BOM | Handle 0-byte notes without error; preserve CRLF on `PUT /api/note` to prevent noisy Git diffs. |
| **`.obsidian/` Directories** | **3 directories:** root `.obsidian/`, `Projects/.obsidian/`, `Work/.obsidian/` | Exclude `.obsidian` at **any depth** from tree/index and forbid API writes into any `.obsidian/`. Read UI hints from root `.obsidian/` only. |
| **Root `.obsidian` Settings** | `app.json`: `alwaysUpdateLinks: true`, `vimMode: true`, `showLineNumber: true`. `appearance.json`: `theme: "moonstone"` (light), `accentColor: "#de38ff"`, `interfaceFontFamily: "Source Code Pro"`, `enabledCssSnippets: ["checkboxes"]`. `hotkeys.json`: `Mod+Shift+B` toggles left sidebar. | Expose hints via `GET /api/config`; apply `checkboxes.css` preference (**no strikethrough** on checked `[x]` items). |
| **Frontmatter** | 15 notes with valid YAML frontmatter: 13 with `excalidraw-plugin: parsed` + inline flow array `tags: [excalidraw]`, and 2 Kanban notes (`Projects/Tickets/Board.md`, `Projects/Kanban.md`) with `kanban-plugin: board` | YAML parser MUST support inline flow sequences (`tags: [a, b]`) as well as block lists (`- a`). |
| **Excalidraw** | **14 drawings:** 13 matching `*.excalidraw.md` (including `Projects/Excalidraw/flow-architecture.excalidraw.md`, which starts with a historical `<<<<<<< HEAD` Git merge-conflict marker before its frontmatter) **plus** `Projects/Excalidraw/System Diagram.md` (no `.excalidraw.md` suffix, identified by `excalidraw-plugin: parsed` frontmatter) + 1 exported PNG (`Drawing 2024-07-29 19.04.43.excalidraw.png`) | Detect Excalidraw via filename suffix `*.excalidraw.md` **OR** frontmatter key `excalidraw-plugin` (both are required). Guard from accidental raw editing. |
| **Wikilinks `[[...]]`** | 71 total: 10 exact vault-root, 39 shortest-path, 1 sub-vault-relative (`Projects/Tickets/API Integration.md` -> `[[Docs/Feature Flags\|Feature Flags]]` targeting `Projects/Docs/Feature Flags.md`), 21 unresolved (planned/stub notes); 1 alias, 0 headings, 0 block refs | Implement shortest-path + ancestor/sub-vault fallback resolution; style unresolved links distinctly and allow click-to-create. |
| **Embeds `![[...]]`** | 8 total: 2 `.png` with spaces (`![[Screenshot 2025-02-18 at 6.53.55 PM.png]]`), 6 `.excalidraw` targets omitting `.md`, some with width (`\|500`, `\|1000`) or whitespace-padded alignment (`\| center`, ` \| center`) | Trim whitespace around `\|`; resolve `*.excalidraw` -> `*.excalidraw.md` (or companion `.excalidraw.png`); URL-encode asset paths. |
| **Tags & Callouts** | 0 inline `#tags` (13 frontmatter `excalidraw` tags; `#1` in `Checklist.md` is numeric, NOT a tag); 0 `> [!callout]` blocks currently (plain `> Note:` / `> Warning:` blockquotes exist) | Support full OFM `#tags` & `> [!callout]` spec for new notes; reject all-numeric `#1` as a tag. |
| **Tasks / Tables / Code** | 26 files with checkboxes (40 `[x]`, 37 `[ ]`), including **ordered-list tasks** (`1. [x] ...` in `Checklist.md`); 5 files with GFM tables; 260+ fenced code blocks (`java`, `typescript`, `go`, `dart`, `cpp`, `python`, `kotlin`, `json`, `yaml`, `bash`, `sql`, `tsx`) | Support interactive checkbox toggling on both `- [ ]` and `1. [ ]`; disable strikethrough on `[x]`; load common code languages in CodeMirror 6. |
| **Highlights / Comments / Block IDs** | 1 highlight & 29 block IDs (in Excalidraw), 2 `%%...%%` comments (Excalidraw + Kanban `%% kanban:settings %%`); 0 math / Mermaid / footnotes / strikethrough currently | Render `==...==` as `<mark>`, strip `%%...%%` in preview while preserving intact in source (critical for Kanban & Excalidraw). |
| **Special Paths & HTML/URIs** | Double-dot filename: `Interview Prep/System Design/1..md`; apostrophes (`Notes on 'Plain Text'.md`, `Alert config 'SyncHook'.md`); duplicate basenames (`Untitled.md`, `Untitled 1..3.md` across root/`Projects`/`Work`); raw `<iframe>` in `Embeds.md`; `vscode-file://` links in 2 daily notes | Validate path traversal **per segment** (`seg == ".."`), never `strings.Contains(p, "..")`; sanitize HTML & URI schemes with DOMPurify. |
| **Git & `.gitignore`** | `obsidian-git` (root `basePath: ""`, `Projects/` `basePath: "../"`), `commitMessage: "vault backup: {{date}}"`, `syncMethod: "merge"`, `pullBeforePush: true`. `.gitignore` ONLY ignores `**/workspace.json` (`.trash/` and `workspace-mobile.json` are NOT ignored!) | `POST /api/git/sync` MUST explicitly exclude `.trash/` and `**/workspace*.json` when staging. |

---

## 3. Vault Filesystem & Ignore Conventions

### 3.1 Canonical Path Rules
- All API paths are **relative POSIX paths** separated by `/` with no leading or trailing slash (e.g., `Projects/Tickets/API Integration.md`).
- Path validation MUST reject:
  - Empty paths (except root where applicable), absolute paths (leading `/` or Windows drive prefix), backslashes (`\`), and NUL bytes (`\x00`).
  - Any path segment equal to `.` or `..` (split on `/` and compare exact segments — **do not** reject `1..md` or `foo..bar.md`).
  - Any symlink whose `filepath.EvalSymlinks` resolved destination escapes the canonical vault root.
- Duplicate basenames across folders (e.g., `Untitled.md`, `Projects/Untitled.md`, `Work/Untitled.md`) are valid; full vault-relative path is always the primary identifier.

### 3.2 Ignored & Protected Directories
| Pattern (at ANY depth) | Visible in `/api/tree` & Index? | API Read Allowed? | API Write / Delete Allowed? |
| :--- | :--- | :--- | :--- |
| `.git` | No | **No** (400/403) | **No** (400/403) |
| `.obsidian` (root, `Projects/.obsidian`, `Work/.obsidian`, etc.) | No | Only via `GET /api/config` (root only, parsed read-only) | **No** (400/403) |
| `.trash` | No | **No** (400/403) | Server-internal soft-delete target only |
| `.DS_Store`, `Thumbs.db`, `node_modules` | No | No | No |

### 3.3 `.obsidian/` Configuration Hints (Read-Only)
`offsidian` never writes to `.obsidian/`. On startup / `GET /api/config`, it reads optional hints from root `.obsidian/` with safe defaults if missing or malformed:
- `.obsidian/app.json`: `alwaysUpdateLinks` (default `true`), `vimMode` (default `false`), `showLineNumber` (default `false`), `newLinkFormat` (`"shortest"` default, `"relative"`, `"absolute"`).
- `.obsidian/appearance.json`: `theme` (`"moonstone"` -> `"light"`, `"obsidian"` -> `"dark"`), `accentColor` (hex string), `interfaceFontFamily`, `enabledCssSnippets` (presence of `"checkboxes"` confirms no-strikethrough task styling).
- `.obsidian/hotkeys.json`: documented reference (`Mod+Shift+B` for sidebar toggle).

Nested `.obsidian/` directories (`Projects/.obsidian`, `Work/.obsidian`) are treated as **sub-vault markers** only: they are hidden from the tree/index, protected from writes, and may inform ancestor-relative wikilink resolution (§5.1).

---

## 4. Obsidian Flavored Markdown (OFM) Grammar & Rendering Rules

Parsers and link/tag indexers MUST skip **fenced code blocks** (`` ``` `` or `~~~`, 3+ chars) and **inline code spans** (`` `...` ``) when extracting wikilinks, embeds, tags, highlights, comments, headings, and callouts.

### 4.1 YAML Frontmatter (Properties)
- Valid ONLY when starting at byte 0 (after optional UTF-8 BOM) with `---` followed by `\n` (or `\r\n`) and closed by a line containing `---` or `...`.
- Parsed as a YAML mapping (`map[string]any`). Must support:
  - Block sequences (`tags:\n  - a`) and **inline flow sequences** (`tags: [excalidraw]`, `aliases: [Foo, Bar]`).
  - Scalar strings/booleans/numbers (e.g., `excalidraw-plugin: parsed`, `kanban-plugin: board`).
  - Single-string fallback for `tags`/`tag` and `aliases`/`alias` (Obsidian accepts both `tags: work` and `tags: [work]`).
- Rendered in the right-hand Info/Properties panel (not as raw YAML prose in preview), while remaining directly editable at the top of the CodeMirror editor.

### 4.2 Internal Wikilinks `[[...]]`
Syntax: `[[target]]`, `[[target|alias]]`, `[[target#heading]]`, `[[target#heading|alias]]`, `[[target#^block-id]]`, `[[target#^block-id|alias]]`, `[[#heading]]` (same-note anchor).
- Inside GFM table cells, Obsidian escapes the alias separator as `\|` (`[[Note\|Alias]]`); unescape `\|` -> `|` inside tables.
- Trim leading/trailing ASCII whitespace around `|` (both `target` and `alias`).
- Display label precedence: explicit `alias` -> `target` (preserving heading suffix `target > heading` if no alias, or clean `target` basename).
- Unresolved links render with a distinct muted/dashed style (`data-unresolved="true"`) and offer click-to-create.

### 4.3 Embeds `![[...]]`
Syntax: `![[target]]`, `![[target|width]]`, `![[target|widthxheight]]`, `![[target|alias/align]]`, `![[target#heading]]`, `![[target#^block-id]]`.
- Trim whitespace around `|` (e.g., `![[Drawing 2024-06-25 16.18.01.excalidraw | center]]` -> target `Drawing 2024-06-25 16.18.01.excalidraw`, param `center`).
- Resolution by target type:
  - **Image assets** (`.png`, `.jpg`, `.jpeg`, `.gif`, `.webp`, `.svg`): render `<img src="/api/asset?path=<urlEncoded>" ... />`. If `param` matches `^\d+$`, set `width` px; if `^\d+x\d+$`, set `width` & `height`. If `param` is `center`/`left`/`right`, apply alignment class.
  - **PDF** (`.pdf`): render clickable download/open card pointing to `/api/asset?path=<urlEncoded>`.
  - **Excalidraw** (`.excalidraw` / `.excalidraw.md`): if a sibling exported image (`<stem>.excalidraw.png` or `.svg`, such as `Projects/Excalidraw/Drawing 2024-07-29 19.04.43.excalidraw.png`) exists, render it as an image with a link to open the drawing note; otherwise render a clean Excalidraw embed card linking to the `.excalidraw.md` note.
  - **Markdown note** (`![[Note]]` or `![[Note#Heading]]`): render as a styled inline embed card (fetching preview or showing clickable transclusion card; enforce max embed depth = 2 to prevent `A -> B -> A` infinite recursion).

### 4.4 Tags
- Sources: inline `#tag` tokens in body + `tags` / `tag` YAML frontmatter entries (strip optional leading `#` in frontmatter).
- Inline grammar: preceded by start-of-line or whitespace; `#` followed by characters from `[A-Za-z0-9_\-/]` (plus Unicode letters); **MUST contain at least one non-digit character** (rejects `#1`, `#2025`, CSS hex colors like `#de38ff` when inside code/inline style, and URL fragments `https://example.com#section`).
- Nested tags (`#work/google/x`) are preserved verbatim; clicking a tag searches for exact tag or prefix (`tag` or `tag/*`).
- Case-insensitive deduplication for aggregation (preserve canonical lowercase or first-seen casing).

### 4.5 Callouts
Syntax:
```markdown
> [!type] Optional Title
> Body line 1
> Body line 2
```
- Optional fold marker immediately after `]`: `+` (expanded by default) or `-` (collapsed by default via `<details>`/`<summary>`).
- Type matching is case-insensitive. Canonical types & Obsidian aliases:
  - `note`
  - `abstract` (`summary`, `tldr`)
  - `info`
  - `todo`
  - `tip` (`hint`, `important`)
  - `success` (`check`, `done`)
  - `question` (`help`, `faq`)
  - `warning` (`caution`, `attention`)
  - `failure` (`fail`, `missing`)
  - `danger` (`error`)
  - `bug`
  - `example`
  - `quote` (`cite`)
- Unknown `[!custom]` types fall back to `note` styling with title `"Custom"`.

### 4.6 Tasks / Checkboxes
- Unordered (`- [ ]`, `* [x]`, `+ [X]`) AND ordered (`1. [ ]`, `2. [x]`) list items with a single character inside `[...]`.
- Interactive click in preview toggles `[ ]` <-> `[x]` on the exact source line and triggers `PUT /api/note`.
- Checked items (`[x]` / `[X]`) render **without** line-through text decoration by default when `checkboxes` CSS snippet is active (matching `.obsidian/snippets/checkboxes.css`).

### 4.7 Highlights, Comments, Math, Block IDs & Mermaid
- **Highlights:** `==text==` -> `<mark>text</mark>` (single-line, non-empty, not inside code).
- **Comments:** `%%...%%` (inline or multi-line) stripped from rendered HTML preview; **never stripped from source Markdown** on save (preserves `%% kanban:settings %%` and Excalidraw `%% # Drawing %%`).
- **Block IDs:** Trailing ` ^block-id` (`[A-Za-z0-9-]+`) at end of a paragraph/list item. Hidden or rendered subtly in preview; used as target anchors for `[[Note#^block-id]]`.
- **Math:** Block `$$...$$` and inline `$...$` (no space immediately after opening `$` or before closing `$`, and do not match currency pairs like `$10` ... `$20`). Rendered cleanly (KaTeX if bundled, or preserved verbatim in styled math span).
- **Mermaid:** ```` ```mermaid ```` fences rendered cleanly as code blocks (or diagram when mermaid renderer is enabled) without breaking editor round-trips.

### 4.8 Plugin-Owned Files (Safe Handling)
- **Excalidraw (`isExcalidraw: true`):** Detected when path ends in `.excalidraw.md` (case-insensitive) **OR** YAML frontmatter contains key `excalidraw-plugin`.
  - Default UI state: non-destructive read-only info card (showing note title, extracted `## Text Elements` summary if present, companion `.excalidraw.png` preview if present, and an explicit **"Edit Raw Markdown"** opt-in button). Prevents accidentally corrupting ` ```compressed-json ` blocks or `^blockId` anchors.
- **Kanban (`kanban-plugin: board`):** Editable as standard Markdown lists/tasks; `%% kanban:settings ... %%` footer comment is stripped only in preview and preserved untouched on save.

### 4.9 HTML & URI Sanitization
- All rendered preview HTML MUST pass through `DOMPurify` with strict defaults:
  - Disallow `<script>`, `<iframe>` (strips raw Google Sheets `<iframe>` in `Embeds.md`), `<object>`, `<embed>`, and inline event handlers (`on*`).
  - Allow only safe URL protocols (`http:`, `https:`, `mailto:`, and relative `/api/asset?...`); neutralize `javascript:`, `data:`, and `vscode-file://` (found in `Projects/Daily/2024/11/2024-11-19-Tuesday.md` and `2024-11-21-Thursday.md`).
- `GET /api/asset` serves allowlisted media/PDF types only, sets `X-Content-Type-Options: nosniff`, and adds `Content-Security-Policy: sandbox` on `.svg`.

---

## 5. Link Resolution & `alwaysUpdateLinks` Rename Semantics

### 5.1 Resolution Precedence (`GET /api/resolve?target=<T>&from=<F>`)
Given raw target `T` and optional source note path `F`:
1. **Normalize `T`:** Strip `#heading` / `#^block`, trim whitespace, trim leading `/`. Build candidate filenames:
   - Exact `T` (for attachments like `Screenshot 2025-02-18 at 6.53.55 PM.png`).
   - If `T` has no `.md` suffix, also consider `T + ".md"` (this covers both standard notes `Why Plain Text` -> `Why Plain Text.md` and Excalidraw embeds `Drawing 2025-05-25.excalidraw` -> `Drawing 2025-05-25.excalidraw.md`).
   - For `.excalidraw` embeds, if a companion `T + ".png"` exists, expose it or resolve alongside `.excalidraw.md`.
2. **Explicit Relative Path (`./` or `../`):** If `T` starts with `./` or `../`, resolve relative to `dirname(F)` inside vault bounds (exact case, then case-insensitive).
3. **Vault-Root Exact Path:** Check if normalized `T` (or `T.md`) matches a vault path from root (exact case first, then case-insensitive).
4. **Ancestor / Sub-Vault Relative Path:** Walk ancestor directories of `F` from `dirname(F)` up toward vault root (e.g., for `F = "Projects/Tickets/API Integration.md"`, check `Projects/Tickets/<T>`, then `Projects/<T>`). This cleanly resolves sub-vault links like `[[Docs/Feature Flags]]` -> `Projects/Docs/Feature Flags.md`.
5. **Shortest-Path Global Lookup:** Match against all indexed files by basename (with or without `.md`, case-insensitive).
   - If 1 match -> return it (`found: true`).
   - If multiple matches (e.g., `Untitled.md` in root, `Projects/`, `Work/`): rank by (a) exact case match, (b) same directory / deepest shared ancestor with `F`, (c) shallowest vault depth, (d) lexicographical path order. Return best match as `path` and all matches in `candidates`.
   - If 0 matches -> `{ "found": false, "path": "", "candidates": [] }`.

### 5.2 `alwaysUpdateLinks` Rename / Move Semantics (`POST /api/note/rename`)
Honoring `.obsidian/app.json` (`"alwaysUpdateLinks": true`), when `updateLinks` is `true` (default):
1. Move the target note (or directory recursively, generating a map of `oldPath -> newPath` for every moved file).
2. Scan all vault `.md` files (skipping fenced code blocks & inline code spans) for `[[...]]` and `![[...]]` links whose resolved target equals any `oldPath`.
3. Compute the replacement link target using Obsidian's **shortest-path** rule:
   - If the new basename (without `.md` for notes; with extension for assets) is **unique** across the vault, emit the bare basename (`[[New Name]]`).
   - If another file shares the same basename (case-insensitive), emit the vault-relative path without `.md` (`[[Folder/New Name]]`).
   - If a link previously pointed to an `.excalidraw.md` via `.excalidraw`, preserve the `.excalidraw` stem if still valid.
4. **Preserve** any `!` embed prefix, `#heading` / `#^block-id` fragment, and `|alias` / `|width` suffix verbatim.
5. Write modified files atomically (preserving each file's CRLF/LF line endings) and return `updatedFiles`.

---

## 6. Persistence, Concurrency & Git Sync Contract

### 6.1 Line Endings & Atomic Writes
- **Read:** `GET /api/note` normalizes `content` to LF (`\n`) for CodeMirror/JSON ergonomics, OR serves UTF-8 consistently while recording the file's original line-ending style on disk.
- **Write (`PUT /api/note`):** If the target file already exists and contains `\r\n` (CRLF), convert `\n` -> `\r\n` before writing so CRLF files (115 in the reference vault) do not produce whole-file Git diffs. Newly created files default to LF (`\n`).
- **Atomicity:** Write full bytes to a temporary file in the **same directory** (`.offsidian-tmp-*`), `fsync` the file descriptor, close it, and atomically `os.Rename` over the destination (preserving original file mode if updating). Clean up temp file on any error.

### 6.2 Optimistic Concurrency (`ETag`)
- `etag = "sha256-" + hex(sha256(exact_on_disk_bytes))` computed on read and returned on write.
- On `PUT /api/note`, if `etag` is supplied and differs from the current on-disk SHA-256 (and `force` is not `true`), reject with **`409 Conflict`** including `currentEtag` and `currentMtime` without modifying the file. Never silently clobber edits made concurrently in desktop Obsidian or pulled by `obsidian-git`.

### 6.3 Soft Delete (`.trash/`)
- `DELETE /api/note` moves the note (or empty folder) to `.trash/<YYYYMMDDTHHMMSSZ>/<relpath>` inside the vault, creating parent directories as needed. Never runs `rm -rf` on user notes.

### 6.4 Git Sync Contract (`obsidian-git` Compatible)
Matching `.obsidian/plugins/obsidian-git/data.json` (`syncMethod: "merge"`, `pullBeforePush: true`, branch `master`):
- All Git operations (`status`, `pull`, `sync`) run under a single server-side mutex so concurrent web saves or button clicks never corrupt `.git/index.lock`.
- `POST /api/git/pull` executes `git pull --rebase --autostash` and re-indexes the vault on completion.
- `POST /api/git/sync` stages working-tree changes while **explicitly excluding** `.trash/` and `**/workspace*.json` (since `your Obsidian vault/.gitignore` currently only lists `**/workspace.json`):
  ```bash
  git add -- . ':!.trash' ':!.trash/**' ':!**/workspace.json' ':!**/workspace-mobile.json'
  ```
  Commits if staged diff is non-empty (default message `"offsidian: web edit"`), pulls `--rebase`, and pushes to upstream. If rebase encounters a conflict, aborts cleanly or surfaces the exact Git error without losing user data.

---

## 7. Mapping to `docs/API_CONTRACT.md`

| Spec Section | `offsidian` Endpoint(s) | Key Fields / Behavior |
| :--- | :--- | :--- |
| §3.3 `.obsidian/` Hints | `GET /api/config` | `vaultName`, `vimMode`, `showLineNumber`, `alwaysUpdateLinks`, `accentColor`, `theme`, `gitEnabled` |
| §3.1–3.2 Tree & Ignores | `GET /api/tree`, `POST /api/folder` | Excludes `.git`, any `.obsidian`, `.trash`, `.DS_Store`, `node_modules`; per-segment `..` validation (`1..md` allowed) |
| §4.1–4.8 Note Metadata & Excalidraw | `GET /api/note?path=...` | Returns `content`, `etag`, `isExcalidraw` (suffix OR `excalidraw-plugin` FM), `frontmatter`, `headings`, `links`, `backlinks`, `tags` |
| §6.1–6.2 Atomic Save, CRLF, ETag | `PUT /api/note?path=...` | Preserves CRLF; atomic rename; `409 Conflict` (`code: "conflict"`, `currentEtag`, `currentMtime`) unless `force: true` |
| §5.2 `alwaysUpdateLinks` Rename | `POST /api/note/rename` | Moves file/folder; rewrites `[[wikilinks]]` & `![[embeds]]` skipping code; returns `updatedFiles` |
| §6.3 Soft Delete | `DELETE /api/note?path=...` | Moves to `.trash/<timestamp>/<relpath>` |
| §4.3, §4.9 Assets & Security | `GET /api/asset`, `POST /api/asset` | Allowlisted MIME types, `nosniff`, `CSP: sandbox` on SVG, 15 MiB upload cap |
| §4.4, §5.1 Quick Switcher, Search, Tags, Resolve | `GET /api/files`, `GET /api/search`, `GET /api/tags`, `GET /api/resolve` | Fuzzy basename/alias ranking; full-text + tag filtering; shortest-path + ancestor-relative resolution with `candidates` |
| §6.4 Git Sync | `GET /api/git/status`, `POST /api/git/pull`, `POST /api/git/sync` | Mutex-serialized; excludes `.trash/` & `workspace*.json`; re-indexes after pull |
