import { api } from "../api";
import {
  combineDailyNotePath,
  previewDailyNotePath,
  scopeFilesToVault,
  splitDailyNotePath,
} from "../daily";
import { icons } from "../icons";
import type { DailyNoteConfig, FileEntry } from "../types";

export interface QuickSwitcherAction {
  title: string;
  subtitle?: string;
  keywords: string;
  icon?: string;
  onSelect: () => void;
}

export interface QuickSwitcherOptions {
  initialFiles: FileEntry[];
  vaultPrefix?: string;
  actions?: QuickSwitcherAction[];
  onSelect: (path: string) => void;
  onCreate: (notePath: string) => void;
  onClose?: () => void;
}

interface SwitcherItem {
  kind: "open" | "create" | "action";
  title: string;
  subtitle: string;
  path: string;
  icon?: string;
  onAction?: () => void;
  aliases?: string[];
}

/**
 * Keeps fixed modals framed inside the visible viewport when a mobile virtual keyboard opens.
 */
function bindVisualViewport(backdrop: HTMLElement): () => void {
  const vv = window.visualViewport;
  if (!vv) return () => {};

  const sync = () => {
    backdrop.style.top = `${Math.max(0, vv.offsetTop)}px`;
    backdrop.style.height = `${vv.height}px`;
    backdrop.style.bottom = "auto";
  };

  sync();
  vv.addEventListener("resize", sync);
  vv.addEventListener("scroll", sync);
  return () => {
    vv.removeEventListener("resize", sync);
    vv.removeEventListener("scroll", sync);
  };
}

function normalizeNewNotePath(raw: string): string {
  const cleaned = raw.trim().replace(/^\/+/, "");
  if (!cleaned) return "";
  return cleaned.toLowerCase().endsWith(".md") ? cleaned : `${cleaned}.md`;
}

function fuzzyMatches(haystack: string, query: string): boolean {
  if (haystack.includes(query)) return true;
  let qi = 0;
  for (let i = 0; i < haystack.length && qi < query.length; i++) {
    if (haystack[i] === query[qi]) qi++;
  }
  return qi === query.length;
}

