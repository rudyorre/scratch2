import { icons } from "../icons";
import type { NoteResponse } from "../types";

export interface InfoDrawerCallbacks {
  onJumpToHeading: (line: number, headingText: string) => void;
  onOpenNote: (path: string, line?: number) => void;
  onNavigateWikilink: (target: string, heading: string, resolvedPath: string) => void;
  onSelectTag: (tag: string) => void;
  onClose: () => void;
}

export class InfoDrawer {
  private bodyEl: HTMLElement;

  constructor(
    private root: HTMLElement,
    private cb: InfoDrawerCallbacks,
  ) {
    this.root.innerHTML = "";

    const header = document.createElement("div");
    header.className = "info-header";

    const title = document.createElement("span");
    title.className = "info-header-title";
    title.textContent = "Note Info";

    const closeBtn = document.createElement("button");
    closeBtn.type = "button";
    closeBtn.className = "icon-btn";
    closeBtn.title = "Close info drawer";
    closeBtn.setAttribute("aria-label", "Close info drawer");
    closeBtn.innerHTML = icons.close;
    closeBtn.addEventListener("click", () => this.cb.onClose());

    header.append(title, closeBtn);

    this.bodyEl = document.createElement("div");
    this.bodyEl.className = "info-body";

    this.root.append(header, this.bodyEl);
    this.render(null);
  }

  render(note: NoteResponse | null): void {
    this.bodyEl.innerHTML = "";
    if (!note) {
      this.bodyEl.innerHTML = '<div class="sidebar-empty">Open a note to view properties, outline, and links.</div>';
      return;
    }

    const frontmatterEntries = Object.entries(note.frontmatter ?? {});
    const headings = note.headings ?? [];
    const backlinks = note.backlinks ?? [];
    const links = note.links ?? [];
    const tags = note.tags ?? [];

    // 1. Frontmatter Properties
    const propsSection = this.makeSection("Properties", frontmatterEntries.length);
    if (frontmatterEntries.length === 0) {
      propsSection.body.innerHTML = '<div class="info-empty">No frontmatter properties</div>';
    } else {
      const table = document.createElement("dl");
      table.className = "props-table";
      for (const [key, val] of frontmatterEntries) {
        const dt = document.createElement("dt");
        dt.textContent = key;
        const dd = document.createElement("dd");
        this.renderPropValue(dd, key, val);
        table.append(dt, dd);
      }
      propsSection.body.appendChild(table);
    }
    this.bodyEl.appendChild(propsSection.el);

    // Optional inline/note tags summary if tags exist
    if (tags.length > 0) {
      const tagsSection = this.makeSection("Tags", tags.length);
      const wrap = document.createElement("div");
      wrap.className = "info-tag-chips";
      for (const tag of tags) {
        const btn = document.createElement("button");
        btn.type = "button";
        btn.className = "tag-chip";
        btn.textContent = `#${tag}`;
        btn.addEventListener("click", () => this.cb.onSelectTag(tag));
        wrap.appendChild(btn);
      }
      tagsSection.body.appendChild(wrap);
      this.bodyEl.appendChild(tagsSection.el);
    }

    // 2. Outline
    const outlineSection = this.makeSection("Outline", headings.length);
    if (headings.length === 0) {
      outlineSection.body.innerHTML = '<div class="info-empty">No headings</div>';
    } else {
      const list = document.createElement("div");
      list.className = "outline-list";
      for (const h of headings) {
        const btn = document.createElement("button");
        btn.type = "button";
        btn.className = "outline-item";
        btn.style.paddingLeft = `${8 + Math.max(0, h.level - 1) * 12}px`;
        btn.textContent = h.text;
        btn.title = `Line ${h.line}`;
        btn.addEventListener("click", () => this.cb.onJumpToHeading(h.line, h.text));
        list.appendChild(btn);
      }
      outlineSection.body.appendChild(list);
    }
    this.bodyEl.appendChild(outlineSection.el);

    // 3. Backlinks
    const backlinksSection = this.makeSection("Backlinks", backlinks.length);
    if (backlinks.length === 0) {
      backlinksSection.body.innerHTML = '<div class="info-empty">No linked mentions</div>';
    } else {
      const list = document.createElement("div");
      list.className = "link-list";
      for (const bl of backlinks) {
        const card = document.createElement("button");
        card.type = "button";
        card.className = "backlink-item";
        card.addEventListener("click", () => this.cb.onOpenNote(bl.path, bl.line));

        const top = document.createElement("div");
        top.className = "backlink-head";

        const nameEl = document.createElement("span");
        nameEl.className = "backlink-name";
        nameEl.textContent = bl.name.replace(/\.md$/i, "");

        const lineEl = document.createElement("span");
        lineEl.className = "backlink-line";
        lineEl.textContent = `L${bl.line}`;

        top.append(nameEl, lineEl);

        const ctx = document.createElement("div");
        ctx.className = "backlink-context";
        ctx.textContent = bl.context;

        card.append(top, ctx);
        list.appendChild(card);
      }
      backlinksSection.body.appendChild(list);
    }
    this.bodyEl.appendChild(backlinksSection.el);

    // 4. Outgoing links
    const outgoingSection = this.makeSection("Outgoing Links", links.length);
    if (links.length === 0) {
      outgoingSection.body.innerHTML = '<div class="info-empty">No outgoing links</div>';
    } else {
      const list = document.createElement("div");
      list.className = "link-list";
      for (const l of links) {
        const btn = document.createElement("button");
        btn.type = "button";
        btn.className = `outgoing-item${l.resolvedPath ? "" : " is-unresolved"}`;
        btn.title = l.resolvedPath || `Unresolved: ${l.target}`;
        btn.addEventListener("click", () =>
          this.cb.onNavigateWikilink(l.target, l.heading, l.resolvedPath),
        );

        const dot = document.createElement("span");
        dot.className = "outgoing-dot";

        const label = document.createElement("span");
        label.className = "outgoing-label";
        const display = l.alias || l.target || l.heading;
        label.textContent = l.embed ? `! ${display}` : display;

        btn.append(dot, label);
        list.appendChild(btn);
      }
      outgoingSection.body.appendChild(list);
    }
    this.bodyEl.appendChild(outgoingSection.el);
  }

