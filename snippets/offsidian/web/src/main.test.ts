import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { api } from "./api";
import { VaultApp } from "./main";

function mockBrowserApis(): void {
  Object.defineProperty(window, "matchMedia", {
    writable: true,
    configurable: true,
    value: vi.fn().mockImplementation((query: string) => ({
      matches: false,
      media: query,
      onchange: null,
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
      addListener: vi.fn(),
      removeListener: vi.fn(),
      dispatchEvent: vi.fn(),
    })),
  });
  if (!Range.prototype.getClientRects) {
    Range.prototype.getClientRects = () => ({ length: 0, item: () => null, [Symbol.iterator]: function* () {} }) as unknown as DOMRectList;
  }
  if (!Range.prototype.getBoundingClientRect) {
    Range.prototype.getBoundingClientRect = () => new DOMRect(0, 0, 0, 0);
  }
}

async function mountTestApp(): Promise<{ app: VaultApp; root: HTMLElement; cmContent: HTMLElement }> {
  vi.spyOn(api, "getAuthStatus").mockResolvedValue({
    authenticated: true,
    authRequired: false,
    user: null,
    methods: { google: false, pin: false, cloudflare: false },
  });
  vi.spyOn(api, "getConfig").mockResolvedValue({
    vaultName: "vault",
    vimMode: false,
    showLineNumber: true,
    alwaysUpdateLinks: true,
    accentColor: "#de38ff",
    theme: "light",
    gitEnabled: false,
    dailyNotes: [
      {
        vault: "",
        label: "vault",
        enabled: true,
        folder: "",
        format: "YYYY-MM-DD",
        template: "",
        hasCustomConfig: false,
      },
    ],
  });
  vi.spyOn(api, "getTree").mockResolvedValue({
    root: [{ name: "README.md", path: "README.md", type: "file" }],
    noteCount: 1,
    indexedAt: "2026-01-01T00:00:00Z",
  });
  vi.spyOn(api, "listFiles").mockResolvedValue({
    files: [
      {
        path: "README.md",
        name: "README.md",
        basename: "README",
        aliases: [],
        mtime: "2026-01-01T00:00:00Z",
      },
    ],
  });
  vi.spyOn(api, "getNote").mockResolvedValue({
    path: "README.md",
    name: "README.md",
    content: "# Hello\n",
    etag: "etag-1",
    mtime: "2026-01-01T00:00:00Z",
    size: 8,
    frontmatter: {},
    headings: [],
    links: [],
    backlinks: [],
    tags: [],
    isExcalidraw: false,
  });

  const root = document.createElement("div");
  document.body.appendChild(root);
  const app = new VaultApp(root);
  await app.start();

  const cmContent = root.querySelector<HTMLElement>(".editor-pane .cm-content")!;
  return { app, root, cmContent };
}