export function openQuickSwitcher(opts: QuickSwitcherOptions): () => void {
  const backdrop = document.createElement("div");
  backdrop.className = "modal-backdrop";

  const dialog = document.createElement("div");
  dialog.className = "modal quick-switcher";
  dialog.setAttribute("role", "dialog");
  dialog.setAttribute("aria-modal", "true");
  dialog.setAttribute("aria-label", "Quick Switcher");

  const inputWrap = document.createElement("div");
  inputWrap.className = "qs-input-wrap";
  inputWrap.innerHTML = `<span class="qs-icon">${icons.search}</span>`;

  const input = document.createElement("input");
  input.type = "text";
  input.className = "qs-input";
  input.placeholder = "Jump to note or type a name to create…";
  input.autocomplete = "off";
  input.autocapitalize = "off";
  input.spellcheck = false;
  input.setAttribute("enterkeyhint", "go");

  const closeBtn = document.createElement("button");
  closeBtn.type = "button";
  closeBtn.className = "icon-btn qs-close-btn";
  closeBtn.title = "Close (Esc)";
  closeBtn.setAttribute("aria-label", "Close search");
  closeBtn.innerHTML = icons.close;

  inputWrap.append(input, closeBtn);

  const list = document.createElement("div");
  list.className = "qs-list";

  const footer = document.createElement("div");
  footer.className = "qs-footer";
  footer.innerHTML =
    '<span><kbd>↑↓</kbd> navigate</span><span><kbd>Enter</kbd> open</span><span><kbd>Esc</kbd> close</span>';

  dialog.append(inputWrap, list, footer);
  backdrop.appendChild(dialog);
  document.body.appendChild(backdrop);

  const unbindViewport = bindVisualViewport(backdrop);

  const scopeFiles = (list: FileEntry[]): FileEntry[] =>
    opts.vaultPrefix ? scopeFilesToVault(list, opts.vaultPrefix) : list;

  let files = scopeFiles(opts.initialFiles);
  let items: SwitcherItem[] = [];
  let selectedIdx = 0;
  let fetchSeq = 0;
  let closed = false;

  const close = () => {
    if (closed) return;
    closed = true;
    unbindViewport();
    window.removeEventListener("keydown", onKeydown, true);
    backdrop.remove();
    opts.onClose?.();
  };

  closeBtn.addEventListener("click", close);

  const buildItems = (
    query: string,
    sourceFiles: FileEntry[],
    prefiltered = false,
  ): SwitcherItem[] => {
    const q = query.trim();
    const qLower = q.toLowerCase();
    const actionItems: SwitcherItem[] = [];

    if (qLower && opts.actions && opts.actions.length > 0) {
      for (const act of opts.actions) {
        const hay = `${act.title} ${act.subtitle ?? ""} ${act.keywords}`.toLowerCase();
        if (fuzzyMatches(hay, qLower)) {
          actionItems.push({
            kind: "action",
            title: act.title,
            subtitle: act.subtitle ?? "",
            path: "",
            icon: act.icon,
            onAction: act.onSelect,
          });
        }
      }
    }

    const matched: SwitcherItem[] = [];

    for (const f of sourceFiles) {
      if (qLower && !prefiltered) {
        const hay = [f.basename, f.path, ...(f.aliases ?? [])].join(" ").toLowerCase();
        if (!fuzzyMatches(hay, qLower)) continue;
      }
      const folder = f.path.includes("/") ? f.path.slice(0, f.path.lastIndexOf("/")) : "";
      matched.push({
        kind: "open",
        title: f.basename,
        subtitle: folder,
        path: f.path,
        aliases: f.aliases,
      });
    }

    const result = [...actionItems, ...matched.slice(0, 40)];
    if (q) {
      let targetPath = normalizeNewNotePath(q);
      if (targetPath && opts.vaultPrefix && !targetPath.startsWith(`${opts.vaultPrefix}/`)) {
        targetPath = `${opts.vaultPrefix}/${targetPath}`;
      }
      const exactExists = sourceFiles.some(
        (f) => f.path.toLowerCase() === targetPath.toLowerCase() || f.basename.toLowerCase() === qLower,
      );
      if (!exactExists && targetPath) {
        result.push({
          kind: "create",
          title: `Create "${targetPath}"`,
          subtitle: "New note",
          path: targetPath,
        });
      }
    }
    return result;
  };

  const renderList = () => {
    list.innerHTML = "";
    if (items.length === 0) {
      const empty = document.createElement("div");
      empty.className = "qs-empty";
      empty.textContent = "No matching notes.";
      list.appendChild(empty);
      return;
    }

    selectedIdx = Math.max(0, Math.min(selectedIdx, items.length - 1));
    items.forEach((item, idx) => {
      const row = document.createElement("button");
      row.type = "button";
      row.className = `qs-item${idx === selectedIdx ? " is-selected" : ""}${item.kind === "create" ? " is-create" : ""}${item.kind === "action" ? " is-action" : ""}`;

      const iconSpan = document.createElement("span");
      iconSpan.className = "qs-item-icon";
      iconSpan.innerHTML =
        item.kind === "action"
          ? (item.icon ?? icons.command)
          : item.kind === "create"
            ? icons.plus
            : icons.file;

      const textWrap = document.createElement("span");
      textWrap.className = "qs-item-text";

      const titleEl = document.createElement("span");
      titleEl.className = "qs-item-title";
      titleEl.textContent = item.title;
      textWrap.appendChild(titleEl);

      if (item.subtitle) {
        const subEl = document.createElement("span");
        subEl.className = "qs-item-sub";
        subEl.textContent = item.subtitle;
        textWrap.appendChild(subEl);
      }

      row.append(iconSpan, textWrap);
      row.addEventListener("mouseenter", () => {
        selectedIdx = idx;
        updateSelectionHighlight(false);
      });
      row.addEventListener("click", () => activate(item));
      list.appendChild(row);
    });
  };

  const updateSelectionHighlight = (scroll = true) => {
    const children = list.querySelectorAll(".qs-item");
    children.forEach((el, idx) => {
      el.classList.toggle("is-selected", idx === selectedIdx);
      if (scroll && idx === selectedIdx) {
        el.scrollIntoView({ block: "nearest" });
      }
    });
  };

  const activate = (item: SwitcherItem) => {
    close();
    if (item.kind === "action" && item.onAction) {
      item.onAction();
    } else if (item.kind === "create") {
      opts.onCreate(item.path);
    } else {
      opts.onSelect(item.path);
    }
  };

  const refreshFromServer = async (query: string) => {
    const seq = ++fetchSeq;
    try {
      const res = await api.listFiles(query);
      if (closed || seq !== fetchSeq) return;
      const serverFiles = scopeFiles(res.files ?? []);
      if (!query) files = serverFiles;
      items = buildItems(query, serverFiles, Boolean(query));
      selectedIdx = 0;
      renderList();
    } catch {
      // Keep client-side filtered results on transient error
    }
  };

  let debounceTimer: number | null = null;
  input.addEventListener("input", () => {
    const q = input.value;
    items = buildItems(q, files);
    selectedIdx = 0;
    renderList();

    if (debounceTimer !== null) window.clearTimeout(debounceTimer);
    debounceTimer = window.setTimeout(() => void refreshFromServer(q.trim()), 120);
  });

  const onKeydown = (e: KeyboardEvent) => {
    if (e.key === "Escape") {
      e.preventDefault();
      e.stopPropagation();
      close();
    } else if (e.key === "ArrowDown") {
      e.preventDefault();
      if (items.length > 0) {
        selectedIdx = (selectedIdx + 1) % items.length;
        updateSelectionHighlight();
      }
    } else if (e.key === "ArrowUp") {
      e.preventDefault();
      if (items.length > 0) {
        selectedIdx = (selectedIdx - 1 + items.length) % items.length;
        updateSelectionHighlight();
      }
    } else if (e.key === "Enter") {
      e.preventDefault();
      e.stopPropagation();
      const target = items[selectedIdx];
      if (target) activate(target);
    }
  };

  backdrop.addEventListener("mousedown", (e) => {
    if (e.target === backdrop) {
      e.preventDefault();
      close();
    }
  });
  window.addEventListener("keydown", onKeydown, true);

  items = buildItems("", files);
  renderList();
  input.focus();
  void refreshFromServer("");

  return close;
}

