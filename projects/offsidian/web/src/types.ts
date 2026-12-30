export interface AuthUser {
  email: string;
  method: "google" | "cloudflare" | "pin" | "none";
}

export interface AuthStatus {
  authenticated: boolean;
  authRequired: boolean;
  user: AuthUser | null;
  methods: {
    google: boolean;
    cloudflare: boolean;
    pin: boolean;
  };
}

export interface DailyNoteConfig {
  vault: string;
  label: string;
  enabled: boolean;
  folder: string;
  format: string;
  template: string;
  hasCustomConfig: boolean;
}

export interface DailyNoteResponse {
  path: string;
  vault: string;
  created: boolean;
}

export interface SaveDailyNoteConfigResponse {
  config: DailyNoteConfig;
  dailyNotes: DailyNoteConfig[];
}

export interface VaultConfig {
  vaultName: string;
  vimMode: boolean;
  showLineNumber: boolean;
  alwaysUpdateLinks: boolean;
  accentColor: string;
  theme: "light" | "dark";
  gitEnabled: boolean;
  dailyNotes?: DailyNoteConfig[];
}

export interface TreeNode {
  name: string;
  path: string;
  type: "dir" | "file";
  ext?: string;
  size?: number;
  mtime?: string;
  children?: TreeNode[];
}

export interface TreeResponse {
  root: TreeNode[];
  noteCount: number;
  indexedAt: string;
}

export interface Heading {
  level: number;
  text: string;
  line: number;
}

export interface NoteLink {
  raw: string;
  target: string;
  resolvedPath: string;
  heading: string;
  alias: string;
  embed: boolean;
}

export interface Backlink {
  path: string;
  name: string;
  context: string;
  line: number;
}

export interface NoteResponse {
  path: string;
  name: string;
  content: string;
  etag: string;
  mtime: string;
  size: number;
  isExcalidraw: boolean;
  frontmatter: Record<string, unknown>;
  headings: Heading[];
  links: NoteLink[];
  backlinks: Backlink[];
  tags: string[];
}

export interface SaveNoteResponse {
  path: string;
  etag: string;
  mtime: string;
  size: number;
}

export interface RenameResponse {
  from: string;
  to: string;
  updatedFiles: string[];
}

export interface DeleteResponse {
  deleted: string;
  trashedTo: string;
}

export interface FolderResponse {
  path: string;
}

export interface AssetUploadResponse {
  path: string;
  size: number;
}

export interface FileEntry {
  path: string;
  name: string;
  basename: string;
  aliases: string[];
  mtime: string;
}

export interface FilesResponse {
  files: FileEntry[];
}

export interface SearchMatch {
  line: number;
  text: string;
  start: number;
  end: number;
}

export interface SearchResult {
  path: string;
  name: string;
  score: number;
  matches: SearchMatch[];
}

export interface SearchResponse {
  query: string;
  results: SearchResult[];
}

export interface TagCount {
  tag: string;
  count: number;
}

export interface TagsResponse {
  tags: TagCount[];
}

export interface ResolveResponse {
  found: boolean;
  path: string;
  candidates: string[];
}

export interface GitStatusResponse {
  enabled: boolean;
  branch: string;
  ahead: number;
  behind: number;
  changed: number;
  dirty: boolean;
  files: string[];
  lastCommit: string;
}

export interface GitPullResponse {
  ok: boolean;
  output: string;
}

export interface GitSyncResponse {
  ok: boolean;
  committed: boolean;
  pushed: boolean;
  output: string;
}

export interface ApiErrorBody {
  error: string;
  code?: string;
  retryAfterSec?: number;
  currentEtag?: string;
  currentMtime?: string;
}

export type ViewMode = "edit" | "split" | "preview";
export type SaveState = "saved" | "unsaved" | "saving" | "conflict" | "error";
export type SidebarTab = "files" | "search" | "tags";