describe("Modal focus restoration", () => {
  let app: VaultApp | null = null;

  beforeEach(() => {
    mockBrowserApis();
    window.localStorage.clear();
  });

  afterEach(() => {
    app?.destroy();
    app = null;
    vi.restoreAllMocks();
    document.body.innerHTML = "";
  });

  it("restores focus to the notes editor when closing Quick Switcher if editor was focused", async () => {
    const mounted = await mountTestApp();
    app = mounted.app;
    const { cmContent } = mounted;

    cmContent.focus();
    expect(cmContent.contains(document.activeElement)).toBe(true);

    // Open Quick Switcher with Cmd+K
    window.dispatchEvent(new KeyboardEvent("keydown", { key: "k", metaKey: true, bubbles: true }));
    expect(document.querySelector(".quick-switcher")).not.toBeNull();
    expect(document.activeElement).toBe(document.querySelector(".qs-input"));

    // Close via Escape -> focus returns to editor
    window.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
    expect(document.querySelector(".quick-switcher")).toBeNull();
    expect(cmContent.contains(document.activeElement)).toBe(true);

    // Re-open with Cmd+K and close via backdrop mousedown -> focus returns to editor and mousedown is prevented
    window.dispatchEvent(new KeyboardEvent("keydown", { key: "k", metaKey: true, bubbles: true }));
    const backdrop = document.querySelector<HTMLElement>(".modal-backdrop")!;
    const mousedown = new MouseEvent("mousedown", { bubbles: true, cancelable: true });
    backdrop.dispatchEvent(mousedown);
    expect(mousedown.defaultPrevented).toBe(true);
    expect(document.querySelector(".quick-switcher")).toBeNull();
    expect(cmContent.contains(document.activeElement)).toBe(true);

    // Re-open with Cmd+K and close via Cmd+K toggle -> focus returns to editor
    window.dispatchEvent(new KeyboardEvent("keydown", { key: "k", metaKey: true, bubbles: true }));
    expect(document.querySelector(".quick-switcher")).not.toBeNull();
    window.dispatchEvent(new KeyboardEvent("keydown", { key: "k", metaKey: true, bubbles: true }));
    expect(document.querySelector(".quick-switcher")).toBeNull();
    expect(cmContent.contains(document.activeElement)).toBe(true);
  });

  it("restores focus to the notes editor when closing Settings (Esc, Save, backdrop, or via Cmd+K)", async () => {
    const mounted = await mountTestApp();
    app = mounted.app;
    const { root, cmContent } = mounted;

    cmContent.focus();
    expect(cmContent.contains(document.activeElement)).toBe(true);

    // Open Settings with Cmd+, and close via Escape
    window.dispatchEvent(new KeyboardEvent("keydown", { key: ",", metaKey: true, bubbles: true }));
    expect(document.querySelector(".settings-modal")).not.toBeNull();
    window.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
    await vi.waitFor(() => expect(cmContent.contains(document.activeElement)).toBe(true));

    // Open Settings via topbar button click (mousedown prevented) and close via Save
    const settingsBtn = root.querySelector<HTMLButtonElement>('button[aria-label="Settings"]')!;
    const btnMousedown = new MouseEvent("mousedown", { bubbles: true, cancelable: true });
    settingsBtn.dispatchEvent(btnMousedown);
    expect(btnMousedown.defaultPrevented).toBe(true);
    settingsBtn.click();
    expect(document.querySelector(".settings-modal")).not.toBeNull();

    document.querySelector<HTMLFormElement>(".settings-form")!.dispatchEvent(
      new Event("submit", { cancelable: true }),
    );
    await vi.waitFor(() => expect(document.querySelector(".settings-modal")).toBeNull());
    await vi.waitFor(() => expect(cmContent.contains(document.activeElement)).toBe(true));

    // Open Settings from Quick Switcher action -> close Settings via backdrop -> editor regains focus
    window.dispatchEvent(new KeyboardEvent("keydown", { key: "k", metaKey: true, bubbles: true }));
    const qsInput = document.querySelector<HTMLInputElement>(".qs-input")!;
    qsInput.value = "settings";
    qsInput.dispatchEvent(new Event("input"));
    document.querySelector<HTMLButtonElement>(".qs-item.is-action")!.click();
    expect(document.querySelector(".settings-modal")).not.toBeNull();

    const backdrop = document.querySelector<HTMLElement>(".modal-backdrop")!;
    const backdropDown = new MouseEvent("mousedown", { bubbles: true, cancelable: true });
    backdrop.dispatchEvent(backdropDown);
    expect(backdropDown.defaultPrevented).toBe(true);
    await vi.waitFor(() => expect(cmContent.contains(document.activeElement)).toBe(true));
  });

  it("does not steal focus into the notes editor if it was not focused before opening modals", async () => {
    const mounted = await mountTestApp();
    app = mounted.app;
    const { root, cmContent } = mounted;

    const sidebarBtn = root.querySelector<HTMLButtonElement>('button[aria-label="Toggle sidebar"]')!;
    sidebarBtn.focus();
    expect(cmContent.contains(document.activeElement)).toBe(false);

    // Quick Switcher open & close
    window.dispatchEvent(new KeyboardEvent("keydown", { key: "k", metaKey: true, bubbles: true }));
    window.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
    expect(cmContent.contains(document.activeElement)).toBe(false);

    // Settings open & close
    sidebarBtn.focus();
    window.dispatchEvent(new KeyboardEvent("keydown", { key: ",", metaKey: true, bubbles: true }));
    window.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
    await vi.waitFor(() => expect(document.querySelector(".settings-modal")).toBeNull());
    expect(cmContent.contains(document.activeElement)).toBe(false);
  });
});