export interface PromptDialogOptions {
  title: string;
  label: string;
  initialValue?: string;
  placeholder?: string;
  confirmText?: string;
  checkboxLabel?: string;
  checkboxDefault?: boolean;
}

export interface PromptDialogResult {
  value: string;
  checked: boolean;
}

export function openPromptDialog(opts: PromptDialogOptions): Promise<PromptDialogResult | null> {
  return new Promise((resolve) => {
    const backdrop = document.createElement("div");
    backdrop.className = "modal-backdrop";

    const dialog = document.createElement("div");
    dialog.className = "modal dialog-modal";
    dialog.setAttribute("role", "dialog");
    dialog.setAttribute("aria-modal", "true");

    const title = document.createElement("h3");
    title.className = "dialog-title";
    title.textContent = opts.title;

    const form = document.createElement("form");
    form.className = "dialog-form";

    const label = document.createElement("label");
    label.className = "dialog-label";
    label.textContent = opts.label;

    const input = document.createElement("input");
    input.type = "text";
    input.className = "input";
    input.value = opts.initialValue ?? "";
    input.placeholder = opts.placeholder ?? "";
    input.required = true;

    form.append(label, input);

    let checkbox: HTMLInputElement | null = null;
    if (opts.checkboxLabel) {
      const checkWrap = document.createElement("label");
      checkWrap.className = "dialog-checkbox";
      checkbox = document.createElement("input");
      checkbox.type = "checkbox";
      checkbox.checked = opts.checkboxDefault ?? true;
      const span = document.createElement("span");
      span.textContent = opts.checkboxLabel;
      checkWrap.append(checkbox, span);
      form.appendChild(checkWrap);
    }

    const actions = document.createElement("div");
    actions.className = "dialog-actions";

    const cancelBtn = document.createElement("button");
    cancelBtn.type = "button";
    cancelBtn.className = "btn btn-secondary";
    cancelBtn.textContent = "Cancel";

    const okBtn = document.createElement("button");
    okBtn.type = "submit";
    okBtn.className = "btn btn-primary";
    okBtn.textContent = opts.confirmText ?? "Confirm";

    actions.append(cancelBtn, okBtn);
    form.appendChild(actions);
    dialog.append(title, form);
    backdrop.appendChild(dialog);
    document.body.appendChild(backdrop);

    const unbindViewport = bindVisualViewport(backdrop);

    const finish = (res: PromptDialogResult | null) => {
      unbindViewport();
      window.removeEventListener("keydown", onKey, true);
      backdrop.remove();
      resolve(res);
    };

    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        e.preventDefault();
        finish(null);
      }
    };

    cancelBtn.addEventListener("click", () => finish(null));
    backdrop.addEventListener("mousedown", (e) => {
      if (e.target === backdrop) finish(null);
    });
    form.addEventListener("submit", (e) => {
      e.preventDefault();
      const val = input.value.trim();
      if (!val) return;
      finish({ value: val, checked: checkbox ? checkbox.checked : true });
    });

    window.addEventListener("keydown", onKey, true);
    input.focus();
    input.select();
  });
}