  private makeSection(title: string, count: number): { el: HTMLElement; body: HTMLElement } {
    const el = document.createElement("section");
    el.className = "info-section";

    const head = document.createElement("div");
    head.className = "info-section-head";

    const titleEl = document.createElement("h3");
    titleEl.textContent = title;

    const badge = document.createElement("span");
    badge.className = "info-count";
    badge.textContent = String(count);

    head.append(titleEl, badge);

    const body = document.createElement("div");
    body.className = "info-section-body";

    el.append(head, body);
    return { el, body };
  }

  private renderPropValue(container: HTMLElement, key: string, value: unknown): void {
    if (Array.isArray(value)) {
      const wrap = document.createElement("div");
      wrap.className = "prop-chips";
      for (const item of value) {
        const chip = document.createElement("span");
        chip.className = "prop-chip";
        const text = String(item);
        if (key.toLowerCase() === "tags") {
          chip.classList.add("is-clickable");
          chip.textContent = `#${text.replace(/^#/, "")}`;
          chip.addEventListener("click", () => this.cb.onSelectTag(text.replace(/^#/, "")));
        } else {
          chip.textContent = text;
        }
        wrap.appendChild(chip);
      }
      container.appendChild(wrap);
      return;
    }

    if (value === null || value === undefined) {
      container.textContent = "—";
      return;
    }

    if (typeof value === "object") {
      container.textContent = JSON.stringify(value);
      return;
    }

    container.textContent = String(value);
  }
}
