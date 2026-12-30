import { describe, expect, it } from "vitest";
import {
  extractExcalidrawTextPreview,
  renderMarkdown,
  stripFrontmatter,
  toggleTaskCheckbox,
} from "./markdown";

describe("OFM Markdown rendering", () => {
  it("strips YAML frontmatter from rendered preview", () => {
    const md = "---\ntitle: Hello\ntags: [work]\n---\n\n# Heading\nBody text";
    expect(stripFrontmatter(md)).toBe("\n# Heading\nBody text");
    const html = renderMarkdown(md);
    expect(html).not.toContain("title: Hello");
    expect(html).toContain("<h1");
    expect(html).toContain("Heading");
  });

  it("renders wikilinks with alias, heading, and resolved/unresolved classes", () => {
    const md =
      "See [[Why Plain Text]], [[Why Plain Text|plain text]], [[Missing Note]], [[Why Plain Text#Goals]], and [[#Local]].";
    const html = renderMarkdown(md, {
      resolveLink: (target) =>
        target === "Why Plain Text"
          ? { resolved: true, path: "Why Plain Text.md" }
          : { resolved: false },
    });

    expect(html).toContain('data-wikilink-target="Why Plain Text"');
    expect(html).toContain('data-resolved-path="Why Plain Text.md"');
    expect(html).toContain(">plain text</a>");
    expect(html).toContain('class="internal-link is-unresolved"');
    expect(html).toContain('data-wikilink-heading="Goals"');
    expect(html).toContain(">Why Plain Text › Goals</a>");
    expect(html).toContain('data-wikilink-heading="Local"');
  });

  it("supports escaped pipe wikilinks inside GFM tables", () => {
    const md = "| Col |\n| --- |\n| [[Note\\|Custom Label]] |";
    const html = renderMarkdown(md, {
      resolveLink: () => ({ resolved: true, path: "Note.md" }),
    });
    expect(html).toContain("<table>");
    expect(html).toContain('data-wikilink-target="Note"');
    expect(html).toContain(">Custom Label</a>");
  });

  it("renders image embeds with size/alignment and spaces around pipes, plus note embeds", () => {
    const md = [
      "![[diagram.png|400]]",
      "",
      "![[Drawing 2024-06-25.excalidraw | center]]",
      "",
      "![[other-note]]",
    ].join("\n");
    const html = renderMarkdown(md, {
      resolveLink: (target) => {
        if (target === "diagram.png") return { resolved: true, path: "attachments/diagram.png" };
        if (target === "Drawing 2024-06-25.excalidraw") {
          return { resolved: true, path: "Drawing 2024-06-25.excalidraw.md" };
        }
        if (target === "other-note") return { resolved: true, path: "other-note.md" };
        return { resolved: false };
      },
    });

    expect(html).toContain('src="/api/asset?path=attachments%2Fdiagram.png"');
    expect(html).toContain('width="400"');
    expect(html).toContain('loading="lazy"');
    expect(html).toContain('data-embed-target="Drawing 2024-06-25.excalidraw"');
    expect(html).toContain("align-center");
    expect(html).toContain('class="internal-embed note-embed"');
    expect(html).toContain('data-embed-target="other-note"');
    expect(html).toContain('data-resolved-path="other-note.md"');
  });

  it("renders Obsidian callouts including custom titles and foldable syntax", () => {
    const md = [
      "> [!warning] Careful Here",
      "> First line",
      ">",
      "> Second paragraph",
      "",
      "> [!tip]- Hidden Tip",
      "> Secret body",
      "",
      "> [!info]+ Expanded Info",
      "> Visible body",
    ].join("\n");

    const html = renderMarkdown(md);
    expect(html).toContain('class="callout callout-warning"');
    expect(html).toContain('data-callout="warning"');
    expect(html).toContain("Careful Here");
    expect(html).toContain("Second paragraph");
    expect(html).toContain("<details");
    expect(html).toContain('class="callout callout-tip"');
    expect(html).not.toContain('data-callout="tip" open');
    expect(html).toContain('data-callout="info" open');
  });

  it("renders ==highlights== and strips %%comments%% without touching code blocks", () => {
    const md = [
      "This is ==highlighted== text %%secret inline%% here.",
      "",
      "%% kanban:settings",
      '{"kanban-plugin":"basic"}',
      "%%",
      "",
      "Inline code `==not highlight== %%not comment%% [[not link]] #nottag`.",
      "",
      "```md",
      "==code highlight==",
      "%%code comment%%",
      "[[code link]]",
      "#codetag",
      "```",
    ].join("\n");

    const html = renderMarkdown(md);
    expect(html).toContain("<mark>highlighted</mark>");
    expect(html).toContain("here.");
    expect(html).not.toContain("secret inline");
    expect(html).not.toContain("kanban:settings");
    expect(html).toContain("==not highlight== %%not comment%% [[not link]] #nottag");
    expect(html).toContain("==code highlight==");
    expect(html).toContain("%%code comment%%");
    expect(html).not.toContain('data-tag="codetag"');
  });

  it("renders inline #tags as clickable pills and ignores numeric hashes and URL fragments", () => {
    const md =
      "Check #work and #notes/workflow and #2026-plan, not #1 or #12345 or https://example.com/a#frag.";
    const html = renderMarkdown(md);
    expect(html).toContain('data-tag="work"');
    expect(html).toContain('data-tag="notes/workflow"');
    expect(html).toContain('data-tag="2026-plan"');
    expect(html).not.toContain('data-tag="1"');
    expect(html).not.toContain('data-tag="12345"');
    expect(html).not.toContain('data-tag="frag"');
  });

  it("renders interactive task checkboxes (including ordered lists) and toggles raw markdown cleanly", () => {
    const md = [
      "---",
      "desc: - [ ] not a task",
      "---",
      "- [ ] First task",
      "```md",
      "- [ ] Task inside code fence",
      "```",
      "1. [x] Ordered completed task",
      "2. [ ] Ordered open task",
      "> - [ ] Task in callout",
    ].join("\r\n");

    const html = renderMarkdown(md);
    expect(html).toContain('data-task-index="0"');
    expect(html).toContain('data-task-index="1"');
    expect(html).toContain('data-task-index="2"');
    expect(html).toContain('data-task-index="3"');

    const container = document.createElement("div");
    container.innerHTML = html;
    const boxes = Array.from(container.querySelectorAll<HTMLInputElement>("input.task-list-item-checkbox"));
    expect(boxes).toHaveLength(4);
    expect(boxes.map((b) => b.getAttribute("type"))).toEqual([
      "checkbox",
      "checkbox",
      "checkbox",
      "checkbox",
    ]);
    expect(boxes.map((b) => b.checked)).toEqual([false, true, false, false]);

    const toggled0 = toggleTaskCheckbox(md, 0);
    expect(toggled0).toContain("- [x] First task\r\n");
    expect(toggled0).toContain("- [ ] Task inside code fence\r\n");
    expect(toggled0).toContain("desc: - [ ] not a task\r\n");

    const toggled1 = toggleTaskCheckbox(md, 1);
    expect(toggled1).toContain("1. [ ] Ordered completed task\r\n");

    const toggled2 = toggleTaskCheckbox(md, 2);
    expect(toggled2).toContain("2. [x] Ordered open task\r\n");

    const toggled3 = toggleTaskCheckbox(md, 3);
    expect(toggled3).toContain("> - [x] Task in callout");
  });

  it("sanitizes XSS payloads, iframes, and dangerous URI schemes strictly via DOMPurify", () => {
    const xss = [
      '<script>alert("xss")</script>',
      '<img src="x" onerror="alert(1)" />',
      '<svg onload="alert(1)"></svg>',
      "[click me](javascript:alert(1))",
      "[local vscode](vscode-file://file/etc/passwd)",
      '[[evil" onclick="alert(1)]]',
      "> [!note] <img src=x onerror=alert(2)>",
      '<input type="text" value="phish" />',
      '<iframe src="https://docs.google.com/spreadsheets/d/123"></iframe>',
    ].join("\n\n");

    const html = renderMarkdown(xss);
    const container = document.createElement("div");
    container.innerHTML = html;

    expect(container.querySelector("script")).toBeNull();
    expect(container.querySelector("svg")).toBeNull();
    expect(container.querySelector("iframe")).toBeNull();
    expect(container.querySelector('input[type="text"]')).toBeNull();

    // Ensure no element has any on* event handler or unsafe href/src
    for (const el of Array.from(container.querySelectorAll("*"))) {
      for (const attr of Array.from(el.attributes)) {
        expect(attr.name.toLowerCase().startsWith("on")).toBe(false);
        if (attr.name === "href" || attr.name === "src") {
          expect(attr.value.toLowerCase()).not.toMatch(/^(javascript|vbscript|data|vscode-file):/);
        }
      }
    }
  });

  it("preserves target=_blank and rel=noopener noreferrer on external links", () => {
    const html = renderMarkdown("Read [Obsidian](https://obsidian.md) docs.");
    const container = document.createElement("div");
    container.innerHTML = html;
    const anchor = container.querySelector("a");
    expect(anchor?.getAttribute("href")).toBe("https://obsidian.md");
    expect(anchor?.getAttribute("target")).toBe("_blank");
    expect(anchor?.getAttribute("rel")).toBe("noopener noreferrer");
  });

  it("extracts all multiline text elements from Excalidraw markdown notes", () => {
    const content = [
      "---",
      "excalidraw-plugin: parsed",
      "---",
      "",
      "# Excalidraw Data",
      "",
      "## Text Elements",
      "Explorers and Seekers ^a1",
      "",
      "System Diagram ^b2",
      "Worker Pool ^c3",
      "",
      "%%",
      "## Drawing",
      "compressed json...",
      "%%",
    ].join("\r\n");

    expect(extractExcalidrawTextPreview(content)).toEqual([
      "Explorers and Seekers",
      "System Diagram",
      "Worker Pool",
    ]);
  });
});
