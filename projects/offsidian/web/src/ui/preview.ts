import { api, assetUrl } from "../api";
import { isImagePath, isPdfPath, renderMarkdown, type LinkResolution } from "../markdown";
import type { FileEntry, NoteLink } from "../types";

export interface PreviewPaneOptions {
  container: HTMLElement;
  onToggleTask: (taskIndex: number) => void;
  onNavigateWikilink: (target: string, heading: string, resolvedPath: string) => void;
  onSelectTag: (tag: string) => void;
}

export class PreviewPane {
  private contentEl: HTMLElement;
  private renderEpoch = 0;
  private currentNotePath = "";
  private embedCache = new Map<string, { title: string; html: string; isExcalidraw: boolean }>();

  constructor(private opts: PreviewPaneOptions) {
    this.contentEl = document.createElement("article");
    this.contentEl.className = "markdown-preview";
    opts.container.innerHTML = "";
    opts.container.appendChild(this.contentEl);

    this.contentEl.addEventListener("change", (e) => {
      const target = e.target as HTMLElement | null;
      if (target instanceof HTMLInputElement && target.matches("input.task-list-item-checkbox")) {
        const idx = Number(target.dataset.taskIndex);
        if (!Number.isNaN(idx)) {
          this.opts.onToggleTask(idx);
        }
      }
    });

    this.contentEl.addEventListener("click", (e) => {
      const target = e.target as HTMLElement | null;
      if (!target) return;

      const link = target.closest<HTMLAnchorElement>("a.internal-link");
      if (link) {
        e.preventDefault();
        this.opts.onNavigateWikilink(
          link.dataset.wikilinkTarget ?? "",
          link.dataset.wikilinkHeading ?? "",
          link.dataset.resolvedPath ?? "",
        );
        return;
      }

      const tagEl = target.closest<HTMLAnchorElement>("a.tag");
      if (tagEl) {
        e.preventDefault();
        const tag = tagEl.dataset.tag;
        if (tag) this.opts.onSelectTag(tag);
        return;
      }

      const embedHeader = target.closest<HTMLElement>(".note-embed-title");
      if (embedHeader) {
        const card = embedHeader.closest<HTMLElement>(".note-embed");
        if (card) {
          this.opts.onNavigateWikilink(
            card.dataset.embedTarget ?? "",
            card.dataset.embedHeading ?? "",
            card.dataset.resolvedPath ?? "",
          );
        }
      }
    });
  }

  invalidateEmbedCache(): void {
    this.embedCache.clear();
  }

  render(
    markdown: string,
    notePath: string,
    knownFiles: FileEntry[],
    noteLinks: NoteLink[],
  ): void {
    this.currentNotePath = notePath;
    const epoch = ++this.renderEpoch;

    if (!markdown.trim()) {
      this.contentEl.innerHTML = '<p class="preview-empty">This note is empty.</p>';
      return;
    }

    const resolveLink = this.buildSyncResolver(notePath, knownFiles, noteLinks);
    this.contentEl.innerHTML = renderMarkdown(markdown, { resolveLink });
    void this.hydrateEmbeds(epoch, notePath, knownFiles);
  }

  scrollToHeading(headingText: string): void {
    const wanted = headingText.trim().toLowerCase();
    if (!wanted) return;
    const headings = this.contentEl.querySelectorAll<HTMLElement>("h1,h2,h3,h4,h5,h6");
    for (const h of Array.from(headings)) {
      const attr = (h.dataset.heading ?? h.textContent ?? "").trim().toLowerCase();
      if (attr === wanted || attr.includes(wanted)) {
        h.scrollIntoView({ behavior: "smooth", block: "start" });
        return;
      }
    }
  }

  private buildSyncResolver(
    currentPath: string,
    files: FileEntry[],
    links: NoteLink[],
  ): (target: string, isEmbed: boolean) => LinkResolution {
    const linkMap = new Map<string, string>();
    for (const l of links) {
      if (l.target && l.resolvedPath) {
        linkMap.set(l.target.toLowerCase(), l.resolvedPath);
      }
    }

    const byPath = new Map<string, string>();
    const byBasename = new Map<string, string>();
    for (const f of files) {
      byPath.set(f.path.toLowerCase(), f.path);
      byPath.set(f.path.replace(/\.md$/i, "").toLowerCase(), f.path);
      const baseKey = f.basename.toLowerCase();
      if (!byBasename.has(baseKey)) {
        byBasename.set(baseKey, f.path);
      }
    }

    const currentDir = currentPath.includes("/")
      ? currentPath.slice(0, currentPath.lastIndexOf("/"))
      : "";

    return (target: string): LinkResolution => {
      const clean = target.trim();
      if (!clean) return { resolved: false };
      const lower = clean.toLowerCase();

      const fromLinks = linkMap.get(lower);
      if (fromLinks) return { resolved: true, path: fromLinks };

      // Exact path or path + .md
      const direct = byPath.get(lower) ?? byPath.get(`${lower}.md`);
      if (direct) return { resolved: true, path: direct };

      // Relative to current folder (or ancestor folders for nested sub-vaults like Projects/)
      if (currentDir) {
        const parts = currentDir.split("/");
        for (let i = parts.length; i >= 1; i--) {
          const prefix = parts.slice(0, i).join("/").toLowerCase();
          const rel = byPath.get(`${prefix}/${lower}`) ?? byPath.get(`${prefix}/${lower}.md`);
          if (rel) return { resolved: true, path: rel };
        }
      }

      // Shortest-path basename match (including foo.excalidraw -> foo.excalidraw.md)
      const byBase = byBasename.get(lower);
      if (byBase) return { resolved: true, path: byBase };

      return { resolved: false };
    };
  }