export function openConfirmDialog(opts: {
  title: string;
  message: string;
  confirmText?: string;
  danger?: boolean;
}): Promise<boolean> {
  return new Promise((resolve) => {
    const backdrop = document.createElement("div");
    backdrop.className = "modal-backdrop";

    const dialog = document.createElement("div");
    dialog.className = "modal dialog-modal";
    dialog.setAttribute("role", "dialog");
    dialog.setAttribute("aria-modal", "true");

    const title = document.createElement("h3");
    title.className = "dialog-title";
    title.textContent = opts.title;

    const msg = document.createElement("p");
    msg.className = "dialog-message";
    msg.textContent = opts.message;

    const actions = document.createElement("div");
    actions.className = "dialog-actions";

    const cancelBtn = document.createElement("button");
    cancelBtn.type = "button";
    cancelBtn.className = "btn btn-secondary";
    cancelBtn.textContent = "Cancel";

    const okBtn = document.createElement("button");
    okBtn.type = "button";
    okBtn.className = `btn ${opts.danger ? "btn-danger" : "btn-primary"}`;
    okBtn.textContent = opts.confirmText ?? "Confirm";

    actions.append(cancelBtn, okBtn);
    dialog.append(title, msg, actions);
    backdrop.appendChild(dialog);
    document.body.appendChild(backdrop);

    const unbindViewport = bindVisualViewport(backdrop);

    const finish = (val: boolean) => {
      unbindViewport();
      window.removeEventListener("keydown", onKey, true);
      backdrop.remove();
      resolve(val);
    };

    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        e.preventDefault();
        finish(false);
      } else if (e.key === "Enter") {
        e.preventDefault();
        finish(true);
      }
    };

    cancelBtn.addEventListener("click", () => finish(false));
    okBtn.addEventListener("click", () => finish(true));
    backdrop.addEventListener("mousedown", (e) => {
      if (e.target === backdrop) finish(false);
    });

    window.addEventListener("keydown", onKey, true);
    okBtn.focus();
  });
}

export interface ChoiceItem {
  id: string;
  title: string;
  subtitle?: string;
  icon?: string;
}

