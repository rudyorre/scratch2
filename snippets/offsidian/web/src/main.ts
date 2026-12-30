import "./styles.css";
import { ApiError, api, assetUrl, noteQueryUrl, setUnauthorizedHandler } from "./api";
import {
  formatLocalDate,
  formatLocalTime,
  previewDailyNotePath,
  resolveActiveVault,
  scopeFilesToVault,
  scopeTreeToVault,
} from "./daily";
import { NoteEditor, resolveInitialVimMode } from "./editor";
import { brandLogoSvg, icons } from "./icons";
import { SaveStatusController, type SaveStatusView } from "./saveStatus";
import {
  escapeHtml,
  extractExcalidrawTextPreview,
  isImagePath,
  isPdfPath,
  toggleTaskCheckbox,
  type ParsedWikilink,
} from "./markdown";
import type {
  AuthStatus,
  DailyNoteConfig,
  FileEntry,
  NoteResponse,
  SaveState,
  TreeNode,
  VaultConfig,
  ViewMode,
} from "./types";
import { renderAuthView } from "./ui/auth";
import { InfoDrawer } from "./ui/info";
import {
  openConfirmDialog,
  openPromptDialog,
  openQuickSwitcher,
  openSettingsDialog,
  type QuickSwitcherAction,
} from "./ui/modal";
import { PreviewPane } from "./ui/preview";
import { Sidebar } from "./ui/sidebar";
import { showToast } from "./ui/toast";

const STORAGE_THEME = "offsidian.theme";
const STORAGE_VIM = "offsidian.vimMode";
const STORAGE_LINENUM = "offsidian.showLineNumber";
const STORAGE_VIEW = "offsidian.viewMode";
const STORAGE_LAST_NOTE = "offsidian.lastNote";
const STORAGE_ACTIVE_VAULT = "offsidian.activeVault";
const AUTOSAVE_DEBOUNCE_MS = 800;
const PREVIEW_DEBOUNCE_MS = 120;

const DEFAULT_CONFIG: VaultConfig = {
  vaultName: "vault",
  vimMode: true,
  showLineNumber: true,
  alwaysUpdateLinks: true,
  accentColor: "#de38ff",
  theme: "light",
  gitEnabled: false,
};

function isMobileViewport(): boolean {
  return window.matchMedia("(max-width: 900px)").matches;
}

function isMobileDevice(): boolean {
  return (
    isMobileViewport() ||
    (typeof window.matchMedia === "function" && window.matchMedia("(pointer: coarse)").matches)
  );
}