  private async hydrateEmbeds(
    epoch: number,
    notePath: string,
    knownFiles: FileEntry[],
  ): Promise<void> {
    // 1. Resolve unresolved media embeds (images / PDFs)
    const pendingMedia = Array.from(
      this.contentEl.querySelectorAll<HTMLElement>('[data-needs-resolve="1"]'),
    );
    await Promise.all(
      pendingMedia.map(async (el) => {
        const target = el.dataset.embedTarget;
        if (!target) return;
        try {
          const res = await api.resolve(target, notePath);
          if (epoch !== this.renderEpoch) return;
          if (!res.found || !res.path) {
            el.classList.add("is-unresolved");
            return;
          }
          el.dataset.embedPath = res.path;
          el.removeAttribute("data-needs-resolve");
          const url = assetUrl(res.path);
          if (el.tagName === "A") {
            (el as HTMLAnchorElement).href = url;
          } else {
            const img = el.querySelector("img");
            if (img) img.src = url;
          }
        } catch {
          if (epoch === this.renderEpoch) el.classList.add("is-unresolved");
        }
      }),
    );

    // 2. Hydrate inline note embeds (![[other-note]] or ![[Drawing.excalidraw]])
    const noteEmbeds = Array.from(this.contentEl.querySelectorAll<HTMLElement>(".note-embed"));
    await Promise.all(
      noteEmbeds.map(async (card) => {
        const target = card.dataset.embedTarget ?? "";
        let resolvedPath = card.dataset.resolvedPath ?? "";
        const body = card.querySelector<HTMLElement>(".note-embed-body");
        if (!body) return;

        try {
          if (!resolvedPath && target) {
            const res = await api.resolve(target, notePath);
            if (epoch !== this.renderEpoch) return;
            if (res.found && res.path) {
              resolvedPath = res.path;
              card.dataset.resolvedPath = resolvedPath;
              card.classList.remove("is-unresolved");
            }
          }

          if (!resolvedPath) {
            body.textContent = "Embedded note not found.";
            return;
          }

          // If target resolved to an exported image (e.g. .excalidraw.png), display it cleanly
          if (isImagePath(resolvedPath)) {
            const img = document.createElement("img");
            img.src = assetUrl(resolvedPath);
            img.alt = target;
            img.loading = "lazy";
            body.innerHTML = "";
            body.appendChild(img);
            return;
          }

          if (isPdfPath(resolvedPath)) {
            const a = document.createElement("a");
            a.href = assetUrl(resolvedPath);
            a.target = "_blank";
            a.rel = "noopener noreferrer";
            a.textContent = `Open PDF: ${resolvedPath}`;
            body.innerHTML = "";
            body.appendChild(a);
            return;
          }

          // Prevent self-embed loops
          if (resolvedPath === this.currentNotePath) {
            body.textContent = "Cannot embed the current note inside itself.";
            return;
          }

          const cached = this.embedCache.get(resolvedPath);
          if (cached) {
            if (epoch !== this.renderEpoch) return;
            if (cached.isExcalidraw) {
              body.innerHTML =
                '<p class="embed-muted">Excalidraw drawing — click title to open.</p>';
            } else {
              body.innerHTML = cached.html;
            }
            return;
          }

          body.textContent = "Loading…";
          const embeddedNote = await api.getNote(resolvedPath);
          if (epoch !== this.renderEpoch) return;

          const isDrawing =
            embeddedNote.isExcalidraw ||
            resolvedPath.endsWith(".excalidraw.md") ||
            Boolean(embeddedNote.frontmatter?.["excalidraw-plugin"]);

          if (isDrawing) {
            this.embedCache.set(resolvedPath, {
              title: embeddedNote.name,
              html: "",
              isExcalidraw: true,
            });
            body.innerHTML = '<p class="embed-muted">Excalidraw drawing — click title to open.</p>';
            return;
          }

          const resolveNested = this.buildSyncResolver(
            resolvedPath,
            knownFiles,
            embeddedNote.links ?? [],
          );
          const html = renderMarkdown(embeddedNote.content, { resolveLink: resolveNested });
          this.embedCache.set(resolvedPath, {
            title: embeddedNote.name,
            html,
            isExcalidraw: false,
          });
          body.innerHTML = html || '<p class="embed-muted">Empty note.</p>';
        } catch {
          if (epoch === this.renderEpoch) {
            body.textContent = "Could not load embedded note.";
          }
        }
      }),
    );
  }
}