export function openChoiceDialog(opts: {
  title: string;
  subtitle?: string;
  items: ChoiceItem[];
}): Promise<string | null> {
  return new Promise((resolve) => {
    const backdrop = document.createElement("div");
    backdrop.className = "modal-backdrop";

    const dialog = document.createElement("div");
    dialog.className = "modal choice-modal";
    dialog.setAttribute("role", "dialog");
    dialog.setAttribute("aria-modal", "true");
    dialog.setAttribute("aria-label", opts.title);

    const head = document.createElement("div");
    head.className = "choice-header";

    const headText = document.createElement("div");
    headText.className = "choice-header-text";

    const title = document.createElement("h3");
    title.className = "choice-title";
    title.textContent = opts.title;
    headText.appendChild(title);

    if (opts.subtitle) {
      const sub = document.createElement("p");
      sub.className = "choice-subtitle";
      sub.textContent = opts.subtitle;
      headText.appendChild(sub);
    }

    const closeBtn = document.createElement("button");
    closeBtn.type = "button";
    closeBtn.className = "icon-btn";
    closeBtn.title = "Close (Esc)";
    closeBtn.setAttribute("aria-label", "Close");
    closeBtn.innerHTML = icons.close;

    head.append(headText, closeBtn);

    const list = document.createElement("div");
    list.className = "qs-list";

    let selectedIdx = 0;
    const rows: HTMLButtonElement[] = [];

    const unbindViewport = bindVisualViewport(backdrop);

    const finish = (id: string | null) => {
      unbindViewport();
      window.removeEventListener("keydown", onKey, true);
      backdrop.remove();
      resolve(id);
    };

    const syncHighlight = () => {
      rows.forEach((row, idx) => {
        row.classList.toggle("is-selected", idx === selectedIdx);
      });
    };

    opts.items.forEach((item, idx) => {
      const row = document.createElement("button");
      row.type = "button";
      row.className = `qs-item${idx === 0 ? " is-selected" : ""}`;

      const iconSpan = document.createElement("span");
      iconSpan.className = "qs-item-icon";
      iconSpan.innerHTML = item.icon ?? icons.calendar;

      const textWrap = document.createElement("span");
      textWrap.className = "qs-item-text";

      const titleEl = document.createElement("span");
      titleEl.className = "qs-item-title";
      titleEl.textContent = item.title;
      textWrap.appendChild(titleEl);

      if (item.subtitle) {
        const subEl = document.createElement("span");
        subEl.className = "qs-item-sub";
        subEl.textContent = item.subtitle;
        textWrap.appendChild(subEl);
      }

      row.append(iconSpan, textWrap);
      row.addEventListener("mouseenter", () => {
        selectedIdx = idx;
        syncHighlight();
      });
      row.addEventListener("click", () => finish(item.id));
      rows.push(row);
      list.appendChild(row);
    });

    dialog.append(head, list);
    backdrop.appendChild(dialog);
    document.body.appendChild(backdrop);

    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        e.preventDefault();
        e.stopPropagation();
        finish(null);
      } else if (e.key === "ArrowDown" && rows.length > 0) {
        e.preventDefault();
        selectedIdx = (selectedIdx + 1) % rows.length;
        syncHighlight();
      } else if (e.key === "ArrowUp" && rows.length > 0) {
        e.preventDefault();
        selectedIdx = (selectedIdx - 1 + rows.length) % rows.length;
        syncHighlight();
      } else if (e.key === "Enter" && opts.items[selectedIdx]) {
        e.preventDefault();
        finish(opts.items[selectedIdx].id);
      }
    };

    closeBtn.addEventListener("click", () => finish(null));
    backdrop.addEventListener("mousedown", (e) => {
      if (e.target === backdrop) finish(null);
    });
    window.addEventListener("keydown", onKey, true);
    rows[0]?.focus();
  });
}

export interface SettingsSavePayload {
  activeVault: string;
  folder: string;
  format: string;
  template: string;
  vimMode: boolean;
  showLineNumber: boolean;
}

export interface SettingsDialogOptions {
  configs: DailyNoteConfig[];
  activeVault: string;
  vimMode: boolean;
  showLineNumber: boolean;
  hideVimOption?: boolean;
  onSave: (payload: SettingsSavePayload) => Promise<void>;
}