function safeCssColor(color: string | undefined): string {
  if (!color) return "#de38ff";
  const trimmed = color.trim();
  if (/^#[0-9a-fA-F]{3,8}$/.test(trimmed)) return trimmed;
  if (/^(?:rgb|hsl)a?\([0-9.,%\s]+\)$/.test(trimmed)) return trimmed;
  return "#de38ff";
}

function hexToRgba(hex: string, alpha: number): string {
  const clean = hex.replace("#", "");
  if (clean.length === 3) {
    const r = parseInt(clean[0] + clean[0], 16);
    const g = parseInt(clean[1] + clean[1], 16);
    const b = parseInt(clean[2] + clean[2], 16);
    return `rgba(${r}, ${g}, ${b}, ${alpha})`;
  }
  if (clean.length === 6) {
    const r = parseInt(clean.slice(0, 2), 16);
    const g = parseInt(clean.slice(2, 4), 16);
    const b = parseInt(clean.slice(4, 6), 16);
    return `rgba(${r}, ${g}, ${b}, ${alpha})`;
  }
  return `rgba(222, 56, 255, ${alpha})`;
}

function isExcalidrawNote(note: NoteResponse): boolean {
  return (
    note.isExcalidraw ||
    note.path.toLowerCase().endsWith(".excalidraw.md") ||
    Boolean(note.frontmatter && "excalidraw-plugin" in note.frontmatter)
  );
}

function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

function formatRelativeTime(iso: string): string {
  if (!iso) return "";
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return iso;
  return d.toLocaleString(undefined, {
    year: "numeric",
    month: "short",
    day: "numeric",
    hour: "2-digit",
    minute: "2-digit",
  });
}

function firstMarkdownPath(nodes: TreeNode[]): string | null {
  for (const node of nodes) {
    if (node.type === "file" && node.name.toLowerCase().endsWith(".md")) {
      return node.path;
    }
  }
  for (const node of nodes) {
    if (node.type === "dir" && node.children) {
      const found = firstMarkdownPath(node.children);
      if (found) return found;
    }
  }
  return null;
}

function hasPathInTree(nodes: TreeNode[], target: string): boolean {
  for (const node of nodes) {
    if (node.path === target) return true;
    if (node.children && hasPathInTree(node.children, target)) return true;
  }
  return false;
}

export class VaultApp {
  private config: VaultConfig = { ...DEFAULT_CONFIG };
  private authStatus: AuthStatus | null = null;
  private files: FileEntry[] = [];
  private tree: TreeNode[] = [];
  private noteCount = 0;

  private currentNote: NoteResponse | null = null;
  private currentAssetPath: string | null = null;
  private currentContent = "";
  private savedContent = "";
  private currentEtag = "";
  private saveState: SaveState = "saved";
  private excalidrawRawMode = false;

  private theme: "light" | "dark" = "light";
  private vimMode = true;
  private showLineNumber = true;
  private viewMode: ViewMode = "split";
  private activeVault = "";
  private sidebarOpen = !isMobileViewport();
  private infoOpen = false;

  private autosaveTimer: number | null = null;
  private previewTimer: number | null = null;
  private saveInFlight: Promise<boolean> | null = null;
  private closeQuickSwitcher: (() => void) | null = null;
  private settingsOpen = false;

  // DOM & Components
  private appEl!: HTMLElement;
  private sidebarEl!: HTMLElement;
  private infoEl!: HTMLElement;
  private scrimEl!: HTMLElement;
  private titleEl!: HTMLButtonElement;
  private statusPillEl!: HTMLButtonElement;
  private conflictBannerEl!: HTMLElement;
  private excalidrawBannerEl!: HTMLElement;
  private workspaceEl!: HTMLElement;
  private editorHostEl!: HTMLElement;
  private previewHostEl!: HTMLElement;
  private excalidrawCardEl!: HTMLElement;
  private assetViewEl!: HTMLElement;
  private welcomeViewEl!: HTMLElement;
  private dailyBtn!: HTMLButtonElement;
  private themeBtn!: HTMLButtonElement;
  private settingsBtn!: HTMLButtonElement;
  private infoBtn!: HTMLButtonElement;
  private viewModeBtns = new Map<ViewMode, HTMLButtonElement>();
  private mobileMediaQuery: MediaQueryList | null = null;
  private mobileMediaBound = (e: MediaQueryListEvent) => this.handleViewportChange(e.matches);

  private sidebar!: Sidebar;
  private infoDrawer!: InfoDrawer;
  private editor!: NoteEditor;
  private preview!: PreviewPane;
  private saveStatus = new SaveStatusController((view) => this.renderSaveStatus(view));
  private keydownBound = (e: KeyboardEvent) => this.handleGlobalKeydown(e);
  private popstateBound = () => void this.handlePopState();
  private beforeUnloadBound = (e: BeforeUnloadEvent) => {
    if (this.saveState === "unsaved" || this.saveState === "conflict") {
      e.preventDefault();
    }
  };

  constructor(private root: HTMLElement) {
    setUnauthorizedHandler(() => {
      this.teardown();
      void this.start("Session expired. Please sign in again.");
    });
  }

  async start(authNotice?: string): Promise<void> {
    // Apply saved theme immediately so login screen respects user preference
    const storedTheme = window.localStorage.getItem(STORAGE_THEME);
    if (storedTheme === "dark" || storedTheme === "light") {
      this.applyTheme(storedTheme, DEFAULT_CONFIG.accentColor);
    } else {
      this.applyTheme("light", DEFAULT_CONFIG.accentColor);
    }

    try {
      const auth = await api.getAuthStatus();
      this.authStatus = auth;
      if (auth.authRequired && !auth.authenticated) {
        renderAuthView(this.root, {
          status: auth,
          notice: authNotice,
          onAuthenticated: () => void this.start(),
        });
        return;
      }
    } catch (err) {
      this.renderFatalError(
        "Unable to reach offsidian server",
        err instanceof Error ? err.message : "Network error",
      );
      return;
    }

    await this.mountApp();
  }

  private renderFatalError(title: string, detail: string): void {
    this.root.innerHTML = "";
    const wrap = document.createElement("div");
    wrap.className = "auth-screen";
    const card = document.createElement("div");
    card.className = "auth-card";
    const h1 = document.createElement("h1");
    h1.textContent = title;
    const p = document.createElement("p");
    p.className = "auth-subtitle";
    p.textContent = detail;
    const retry = document.createElement("button");
    retry.type = "button";
    retry.className = "btn btn-primary";
    retry.textContent = "Retry";
    retry.addEventListener("click", () => void this.start());
    card.append(h1, p, retry);
    wrap.appendChild(card);
    this.root.appendChild(wrap);
  }

  destroy(): void {
    this.teardown();
  }

  private teardown(): void {
    if (this.autosaveTimer !== null) window.clearTimeout(this.autosaveTimer);
    if (this.previewTimer !== null) window.clearTimeout(this.previewTimer);
    this.saveStatus.destroy();
    if (this.closeQuickSwitcher) {
      this.closeQuickSwitcher();
      this.closeQuickSwitcher = null;
    }
    window.removeEventListener("keydown", this.keydownBound, true);
    window.removeEventListener("popstate", this.popstateBound);
    window.removeEventListener("beforeunload", this.beforeUnloadBound);
    if (this.mobileMediaQuery) {
      this.mobileMediaQuery.removeEventListener("change", this.mobileMediaBound);
      this.mobileMediaQuery = null;
    }
    if (this.editor) {
      this.editor.destroy();
    }
  }

  private async mountApp(): Promise<void> {
    try {
      this.config = await api.getConfig();
    } catch {
      this.config = { ...DEFAULT_CONFIG };
    }

    document.title = this.config.vaultName ? `${this.config.vaultName} — offsidian` : "offsidian";

    this.activeVault = resolveActiveVault(
      this.config.dailyNotes ?? [],
      window.localStorage.getItem(STORAGE_ACTIVE_VAULT),
    );

    const storedTheme = window.localStorage.getItem(STORAGE_THEME);
    this.theme =
      storedTheme === "dark" || storedTheme === "light"
        ? storedTheme
        : this.config.theme === "dark"
          ? "dark"
          : "light";
    this.applyTheme(this.theme, this.config.accentColor);

    const storedVim = window.localStorage.getItem(STORAGE_VIM);
    this.vimMode = resolveInitialVimMode(this.config.vimMode, storedVim, isMobileDevice());

    const storedLineNum = window.localStorage.getItem(STORAGE_LINENUM);
    this.showLineNumber =
      storedLineNum !== null ? storedLineNum === "true" : this.config.showLineNumber;

    const storedView = window.localStorage.getItem(STORAGE_VIEW) as ViewMode | null;
    if (isMobileViewport()) {
      this.viewMode = storedView === "preview" ? "preview" : "edit";
    } else if (storedView === "edit" || storedView === "split" || storedView === "preview") {
      this.viewMode = storedView;
    } else {
      this.viewMode = "split";
    }

    this.buildShell();
    window.addEventListener("keydown", this.keydownBound, true);
    window.addEventListener("popstate", this.popstateBound);
    window.addEventListener("beforeunload", this.beforeUnloadBound);
    if (typeof window.matchMedia === "function") {
      this.mobileMediaQuery = window.matchMedia("(max-width: 900px)");
      this.mobileMediaQuery.addEventListener("change", this.mobileMediaBound);
    }

    if (this.authStatus) {
      this.sidebar.setAuthStatus(this.authStatus);
    }

    await Promise.all([this.refreshVaultData(), this.refreshGitStatus()]);

    // Open initial note from URL ?note=..., localStorage, README.md, or first note in active vault
    const scopedTree = scopeTreeToVault(this.tree, this.activeVault);
    const urlNote = new URLSearchParams(window.location.search).get("note");
    const lastNote = window.localStorage.getItem(STORAGE_LAST_NOTE);
    const readmeCandidate = this.activeVault ? `${this.activeVault}/README.md` : "README.md";
    const initialPath =
      (urlNote && hasPathInTree(this.tree, urlNote) ? urlNote : null) ??
      (urlNote || null) ??
      (lastNote && hasPathInTree(this.tree, lastNote) ? lastNote : null) ??
      (hasPathInTree(this.tree, readmeCandidate) ? readmeCandidate : null) ??
      firstMarkdownPath(scopedTree) ??
      firstMarkdownPath(this.tree);

    if (initialPath) {
      if (initialPath.toLowerCase().endsWith(".md")) {
        await this.openNote(initialPath, { pushHistory: false });
      } else {
        this.openAsset(initialPath);
      }
    } else {
      this.renderWelcome();
    }
  }

  private buildShell(): void {
    this.root.innerHTML = "";

    this.appEl = document.createElement("div");
    this.appEl.className = "app-shell";

    // Mobile drawer backdrop scrim
    this.scrimEl = document.createElement("div");
    this.scrimEl.className = "drawer-scrim";
    this.scrimEl.addEventListener("click", () => {
      this.sidebarOpen = false;
      this.infoOpen = false;
      this.syncLayoutClasses();
    });

    // Left Sidebar
    this.sidebarEl = document.createElement("aside");
    this.sidebarEl.className = "sidebar";
    this.sidebarEl.setAttribute("aria-label", "Vault navigation");
    this.sidebar = new Sidebar(this.sidebarEl, {
      onOpenNote: (path, line) => void this.openNote(path, { line }),
      onOpenAsset: (path) => this.openAsset(path),
      onOpenDailyNote: () => void this.handleOpenDailyNote(),
      onNewNote: (folder) => void this.promptNewNote(folder ?? (this.activeVault || undefined)),
      onNewFolder: (folder) => void this.promptNewFolder(folder ?? (this.activeVault || undefined)),
      onRename: (path, isDir) => void this.promptRename(path, isDir),
      onDelete: (path, isDir) => void this.promptDelete(path, isDir),
      onRefresh: () => void this.refreshAll(),
      onToggleTheme: () => this.toggleTheme(),
      onGitPull: () => this.handleGitPull(),
      onGitSync: () => this.handleGitSync(),
      onLogout: () => this.handleLogout(),
    });

    // Main Area
    const main = document.createElement("main");
    main.className = "main-column";

    // Header / Topbar
    const header = document.createElement("header");
    header.className = "topbar";

    const leftGroup = document.createElement("div");
    leftGroup.className = "topbar-left";

    const sidebarToggle = document.createElement("button");
    sidebarToggle.type = "button";
    sidebarToggle.className = "icon-btn";
    sidebarToggle.title = "Toggle sidebar (⌘⇧B)";
    sidebarToggle.setAttribute("aria-label", "Toggle sidebar");
    sidebarToggle.innerHTML = icons.sidebar;
    sidebarToggle.addEventListener("click", () => this.toggleSidebar());

    this.titleEl = document.createElement("button");
    this.titleEl.type = "button";
    this.titleEl.className = "topbar-title";
    this.titleEl.title = "Click to rename note";
    this.titleEl.textContent = this.config.vaultName || "offsidian";
    this.titleEl.addEventListener("click", () => {
      if (this.currentNote) {
        void this.promptRename(this.currentNote.path, false);
      }
    });

    leftGroup.append(sidebarToggle, this.titleEl);

    const rightGroup = document.createElement("div");
    rightGroup.className = "topbar-right";

    // Save status pill
    this.statusPillEl = document.createElement("button");
    this.statusPillEl.type = "button";
    this.statusPillEl.className = "status-pill is-saved is-hidden";
    this.statusPillEl.title = "Save note (⌘S)";
    this.statusPillEl.addEventListener("click", () => {
      if (this.currentNote && this.saveState !== "conflict") {
        void this.saveCurrentNote();
      }
    });

    // Today's Daily Note button
    this.dailyBtn = document.createElement("button");
    this.dailyBtn.type = "button";
    this.dailyBtn.className = "icon-btn";
    this.dailyBtn.title = "Today's daily note (⌘⇧D)";
    this.dailyBtn.setAttribute("aria-label", "Today's daily note");
    this.dailyBtn.innerHTML = icons.calendar;
    this.dailyBtn.addEventListener("click", () => void this.handleOpenDailyNote());

    // Quick Switcher button
    const qsBtn = document.createElement("button");
    qsBtn.type = "button";
    qsBtn.className = "icon-btn";
    qsBtn.title = "Quick Switcher (⌘K)";
    qsBtn.setAttribute("aria-label", "Quick Switcher");
    qsBtn.innerHTML = icons.command;
    qsBtn.addEventListener("mousedown", (e) => e.preventDefault());
    qsBtn.addEventListener("click", () => this.openSwitcher());

    // View mode segmented control
    const modeGroup = document.createElement("div");
    modeGroup.className = "view-mode-group";
    modeGroup.setAttribute("role", "group");
    modeGroup.setAttribute("aria-label", "View mode");

    const modeDefs: Array<{ mode: ViewMode; label: string; icon: string }> = [
      { mode: "edit", label: "Edit", icon: icons.code },
      { mode: "split", label: "Split", icon: icons.split },
      { mode: "preview", label: "Preview", icon: icons.eye },
    ];
    for (const def of modeDefs) {
      const btn = document.createElement("button");
      btn.type = "button";
      btn.className = `mode-btn mode-${def.mode}`;
      btn.title = `${def.label} view (⌘E)`;
      btn.setAttribute("aria-label", `${def.label} view`);
      btn.innerHTML = `${def.icon}<span class="mode-label">${def.label}</span>`;
      btn.addEventListener("click", () => this.setViewMode(def.mode));
      modeGroup.appendChild(btn);
      this.viewModeBtns.set(def.mode, btn);
    }

    // Theme toggle
    this.themeBtn = document.createElement("button");
    this.themeBtn.type = "button";
    this.themeBtn.className = "icon-btn topbar-theme-btn";
    this.themeBtn.title = "Toggle light/dark theme";
    this.themeBtn.setAttribute("aria-label", "Toggle theme");
    this.themeBtn.addEventListener("click", () => this.toggleTheme());

    // Settings button
    this.settingsBtn = document.createElement("button");
    this.settingsBtn.type = "button";
    this.settingsBtn.className = "icon-btn";
    this.settingsBtn.title = "Settings (⌘,)";
    this.settingsBtn.setAttribute("aria-label", "Settings");
    this.settingsBtn.innerHTML = icons.settings;
    this.settingsBtn.addEventListener("mousedown", (e) => e.preventDefault());
    this.settingsBtn.addEventListener("click", () => void this.openSettings());

    // Info drawer toggle
    this.infoBtn = document.createElement("button");
    this.infoBtn.type = "button";
    this.infoBtn.className = "icon-btn";
    this.infoBtn.title = "Note properties, outline & backlinks";
    this.infoBtn.setAttribute("aria-label", "Toggle note info");
    this.infoBtn.innerHTML = icons.info;
    this.infoBtn.addEventListener("click", () => this.toggleInfoDrawer());

    rightGroup.append(
      this.statusPillEl,
      this.dailyBtn,
      qsBtn,
      modeGroup,
      this.themeBtn,
      this.settingsBtn,
      this.infoBtn,
    );
    header.append(leftGroup, rightGroup);

    // Conflict Banner
    this.conflictBannerEl = document.createElement("div");
    this.conflictBannerEl.className = "banner banner-conflict is-hidden";
    this.conflictBannerEl.setAttribute("role", "alert");

    const conflictMsg = document.createElement("div");
    conflictMsg.className = "banner-text";
    conflictMsg.innerHTML =
      "<strong>Conflict detected:</strong> This note was modified externally since you loaded it. Your edits are preserved locally.";

    const conflictActions = document.createElement("div");
    conflictActions.className = "banner-actions";

    const reloadBtn = document.createElement("button");
    reloadBtn.type = "button";
    reloadBtn.className = "btn btn-xs btn-secondary";
    reloadBtn.textContent = "Reload Latest";
    reloadBtn.addEventListener("click", () => void this.reloadCurrentNote());

    const overwriteBtn = document.createElement("button");
    overwriteBtn.type = "button";
    overwriteBtn.className = "btn btn-xs btn-danger";
    overwriteBtn.textContent = "Overwrite Anyway";
    overwriteBtn.addEventListener("click", () => void this.saveCurrentNote({ force: true }));

    conflictActions.append(reloadBtn, overwriteBtn);
    this.conflictBannerEl.append(conflictMsg, conflictActions);

    // Excalidraw raw-edit warning strip
    this.excalidrawBannerEl = document.createElement("div");
    this.excalidrawBannerEl.className = "banner banner-info is-hidden";

    const excText = document.createElement("div");
    excText.className = "banner-text";
    excText.textContent =
      "Editing raw Excalidraw markdown. Modifying the compressed JSON section may corrupt the drawing.";

    const backExcBtn = document.createElement("button");
    backExcBtn.type = "button";
    backExcBtn.className = "btn btn-xs btn-secondary";
    backExcBtn.textContent = "Return to Safe View";
    backExcBtn.addEventListener("click", () => {
      this.excalidrawRawMode = false;
      this.syncSurfaceVisibility();
    });
    this.excalidrawBannerEl.append(excText, backExcBtn);

    // Workspace (Editor + Preview)
    this.workspaceEl = document.createElement("div");
    this.workspaceEl.className = "workspace";

    this.editorHostEl = document.createElement("div");
    this.editorHostEl.className = "pane editor-pane";

    this.previewHostEl = document.createElement("div");
    this.previewHostEl.className = "pane preview-pane";

    this.workspaceEl.append(this.editorHostEl, this.previewHostEl);

    // Excalidraw safe view card
    this.excalidrawCardEl = document.createElement("div");
    this.excalidrawCardEl.className = "surface-card is-hidden";

    // Asset preview view
    this.assetViewEl = document.createElement("div");
    this.assetViewEl.className = "surface-card asset-viewer is-hidden";

    // Welcome / Empty state
    this.welcomeViewEl = document.createElement("div");
    this.welcomeViewEl.className = "surface-card welcome-view is-hidden";

    main.append(
      header,
      this.conflictBannerEl,
      this.excalidrawBannerEl,
      this.workspaceEl,
      this.excalidrawCardEl,
      this.assetViewEl,
      this.welcomeViewEl,
    );

    // Right Info Drawer
    this.infoEl = document.createElement("aside");
    this.infoEl.className = "info-drawer";
    this.infoEl.setAttribute("aria-label", "Note details");
    this.infoDrawer = new InfoDrawer(this.infoEl, {
      onJumpToHeading: (line, text) => {
        this.editor.scrollToLine(line);
        this.preview.scrollToHeading(text);
        if (isMobileViewport()) {
          this.infoOpen = false;
          this.syncLayoutClasses();
        }
      },
      onOpenNote: (path, line) => void this.openNote(path, { line }),
      onNavigateWikilink: (target, heading, resolvedPath) =>
        void this.navigateWikilink(target, heading, resolvedPath),
      onSelectTag: (tag) => this.openTagSearch(tag),
      onClose: () => {
        this.infoOpen = false;
        this.syncLayoutClasses();
      },
    });

    this.appEl.append(this.sidebarEl, main, this.infoEl, this.scrimEl);
    this.root.appendChild(this.appEl);

    // Mount CodeMirror & Preview
    this.editor = new NoteEditor({
      parent: this.editorHostEl,
      vimMode: this.vimMode,
      showLineNumber: this.showLineNumber,
      getFiles: () => this.files,
      onChange: (content) => this.handleEditorChange(content),
      onSaveShortcut: () => void this.saveCurrentNote(),
      onWikilinkClick: (link: ParsedWikilink) =>
        void this.navigateWikilink(link.target, link.heading, ""),
      onImagePaste: (file, insert) => void this.handleImagePaste(file, insert),
    });

    this.preview = new PreviewPane({
      container: this.previewHostEl,
      onToggleTask: (idx) => void this.handleToggleTask(idx),
      onNavigateWikilink: (target, heading, resolvedPath) =>
        void this.navigateWikilink(target, heading, resolvedPath),
      onSelectTag: (tag) => this.openTagSearch(tag),
    });

    this.syncToolbarControls();
    this.syncLayoutClasses();
    this.syncViewModeClasses();
  }

  private applyTheme(theme: "light" | "dark", accentColor: string): void {
    this.theme = theme;
    const safeAccent = safeCssColor(accentColor);
    const rootEl = document.documentElement;
    rootEl.dataset.theme = theme;
    rootEl.style.setProperty("--accent", safeAccent);
    rootEl.style.setProperty("--accent-soft", hexToRgba(safeAccent, theme === "dark" ? 0.22 : 0.14));
    rootEl.style.setProperty("--accent-ring", hexToRgba(safeAccent, 0.35));
  }

  private syncToolbarControls(): void {
    this.themeBtn.innerHTML = this.theme === "dark" ? icons.sun : icons.moon;
    this.themeBtn.title = this.theme === "dark" ? "Switch to light theme" : "Switch to dark theme";
    this.sidebar.setTheme(this.theme);

    this.updateDailyButtonTooltip();
    this.infoBtn.classList.toggle("is-active", this.infoOpen);
  }

  private syncLayoutClasses(): void {
    this.appEl.classList.toggle("sidebar-open", this.sidebarOpen);
    this.appEl.classList.toggle("info-open", this.infoOpen);
    this.infoBtn.classList.toggle("is-active", this.infoOpen);
  }

  private syncViewModeClasses(): void {
    this.workspaceEl.dataset.viewMode = this.viewMode;
    for (const [mode, btn] of this.viewModeBtns.entries()) {
      btn.classList.toggle("is-active", mode === this.viewMode);
      btn.setAttribute("aria-pressed", String(mode === this.viewMode));
    }
  }

  private syncSurfaceVisibility(): void {
    const isNote = this.currentNote !== null;
    const isAsset = this.currentAssetPath !== null;
    const isExcSafe = isNote && this.currentNote !== null && isExcalidrawNote(this.currentNote) && !this.excalidrawRawMode;
    const isExcRaw = isNote && this.currentNote !== null && isExcalidrawNote(this.currentNote) && this.excalidrawRawMode;

    this.workspaceEl.classList.toggle("is-hidden", !isNote || isExcSafe);
    this.excalidrawCardEl.classList.toggle("is-hidden", !isExcSafe);
    this.excalidrawBannerEl.classList.toggle("is-hidden", !isExcRaw);
    this.assetViewEl.classList.toggle("is-hidden", !isAsset);
    this.welcomeViewEl.classList.toggle("is-hidden", isNote || isAsset);
    this.statusPillEl.classList.toggle(
      "is-hidden",
      !isNote || isExcSafe || !this.saveStatus.isVisible(),
    );
    this.conflictBannerEl.classList.toggle("is-hidden", this.saveState !== "conflict");
  }

  private setSaveState(state: SaveState): void {
    this.saveState = state;
    this.saveStatus.setState(state);
  }

  private renderSaveStatus(view: SaveStatusView): void {
    if (!this.statusPillEl) return;
    const isNoteSurface =
      this.currentNote !== null &&
      !(isExcalidrawNote(this.currentNote) && !this.excalidrawRawMode);
    this.statusPillEl.className = `status-pill is-${view.state}`;
    this.statusPillEl.classList.toggle("is-hidden", !isNoteSurface || !view.visible);
    this.statusPillEl.textContent = view.label;
    this.statusPillEl.title = view.title;
    this.conflictBannerEl.classList.toggle("is-hidden", view.state !== "conflict");
  }

  private async refreshVaultData(): Promise<void> {
    const [treeRes, filesRes] = await Promise.all([
      api.getTree().catch(() => null),
      api.listFiles().catch(() => null),
    ]);
    if (treeRes) {
      this.tree = treeRes.root ?? [];
      this.noteCount = treeRes.noteCount ?? 0;
      this.applyVaultScope();
    }
    if (filesRes) {
      this.files = filesRes.files ?? [];
    }
  }

  private async refreshGitStatus(): Promise<void> {
    if (!this.config.gitEnabled) {
      this.sidebar.setGitStatus(null);
      return;
    }
    try {
      const status = await api.getGitStatus();
      this.sidebar.setGitStatus(status);
    } catch {
      this.sidebar.setGitStatus(null);
    }
  }

  private async refreshAll(): Promise<void> {
    this.preview.invalidateEmbedCache();
    await Promise.all([this.refreshVaultData(), this.refreshGitStatus(), this.sidebar.refreshTags()]);
    showToast("Vault refreshed", "info", 1800);
  }

  private async openNote(
    path: string,
    opts: { line?: number; heading?: string; pushHistory?: boolean } = {},
  ): Promise<void> {
    // Flush unsaved edits on current note before switching
    if (this.currentNote && this.currentNote.path !== path) {
      if (this.saveState === "conflict") {
        const discard = await openConfirmDialog({
          title: "Unresolved conflict",
          message: `Discard your conflicted edits in "${this.currentNote.path}" and open "${path}"?`,
          confirmText: "Discard & Switch",
          danger: true,
        });
        if (!discard) return;
      } else if (this.saveState === "unsaved") {
        const ok = await this.saveCurrentNote();
        if (!ok) return;
      }
    }

    if (this.autosaveTimer !== null) {
      window.clearTimeout(this.autosaveTimer);
      this.autosaveTimer = null;
    }

    try {
      const note = await api.getNote(path);
      // CodeMirror normalizes line breaks to LF internally; normalize here so undo matches savedContent
      // (the backend preserves CRLF on disk during PUT /api/note).
      const normalizedContent = note.content.replace(/\r\n/g, "\n");
      this.currentNote = note;
      this.currentAssetPath = null;
      this.currentContent = normalizedContent;
      this.savedContent = normalizedContent;
      this.currentEtag = note.etag;
      this.excalidrawRawMode = false;

      this.sidebar.setActivePath(note.path);
      this.infoDrawer.render(note);
      this.renderTitle(note.path);
      this.updateDailyButtonTooltip();
      this.setSaveState("saved");

      if (isExcalidrawNote(note)) {
        this.renderExcalidrawCard(note);
      } else {
        this.editor.setContent(normalizedContent);
        this.preview.render(normalizedContent, note.path, this.files, note.links ?? []);
      }

      this.syncSurfaceVisibility();

      if (isMobileViewport()) {
        this.sidebarOpen = false;
        this.syncLayoutClasses();
      }

      try {
        window.localStorage.setItem(STORAGE_LAST_NOTE, note.path);
      } catch {
        // Ignore storage errors
      }
      if (opts.pushHistory !== false) {
        const nextUrl = noteQueryUrl(note.path);
        if (window.location.search !== nextUrl) {
          window.history.pushState({ note: note.path }, "", nextUrl);
        }
      }

      if (!isExcalidrawNote(note)) {
        if (opts.line && opts.line > 0) {
          requestAnimationFrame(() => this.editor.scrollToLine(opts.line!));
        } else if (opts.heading) {
          const matchedHeading = (note.headings ?? []).find(
            (h) => h.text.trim().toLowerCase() === opts.heading!.trim().toLowerCase(),
          );
          requestAnimationFrame(() => {
            if (matchedHeading) this.editor.scrollToLine(matchedHeading.line);
            this.preview.scrollToHeading(opts.heading!);
          });
        }
      }
    } catch (err) {
      if (err instanceof ApiError && err.status === 404) {
        showToast(`Note not found: ${path}`, "warning");
      } else {
        showToast(err instanceof Error ? err.message : "Failed to load note", "error");
      }
    }
  }

  private openAsset(path: string): void {
    this.currentNote = null;
    this.currentAssetPath = path;
    this.sidebar.setActivePath(path);
    this.infoDrawer.render(null);
    this.renderTitle(path);
    this.setSaveState("saved");

    this.assetViewEl.innerHTML = "";
    const header = document.createElement("div");
    header.className = "asset-header";

    const name = document.createElement("h2");
    name.textContent = path;

    const openLink = document.createElement("a");
    openLink.className = "btn btn-xs btn-secondary";
    openLink.href = assetUrl(path);
    openLink.target = "_blank";
    openLink.rel = "noopener noreferrer";
    openLink.textContent = "Open Raw";

    header.append(name, openLink);
    this.assetViewEl.appendChild(header);

    if (isImagePath(path)) {
      const img = document.createElement("img");
      img.className = "asset-preview-img";
      img.src = assetUrl(path);
      img.alt = path;
      this.assetViewEl.appendChild(img);
    } else if (isPdfPath(path)) {
      const p = document.createElement("p");
      p.className = "surface-muted";
      p.textContent = "PDF attachment — open in a new browser tab to read.";
      this.assetViewEl.appendChild(p);
    } else {
      const p = document.createElement("p");
      p.className = "surface-muted";
      p.textContent = "Binary vault attachment.";
      this.assetViewEl.appendChild(p);
    }

    this.syncSurfaceVisibility();
    if (isMobileViewport()) {
      this.sidebarOpen = false;
      this.syncLayoutClasses();
    }
  }

  private renderExcalidrawCard(note: NoteResponse): void {
    this.excalidrawCardEl.innerHTML = "";

    const card = document.createElement("div");
    card.className = "excalidraw-panel";

    const badge = document.createElement("div");
    badge.className = "excalidraw-badge";
    badge.innerHTML = `${icons.drawing}<span>Excalidraw Drawing</span>`;

    const title = document.createElement("h2");
    title.textContent = note.name.replace(/\.excalidraw\.md$/i, "").replace(/\.md$/i, "");

    const desc = document.createElement("p");
    desc.className = "surface-muted";
    desc.textContent =
      "This note is managed by the Obsidian Excalidraw plugin and stores compressed drawing vectors. Raw editing is locked by default so the drawing is not accidentally corrupted.";

    const meta = document.createElement("div");
    meta.className = "excalidraw-meta";
    meta.innerHTML = `
      <span><strong>Path:</strong> ${escapeHtml(note.path)}</span>
      <span><strong>Size:</strong> ${escapeHtml(formatBytes(note.size))}</span>
      <span><strong>Modified:</strong> ${escapeHtml(formatRelativeTime(note.mtime))}</span>
    `;

    card.append(badge, title, desc, meta);

    // Check if an exported .png companion exists in vault tree
    const pngCandidate = note.path.replace(/\.md$/i, ".png");
    if (hasPathInTree(this.tree, pngCandidate)) {
      const previewWrap = document.createElement("div");
      previewWrap.className = "excalidraw-img-wrap";
      const img = document.createElement("img");
      img.src = assetUrl(pngCandidate);
      img.alt = title.textContent ?? "Excalidraw preview";
      previewWrap.appendChild(img);
      card.appendChild(previewWrap);
    }

    const textLines = extractExcalidrawTextPreview(note.content);
    if (textLines.length > 0) {
      const textBox = document.createElement("div");
      textBox.className = "excalidraw-text-elements";
      const h3 = document.createElement("h3");
      h3.textContent = "Text Elements";
      const ul = document.createElement("ul");
      for (const line of textLines) {
        const li = document.createElement("li");
        li.textContent = line;
        ul.appendChild(li);
      }
      textBox.append(h3, ul);
      card.appendChild(textBox);
    }

    const actions = document.createElement("div");
    actions.className = "excalidraw-actions";

    const editRawBtn = document.createElement("button");
    editRawBtn.type = "button";
    editRawBtn.className = "btn btn-secondary";
    editRawBtn.textContent = "Edit Raw Markdown";
    editRawBtn.addEventListener("click", () => {
      this.excalidrawRawMode = true;
      this.editor.setContent(this.currentContent);
      this.preview.render(this.currentContent, note.path, this.files, note.links ?? []);
      this.syncSurfaceVisibility();
      this.editor.focus();
    });

    actions.appendChild(editRawBtn);
    card.appendChild(actions);
    this.excalidrawCardEl.appendChild(card);
  }

  private renderWelcome(): void {
    this.currentNote = null;
    this.currentAssetPath = null;
    this.titleEl.textContent = this.config.vaultName || "offsidian";
    this.infoDrawer.render(null);
    this.setSaveState("saved");

    this.welcomeViewEl.innerHTML = "";
    const box = document.createElement("div");
    box.className = "welcome-box";

    const logo = document.createElement("div");
    logo.className = "welcome-logo";
    logo.innerHTML = brandLogoSvg(48);

    const h1 = document.createElement("h1");
    h1.textContent = this.config.vaultName || "offsidian";

    const sub = document.createElement("p");
    sub.className = "surface-muted";
    sub.textContent = `${this.noteCount} notes indexed in your vault.`;

    const actions = document.createElement("div");
    actions.className = "welcome-actions";

    const qsBtn = document.createElement("button");
    qsBtn.type = "button";
    qsBtn.className = "btn btn-primary";
    qsBtn.textContent = "Quick Switcher (⌘K)";
    qsBtn.addEventListener("click", () => this.openSwitcher());

    const dailyBtn = document.createElement("button");
    dailyBtn.type = "button";
    dailyBtn.className = "btn btn-secondary";
    dailyBtn.textContent = "Today's Daily Note";
    dailyBtn.addEventListener("click", () => void this.handleOpenDailyNote());

    const newBtn = document.createElement("button");
    newBtn.type = "button";
    newBtn.className = "btn btn-secondary";
    newBtn.textContent = "New Note";
    newBtn.addEventListener("click", () => void this.promptNewNote());

    actions.append(qsBtn, dailyBtn, newBtn);
    box.append(logo, h1, sub, actions);
    this.welcomeViewEl.appendChild(box);
    this.syncSurfaceVisibility();
  }

  private renderTitle(path: string): void {
    const clean = path.replace(/\.md$/i, "");
    const parts = clean.split("/");
    this.titleEl.innerHTML = "";
    if (parts.length > 1) {
      const folder = document.createElement("span");
      folder.className = "title-folder";
      folder.textContent = `${parts.slice(0, -1).join(" / ")} / `;
      const name = document.createElement("span");
      name.className = "title-name";
      name.textContent = parts[parts.length - 1];
      this.titleEl.append(folder, name);
    } else {
      const name = document.createElement("span");
      name.className = "title-name";
      name.textContent = clean;
      this.titleEl.appendChild(name);
    }
  }

  private handleEditorChange(content: string): void {
    this.currentContent = content;

    if (this.currentNote && this.viewMode !== "edit") {
      if (this.previewTimer !== null) window.clearTimeout(this.previewTimer);
      this.previewTimer = window.setTimeout(() => {
        if (this.currentNote) {
          this.preview.render(
            this.currentContent,
            this.currentNote.path,
            this.files,
            this.currentNote.links ?? [],
          );
        }
      }, PREVIEW_DEBOUNCE_MS);
    }

    if (this.saveState === "conflict") {
      return;
    }

    if (content === this.savedContent) {
      this.setSaveState("saved");
      if (this.autosaveTimer !== null) {
        window.clearTimeout(this.autosaveTimer);
        this.autosaveTimer = null;
      }
      return;
    }

    this.setSaveState("unsaved");
    if (this.autosaveTimer !== null) window.clearTimeout(this.autosaveTimer);
    this.autosaveTimer = window.setTimeout(() => {
      this.autosaveTimer = null;
      void this.saveCurrentNote();
    }, AUTOSAVE_DEBOUNCE_MS);
  }

  private async saveCurrentNote(opts: { force?: boolean } = {}): Promise<boolean> {
    if (!this.currentNote) return true;
    if (this.saveInFlight) return this.saveInFlight;
    if (!opts.force && this.saveState === "conflict") return false;
    if (!opts.force && this.currentContent === this.savedContent) {
      this.setSaveState("saved");
      return true;
    }

    if (this.autosaveTimer !== null) {
      window.clearTimeout(this.autosaveTimer);
      this.autosaveTimer = null;
    }

    const targetPath = this.currentNote.path;
    const contentToSave = this.currentContent;
    const etagToSend = opts.force ? undefined : this.currentEtag;
    this.setSaveState("saving");

    const promise = (async (): Promise<boolean> => {
      try {
        const res = await api.saveNote(targetPath, contentToSave, {
          etag: etagToSend,
          force: opts.force,
        });
        if (!this.currentNote || this.currentNote.path !== targetPath) return true;

        this.currentEtag = res.etag;
        this.savedContent = contentToSave;
        this.currentNote.etag = res.etag;
        this.currentNote.mtime = res.mtime;
        this.currentNote.size = res.size;
        this.preview.invalidateEmbedCache();

        if (this.currentContent === this.savedContent) {
          this.setSaveState("saved");
        } else {
          // User kept typing while save was in flight; schedule another debounced save
          this.setSaveState("unsaved");
          this.autosaveTimer = window.setTimeout(() => void this.saveCurrentNote(), AUTOSAVE_DEBOUNCE_MS);
        }

        if (opts.force) {
          showToast("Overwrote remote changes and saved.", "success");
        }

        // Refresh metadata (headings/links/backlinks/tags) and git status quietly
        void this.refreshCurrentNoteMeta(targetPath);
        void this.refreshGitStatus();
        return true;
      } catch (err) {
        if (err instanceof ApiError && err.status === 409) {
          this.setSaveState("conflict");
          showToast("Conflict: note was modified externally.", "warning", 5000);
          return false;
        }
        this.setSaveState("error");
        showToast(err instanceof Error ? err.message : "Failed to save note", "error");
        return false;
      } finally {
        this.saveInFlight = null;
      }
    })();

    this.saveInFlight = promise;
    return promise;
  }

  private async refreshCurrentNoteMeta(path: string): Promise<void> {
    try {
      const updated = await api.getNote(path);
      if (!this.currentNote || this.currentNote.path !== path) return;
      this.currentNote.headings = updated.headings;
      this.currentNote.links = updated.links;
      this.currentNote.backlinks = updated.backlinks;
      this.currentNote.tags = updated.tags;
      this.currentNote.frontmatter = updated.frontmatter;
      this.infoDrawer.render(this.currentNote);
    } catch {
      // Ignore transient meta refresh error
    }
  }

  private async reloadCurrentNote(): Promise<void> {
    if (!this.currentNote) return;
    const path = this.currentNote.path;
    this.saveState = "saved";
    await this.openNote(path, { pushHistory: false });
    showToast("Reloaded latest version from vault.", "info");
  }

  private async handleToggleTask(taskIndex: number): Promise<void> {
    if (!this.currentNote) return;
    const updated = toggleTaskCheckbox(this.currentContent, taskIndex);
    if (updated === this.currentContent) return;

    this.currentContent = updated;
    this.editor.replaceContentPreservingCursor(updated);
    this.preview.render(updated, this.currentNote.path, this.files, this.currentNote.links ?? []);
    if (this.saveState !== "conflict") {
      await this.saveCurrentNote();
    }
  }

  private async handleImagePaste(
    file: File,
    insertAtCursor: (snippet: string) => void,
  ): Promise<void> {
    const extMap: Record<string, string> = {
      "image/png": "png",
      "image/jpeg": "jpg",
      "image/webp": "webp",
      "image/gif": "gif",
      "image/svg+xml": "svg",
    };
    const ext = extMap[file.type] || "png";
    const now = new Date();
    const pad = (n: number) => String(n).padStart(2, "0");
    const stamp = `${now.getFullYear()}${pad(now.getMonth() + 1)}${pad(now.getDate())}-${pad(now.getHours())}${pad(now.getMinutes())}${pad(now.getSeconds())}`;
    const rand = Math.random().toString(36).slice(2, 6);
    const assetPath = `attachments/paste-${stamp}-${rand}.${ext}`;

    showToast("Uploading pasted image…", "info", 1500);
    try {
      const res = await api.uploadAsset(assetPath, file);
      insertAtCursor(`![[${res.path}]]`);
      showToast(`Uploaded ${res.path}`, "success");
      await this.refreshVaultData();
    } catch (err) {
      showToast(err instanceof Error ? err.message : "Failed to upload image", "error");
    }
  }

  private async navigateWikilink(
    target: string,
    heading: string,
    resolvedPath: string,
  ): Promise<void> {
    const cleanTarget = target.trim();

    // Same-note heading link [[#Heading]]
    if (!cleanTarget && heading) {
      if (this.currentNote) {
        const matched = (this.currentNote.headings ?? []).find(
          (h) => h.text.trim().toLowerCase() === heading.trim().toLowerCase(),
        );
        if (matched) this.editor.scrollToLine(matched.line);
        this.preview.scrollToHeading(heading);
      }
      return;
    }

    let path = resolvedPath;
    if (!path && cleanTarget) {
      try {
        const res = await api.resolve(cleanTarget, this.currentNote?.path ?? "");
        if (res.found && res.path) {
          path = res.path;
        }
      } catch {
        // Fall through to create prompt
      }
    }

    if (path) {
      if (path.toLowerCase().endsWith(".md")) {
        await this.openNote(path, { heading });
      } else {
        this.openAsset(path);
      }
      return;
    }

    if (!cleanTarget) return;

    const createPath = cleanTarget.toLowerCase().endsWith(".md")
      ? cleanTarget
      : `${cleanTarget}.md`;
    const ok = await openConfirmDialog({
      title: "Create note?",
      message: `Note "${createPath}" does not exist yet. Create it now?`,
      confirmText: "Create Note",
    });
    if (!ok) return;

    await this.createAndOpenNote(createPath);
  }

  private async createAndOpenNote(rawPath: string): Promise<void> {
    const clean = rawPath.trim().replace(/^\/+/, "");
    if (!clean) return;
    const notePath = clean.toLowerCase().endsWith(".md") ? clean : `${clean}.md`;
    try {
      await api.saveNote(notePath, "");
      await this.refreshVaultData();
      await this.openNote(notePath);
      this.setViewMode(this.viewMode === "preview" ? "edit" : this.viewMode);
      this.editor.focus();
      showToast(`Created ${notePath}`, "success");
      void this.refreshGitStatus();
    } catch (err) {
      showToast(err instanceof Error ? err.message : "Failed to create note", "error");
    }
  }

  private async promptNewNote(folderPrefix?: string): Promise<void> {
    const initial = folderPrefix ? `${folderPrefix}/` : "";
    const res = await openPromptDialog({
      title: "New Note",
      label: "Note path (relative to vault root)",
      initialValue: initial,
      placeholder: "e.g. Ideas/2026 Plan.md",
      confirmText: "Create",
    });
    if (!res) return;
    await this.createAndOpenNote(res.value);
  }

  private async promptNewFolder(folderPrefix?: string): Promise<void> {
    const initial = folderPrefix ? `${folderPrefix}/` : "";
    const res = await openPromptDialog({
      title: "New Folder",
      label: "Folder path",
      initialValue: initial,
      placeholder: "e.g. Projects/2026",
      confirmText: "Create Folder",
    });
    if (!res) return;
    const path = res.value.replace(/^\/+|\/+$/g, "");
    if (!path) return;
    try {
      await api.createFolder(path);
      await this.refreshVaultData();
      showToast(`Created folder "${path}"`, "success");
    } catch (err) {
      showToast(err instanceof Error ? err.message : "Failed to create folder", "error");
    }
  }

  private async promptRename(fromPath: string, isDir: boolean): Promise<void> {
    const res = await openPromptDialog({
      title: isDir ? "Rename / Move Folder" : "Rename / Move Note",
      label: "New path",
      initialValue: fromPath,
      confirmText: "Rename",
      checkboxLabel: "Update [[wikilinks]] across vault",
      checkboxDefault: this.config.alwaysUpdateLinks,
    });
    if (!res) return;
    const toPath = res.value.replace(/^\/+/, "");
    if (!toPath || toPath === fromPath) return;

    // Flush unsaved edits if renaming the currently open note
    if (this.currentNote && this.currentNote.path === fromPath && this.saveState === "unsaved") {
      const saved = await this.saveCurrentNote();
      if (!saved) return;
    }

    try {
      const result = await api.renameNote(fromPath, toPath, res.checked);
      const updatedCount = (result.updatedFiles ?? []).length;
      const linkMsg =
        updatedCount > 0
          ? ` (updated links in ${updatedCount} ${updatedCount === 1 ? "note" : "notes"})`
          : "";
      showToast(`Renamed to ${result.to}${linkMsg}`, "success", 4500);

      this.preview.invalidateEmbedCache();
      await this.refreshVaultData();

      if (this.currentNote) {
        if (this.currentNote.path === fromPath) {
          await this.openNote(result.to);
        } else if (isDir && this.currentNote.path.startsWith(`${fromPath}/`)) {
          const nextPath = `${result.to}${this.currentNote.path.slice(fromPath.length)}`;
          await this.openNote(nextPath);
        } else if (result.updatedFiles?.includes(this.currentNote.path)) {
          await this.openNote(this.currentNote.path, { pushHistory: false });
        }
      }
      void this.refreshGitStatus();
    } catch (err) {
      showToast(err instanceof Error ? err.message : "Rename failed", "error");
    }
  }

  private async promptDelete(path: string, isDir: boolean): Promise<void> {
    const ok = await openConfirmDialog({
      title: isDir ? "Move folder to .trash?" : "Move note to .trash?",
      message: `"${path}" will be moved safely to .trash/ inside your vault (nothing is permanently destroyed).`,
      confirmText: "Move to .trash",
      danger: true,
    });
    if (!ok) return;

    try {
      const res = await api.deleteNote(path);
      showToast(`Moved to ${res.trashedTo}`, "info", 4000);
      this.preview.invalidateEmbedCache();
      await this.refreshVaultData();

      if (
        this.currentNote &&
        (this.currentNote.path === path || (isDir && this.currentNote.path.startsWith(`${path}/`)))
      ) {
        const fallback = firstMarkdownPath(this.tree);
        if (fallback) {
          await this.openNote(fallback);
        } else {
          this.renderWelcome();
        }
      } else if (this.currentAssetPath === path) {
        this.renderWelcome();
      }
      void this.refreshGitStatus();
    } catch (err) {
      showToast(err instanceof Error ? err.message : "Delete failed", "error");
    }
  }

  private async handleGitPull(): Promise<void> {
    try {
      const res = await api.gitPull();
      showToast(res.output?.trim() ? `Pull: ${res.output.trim().split("\n")[0]}` : "Git pull complete", "success");
      this.preview.invalidateEmbedCache();
      await Promise.all([this.refreshVaultData(), this.refreshGitStatus()]);

      // If active note has no local unsaved changes, reload it so pulled changes appear cleanly
      if (this.currentNote && this.saveState === "saved") {
        await this.openNote(this.currentNote.path, { pushHistory: false });
      }
    } catch (err) {
      showToast(err instanceof Error ? err.message : "Git pull failed", "error", 5000);
    }
  }

  private async handleGitSync(): Promise<void> {
    if (this.currentNote && this.saveState === "unsaved") {
      const saved = await this.saveCurrentNote();
      if (!saved) return;
    }

    try {
      const res = await api.gitSync();
      const summary =
        res.committed && res.pushed
          ? "Committed & pushed to remote"
          : res.pushed
            ? "Pushed to remote"
            : res.committed
              ? "Committed locally"
              : "Already up to date";
      showToast(`Git Sync: ${summary}`, "success");
      await Promise.all([this.refreshVaultData(), this.refreshGitStatus()]);
    } catch (err) {
      showToast(err instanceof Error ? err.message : "Git sync failed", "error", 5000);
    }
  }

  private async handleLogout(): Promise<void> {
    if (this.currentNote && this.saveState === "unsaved") {
      await this.saveCurrentNote();
    }
    try {
      await api.logout();
    } catch {
      // Proceed to login view regardless
    }
    this.teardown();
    await this.start("Signed out.");
  }

  private getAllVaultConfigs(): DailyNoteConfig[] {
    const configs = this.config.dailyNotes ?? [];
    if (configs.length === 0) {
      return [
        {
          vault: "",
          label: this.config.vaultName || "vault",
          enabled: true,
          folder: "",
          format: "YYYY-MM-DD",
          template: "",
          hasCustomConfig: false,
        },
      ];
    }
    return configs;
  }

  private getActiveVaultConfig(): DailyNoteConfig {
    const configs = this.getAllVaultConfigs();
    return configs.find((c) => c.vault === this.activeVault) ?? configs[0];
  }

  private applyVaultScope(): void {
    this.sidebar.setTree(scopeTreeToVault(this.tree, this.activeVault));
    const activeCfg = this.getActiveVaultConfig();
    document.title = activeCfg.label ? `${activeCfg.label} — offsidian` : "offsidian";
    this.updateDailyButtonTooltip();
  }

  private updateDailyButtonTooltip(): void {
    if (!this.dailyBtn) return;
    const activeCfg = this.getActiveVaultConfig();
    this.dailyBtn.title = `Today's daily note (${activeCfg.label}) (⌘⇧D)`;
  }

  private isEditorVisible(): boolean {
    return (
      this.currentNote !== null &&
      this.viewMode !== "preview" &&
      !(isExcalidrawNote(this.currentNote) && !this.excalidrawRawMode)
    );
  }

  private restoreEditorFocus(): void {
    if (this.isEditorVisible()) {
      this.editor.focus();
    }
  }

  private async openSettings(): Promise<void> {
    if (this.settingsOpen) return;
    if (this.closeQuickSwitcher) {
      this.closeQuickSwitcher();
    }
    const restoreFocus = this.editor.hasFocus();
    this.settingsOpen = true;
    const configs = this.getAllVaultConfigs();
    try {
      await openSettingsDialog({
        configs,
        activeVault: this.activeVault,
        vimMode: this.vimMode,
        showLineNumber: this.showLineNumber,
        hideVimOption: isMobileDevice(),
        onSave: async (payload) => {
          const prevVault = this.activeVault;
          const existing = configs.find((c) => c.vault === payload.activeVault);
          const normFolder = payload.folder.trim().replace(/^\/+|\/+$/g, "");
          const normFormat = payload.format.trim() || "YYYY-MM-DD";
          const normTemplate = payload.template.trim().replace(/^\/+/, "");
          const dailyChanged =
            !existing ||
            existing.folder !== normFolder ||
            existing.format !== normFormat ||
            existing.template !== normTemplate;

          if (dailyChanged) {
            const res = await api.saveDailyNoteConfig({
              vault: payload.activeVault,
              folder: normFolder,
              format: normFormat,
              template: normTemplate,
            });
            this.config.dailyNotes = res.dailyNotes;
            void this.refreshGitStatus();
          }

          const vimChanged = payload.vimMode !== this.vimMode;
          if (vimChanged) {
            this.vimMode = payload.vimMode;
            this.editor.setVimMode(this.vimMode);
            try {
              window.localStorage.setItem(STORAGE_VIM, String(this.vimMode));
            } catch {
              // Ignore storage errors
            }
          }

          const lineNumChanged = payload.showLineNumber !== this.showLineNumber;
          if (lineNumChanged) {
            this.showLineNumber = payload.showLineNumber;
            this.editor.setLineNumbers(this.showLineNumber);
            try {
              window.localStorage.setItem(STORAGE_LINENUM, String(this.showLineNumber));
            } catch {
              // Ignore storage errors
            }
          }

          this.activeVault = payload.activeVault;
          try {
            window.localStorage.setItem(STORAGE_ACTIVE_VAULT, this.activeVault);
          } catch {
            // Ignore storage errors
          }
          this.applyVaultScope();

          if (dailyChanged || vimChanged || lineNumChanged) {
            showToast("Settings saved", "success");
          } else if (prevVault !== this.activeVault) {
            const label = this.getActiveVaultConfig().label;
            showToast(`Switched vault to ${label}`, "info", 2000);
          }
        },
      });
    } finally {
      this.settingsOpen = false;
    }
    if (restoreFocus) {
      this.restoreEditorFocus();
    }
  }

  private async handleOpenDailyNote(explicitVault?: string): Promise<void> {
    const targetVault = explicitVault !== undefined ? explicitVault : this.activeVault;
    await this.openDailyNoteForVault(targetVault);
  }

  private async openDailyNoteForVault(vaultName: string): Promise<void> {
    const now = new Date();
    try {
      const res = await api.openDailyNote({
        vault: vaultName,
        date: formatLocalDate(now),
        time: formatLocalTime(now),
      });
      if (res.created) {
        await this.refreshVaultData();
        showToast(`Created ${res.path}`, "success");
        void this.refreshGitStatus();
      }
      await this.openNote(res.path);
      if (res.created && this.viewMode === "preview") {
        this.setViewMode("edit");
      }
      if (res.created) {
        this.editor.focus();
      }
    } catch (err) {
      showToast(err instanceof Error ? err.message : "Failed to open daily note", "error");
    }
  }

  private buildQuickSwitcherActions(): QuickSwitcherAction[] {
    const activeCfg = this.getActiveVaultConfig();
    const now = new Date();
    return [
      {
        title: `Today's Daily Note (${activeCfg.label})`,
        subtitle: previewDailyNotePath(activeCfg, now),
        keywords: `daily today day journal ${activeCfg.label} ${activeCfg.vault}`,
        icon: icons.calendar,
        onSelect: () => void this.openDailyNoteForVault(activeCfg.vault),
      },
      {
        title: "Settings",
        subtitle: "Vault, Daily Notes & Editor preferences",
        keywords: "settings preferences config vault subvault daily notes vim line numbers editor",
        icon: icons.settings,
        onSelect: () => void this.openSettings(),
      },
    ];
  }

  private openSwitcher(): void {
    if (this.settingsOpen) return;
    if (this.closeQuickSwitcher) {
      this.closeQuickSwitcher();
      this.closeQuickSwitcher = null;
      return;
    }
    const restoreFocus = this.editor.hasFocus();
    this.closeQuickSwitcher = openQuickSwitcher({
      initialFiles: scopeFilesToVault(this.files, this.activeVault),
      vaultPrefix: this.activeVault || undefined,
      actions: this.buildQuickSwitcherActions(),
      onSelect: (path) => {
        void this.openNote(path);
      },
      onCreate: (notePath) => {
        void this.createAndOpenNote(notePath);
      },
      onClose: () => {
        this.closeQuickSwitcher = null;
        if (restoreFocus) {
          this.restoreEditorFocus();
        }
      },
    });
  }

  private handleViewportChange(isMobile: boolean): void {
    if (isMobile) {
      if (this.viewMode === "split") {
        this.viewMode = "edit";
        this.syncViewModeClasses();
      }
      if (this.sidebarOpen && this.infoOpen) {
        this.infoOpen = false;
        this.syncLayoutClasses();
      }
    }
  }

  private openTagSearch(tag: string): void {
    this.sidebarOpen = true;
    this.syncLayoutClasses();
    this.sidebar.focusSearch(tag);
  }

  private toggleSidebar(): void {
    this.sidebarOpen = !this.sidebarOpen;
    if (isMobileViewport() && this.sidebarOpen) {
      this.infoOpen = false;
    }
    this.syncLayoutClasses();
  }

  private toggleInfoDrawer(): void {
    this.infoOpen = !this.infoOpen;
    if (isMobileViewport() && this.infoOpen) {
      this.sidebarOpen = false;
    }
    this.syncLayoutClasses();
  }

  private setViewMode(mode: ViewMode): void {
    this.viewMode = mode;
    try {
      window.localStorage.setItem(STORAGE_VIEW, mode);
    } catch {
      // Ignore
    }
    this.syncViewModeClasses();
    if (this.currentNote && mode !== "edit" && (!isExcalidrawNote(this.currentNote) || this.excalidrawRawMode)) {
      this.preview.render(
        this.currentContent,
        this.currentNote.path,
        this.files,
        this.currentNote.links ?? [],
      );
    }
    if (mode !== "preview") {
      this.editor.focus();
    }
  }

  private cycleViewMode(): void {
    if (isMobileViewport()) {
      this.setViewMode(this.viewMode === "preview" ? "edit" : "preview");
      return;
    }
    const order: ViewMode[] = ["edit", "split", "preview"];
    const next = order[(order.indexOf(this.viewMode) + 1) % order.length];
    this.setViewMode(next);
  }

  private toggleTheme(): void {
    const next = this.theme === "dark" ? "light" : "dark";
    this.applyTheme(next, this.config.accentColor);
    try {
      window.localStorage.setItem(STORAGE_THEME, next);
    } catch {
      // Ignore
    }
    this.syncToolbarControls();
  }

  private handleGlobalKeydown(e: KeyboardEvent): void {
    const mod = e.metaKey || e.ctrlKey;
    if (!mod) return;
    const key = e.key.toLowerCase();

    if ((key === "k" || key === "p") && !e.shiftKey && !e.altKey) {
      e.preventDefault();
      e.stopPropagation();
      this.openSwitcher();
      return;
    }

    if (key === "f" && e.shiftKey && !e.altKey) {
      e.preventDefault();
      e.stopPropagation();
      this.sidebarOpen = true;
      this.syncLayoutClasses();
      this.sidebar.focusSearch();
      return;
    }

    if (key === "b" && e.shiftKey && !e.altKey) {
      e.preventDefault();
      e.stopPropagation();
      this.toggleSidebar();
      return;
    }

    if (key === "d" && e.shiftKey && !e.altKey) {
      e.preventDefault();
      e.stopPropagation();
      void this.handleOpenDailyNote();
      return;
    }

    if (key === "s" && !e.shiftKey && !e.altKey) {
      e.preventDefault();
      e.stopPropagation();
      void this.saveCurrentNote();
      return;
    }

    if (key === "e" && !e.shiftKey && !e.altKey) {
      e.preventDefault();
      e.stopPropagation();
      this.cycleViewMode();
      return;
    }

    if (key === "," && !e.shiftKey && !e.altKey) {
      e.preventDefault();
      e.stopPropagation();
      void this.openSettings();
    }
  }

  private async handlePopState(): Promise<void> {
    const notePath = new URLSearchParams(window.location.search).get("note");
    if (notePath && notePath !== this.currentNote?.path) {
      await this.openNote(notePath, { pushHistory: false });
    }
  }
}

const rootEl = document.getElementById("app");
if (rootEl) {
  const app = new VaultApp(rootEl);
  void app.start();
}