export function openSettingsDialog(opts: SettingsDialogOptions): Promise<boolean> {
  return new Promise((resolve) => {
    const backdrop = document.createElement("div");
    backdrop.className = "modal-backdrop";

    const dialog = document.createElement("div");
    dialog.className = "modal dialog-modal settings-modal";
    dialog.setAttribute("role", "dialog");
    dialog.setAttribute("aria-modal", "true");
    dialog.setAttribute("aria-label", "Settings");

    const head = document.createElement("div");
    head.className = "settings-header";

    const title = document.createElement("h3");
    title.className = "dialog-title";
    title.textContent = "Settings";

    const closeBtn = document.createElement("button");
    closeBtn.type = "button";
    closeBtn.className = "icon-btn";
    closeBtn.title = "Close (Esc)";
    closeBtn.setAttribute("aria-label", "Close settings");
    closeBtn.innerHTML = icons.close;

    head.append(title, closeBtn);

    const form = document.createElement("form");
    form.className = "dialog-form settings-form";

    // Active Vault selector
    const vaultLabel = document.createElement("label");
    vaultLabel.className = "dialog-label";
    vaultLabel.textContent = "Active vault";

    const vaultSelect = document.createElement("select");
    vaultSelect.className = "input";
    vaultSelect.name = "activeVault";
    for (const cfg of opts.configs) {
      const option = document.createElement("option");
      option.value = cfg.vault;
      option.textContent = cfg.vault === "" ? `${cfg.label} (root)` : cfg.label;
      vaultSelect.appendChild(option);
    }
    vaultSelect.value = opts.configs.some((c) => c.vault === opts.activeVault)
      ? opts.activeVault
      : (opts.configs[0]?.vault ?? "");

    const vaultHint = document.createElement("p");
    vaultHint.className = "settings-hint";
    vaultHint.textContent = "Scopes the file tree, Quick Switcher, and Today's Daily Note target.";

    // Daily Notes section
    const dailyHeading = document.createElement("div");
    dailyHeading.className = "settings-section-title";

    const pathLabel = document.createElement("label");
    pathLabel.className = "dialog-label";
    pathLabel.textContent = "Daily note path";
    const pathInput = document.createElement("input");
    pathInput.type = "text";
    pathInput.className = "input";
    pathInput.name = "dailyPath";
    pathInput.placeholder = "e.g. Daily/YYYY/MM/YYYY-MM-DD-dddd";
    pathInput.autocomplete = "off";

    const pathHint = document.createElement("p");
    pathHint.className = "settings-hint";
    pathHint.textContent =
      "Relative to the active vault. Tokens: YYYY, MM, DD, dddd (e.g. Daily/YYYY/MM/YYYY-MM-DD-dddd or YYYY/MM/YYYY-MM-DD).";

    const templateLabel = document.createElement("label");
    templateLabel.className = "dialog-label";
    templateLabel.textContent = "Template note (optional)";
    const templateInput = document.createElement("input");
    templateInput.type = "text";
    templateInput.className = "input";
    templateInput.name = "template";
    templateInput.placeholder = "e.g. Templates/Daily";
    templateInput.autocomplete = "off";

    const previewBox = document.createElement("div");
    previewBox.className = "settings-preview";
    const previewLabel = document.createElement("span");
    previewLabel.className = "settings-preview-label";
    previewLabel.textContent = "Today's note:";
    const previewPath = document.createElement("code");
    previewPath.className = "settings-preview-path";
    previewBox.append(previewLabel, previewPath);

    // Editor section
    const editorHeading = document.createElement("div");
    editorHeading.className = "settings-section-title";
    editorHeading.textContent = "Editor";

    const createToggleRow = (
      name: string,
      labelText: string,
      hintText: string,
      checked: boolean,
    ): { row: HTMLLabelElement; input: HTMLInputElement } => {
      const row = document.createElement("label");
      row.className = "settings-toggle";

      const textWrap = document.createElement("span");
      textWrap.className = "settings-toggle-text";
      const labelEl = document.createElement("span");
      labelEl.className = "settings-toggle-label";
      labelEl.textContent = labelText;
      const hintEl = document.createElement("span");
      hintEl.className = "settings-toggle-hint";
      hintEl.textContent = hintText;
      textWrap.append(labelEl, hintEl);

      const input = document.createElement("input");
      input.type = "checkbox";
      input.setAttribute("role", "switch");
      input.className = "toggle-switch";
      input.name = name;
      input.checked = checked;

      row.append(textWrap, input);
      return { row, input };
    };

    const vimToggle = createToggleRow(
      "vimMode",
      "Vim keybindings",
      "Use modal Vim editing inside the markdown editor.",
      opts.vimMode,
    );
    const lineNumToggle = createToggleRow(
      "showLineNumber",
      "Line numbers",
      "Display line numbers in the editor gutter.",
      opts.showLineNumber,
    );

    const errorEl = document.createElement("div");
    errorEl.className = "settings-error is-hidden";
    errorEl.setAttribute("role", "alert");

    const actions = document.createElement("div");
    actions.className = "dialog-actions";

    const cancelBtn = document.createElement("button");
    cancelBtn.type = "button";
    cancelBtn.className = "btn btn-secondary";
    cancelBtn.textContent = "Cancel";

    const saveBtn = document.createElement("button");
    saveBtn.type = "submit";
    saveBtn.className = "btn btn-primary";
    saveBtn.textContent = "Save";

    actions.append(cancelBtn, saveBtn);
    form.append(
      vaultLabel,
      vaultSelect,
      vaultHint,
      dailyHeading,
      pathLabel,
      pathInput,
      pathHint,
      templateLabel,
      templateInput,
      previewBox,
      editorHeading,
      ...(opts.hideVimOption ? [] : [vimToggle.row]),
      lineNumToggle.row,
      errorEl,
      actions,
    );
    dialog.append(head, form);
    backdrop.appendChild(dialog);
    document.body.appendChild(backdrop);

    const now = new Date();
    const getSelectedConfig = (): DailyNoteConfig =>
      opts.configs.find((c) => c.vault === vaultSelect.value) ?? {
        vault: vaultSelect.value,
        label: vaultSelect.value || "vault",
        enabled: true,
        folder: "",
        format: "YYYY-MM-DD",
        template: "",
        hasCustomConfig: false,
      };

    const updatePreview = () => {
      const base = getSelectedConfig();
      const { folder, format } = splitDailyNotePath(pathInput.value);
      const draft: DailyNoteConfig = {
        ...base,
        folder,
        format,
        template: templateInput.value.trim().replace(/^\/+/, ""),
      };
      previewPath.textContent = previewDailyNotePath(draft, now);
    };

    const loadVaultFields = () => {
      const cfg = getSelectedConfig();
      dailyHeading.textContent = `Daily Notes (${cfg.label})`;
      pathInput.value = combineDailyNotePath(cfg);
      templateInput.value = cfg.template;
      errorEl.textContent = "";
      errorEl.classList.add("is-hidden");
      updatePreview();
    };

    vaultSelect.addEventListener("change", loadVaultFields);
    pathInput.addEventListener("input", updatePreview);
    templateInput.addEventListener("input", updatePreview);
    loadVaultFields();

    const unbindViewport = bindVisualViewport(backdrop);
    let saving = false;

    const finish = (saved: boolean) => {
      unbindViewport();
      window.removeEventListener("keydown", onKey, true);
      backdrop.remove();
      resolve(saved);
    };

    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape" && !saving) {
        e.preventDefault();
        e.stopPropagation();
        finish(false);
      }
    };

    closeBtn.addEventListener("click", () => {
      if (!saving) finish(false);
    });
    cancelBtn.addEventListener("click", () => {
      if (!saving) finish(false);
    });
    backdrop.addEventListener("mousedown", (e) => {
      if (e.target === backdrop && !saving) {
        e.preventDefault();
        finish(false);
      }
    });

    form.addEventListener("submit", async (e) => {
      e.preventDefault();
      if (saving) return;
      saving = true;
      saveBtn.disabled = true;
      saveBtn.textContent = "Saving…";
      errorEl.textContent = "";
      errorEl.classList.add("is-hidden");

      const { folder, format } = splitDailyNotePath(pathInput.value);
      try {
        await opts.onSave({
          activeVault: vaultSelect.value,
          folder,
          format,
          template: templateInput.value.trim(),
          vimMode: opts.hideVimOption ? opts.vimMode : vimToggle.input.checked,
          showLineNumber: lineNumToggle.input.checked,
        });
        finish(true);
      } catch (err) {
        saving = false;
        saveBtn.disabled = false;
        saveBtn.textContent = "Save";
        errorEl.textContent = err instanceof Error ? err.message : "Failed to save settings";
        errorEl.classList.remove("is-hidden");
      }
    });

    window.addEventListener("keydown", onKey, true);
    vaultSelect.focus();
  });
}
