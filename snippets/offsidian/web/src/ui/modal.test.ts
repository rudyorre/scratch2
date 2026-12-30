import { afterEach, describe, expect, it, vi } from "vitest";
import { api } from "../api";
import { openChoiceDialog, openQuickSwitcher, openSettingsDialog } from "./modal";

describe("Quick Switcher modal", () => {
  afterEach(() => {
    vi.restoreAllMocks();
    vi.useRealTimers();
    document.body.innerHTML = "";
  });

  it("preserves server-side fuzzy matches returned by /api/files?q=...", async () => {
    vi.useFakeTimers();
    const listSpy = vi.spyOn(api, "listFiles").mockImplementation(async (q = "") => {
      if (q === "wpt") {
        return {
          files: [
            {
              path: "Why Plain Text.md",
              name: "Why Plain Text.md",
              basename: "Why Plain Text",
              aliases: [],
              mtime: "2026-01-01T00:00:00Z",
            },
          ],
        };
      }
      return {
        files: [
          {
            path: "README.md",
            name: "README.md",
            basename: "README",
            aliases: [],
            mtime: "2026-01-01T00:00:00Z",
          },
          {
            path: "Why Plain Text.md",
            name: "Why Plain Text.md",
            basename: "Why Plain Text",
            aliases: [],
            mtime: "2026-01-01T00:00:00Z",
          },
        ],
      };
    });

    const onSelect = vi.fn();
    const close = openQuickSwitcher({
      initialFiles: [],
      onSelect,
      onCreate: vi.fn(),
    });

    const input = document.querySelector<HTMLInputElement>(".qs-input")!;
    input.value = "wpt";
    input.dispatchEvent(new Event("input"));

    await vi.advanceTimersByTimeAsync(150);
    expect(listSpy).toHaveBeenCalledWith("wpt");

    const titles = Array.from(document.querySelectorAll(".qs-item-title")).map((el) => el.textContent);
    expect(titles[0]).toBe("Why Plain Text");

    // Selecting first fuzzy match invokes onSelect with the resolved path
    document.querySelector<HTMLButtonElement>(".qs-item")?.click();
    expect(onSelect).toHaveBeenCalledWith("Why Plain Text.md");
    close();
  });

  it("surfaces matching actions and invokes onClose when close button is clicked", () => {
    vi.spyOn(api, "listFiles").mockResolvedValue({ files: [] });
    const onAction = vi.fn();
    const onClose = vi.fn();

    openQuickSwitcher({
      initialFiles: [],
      actions: [
        {
          title: "Today's Daily Note (Projects)",
          subtitle: "Projects/Daily/2026/12/2026-12-30-Wednesday.md",
          keywords: "daily today Projects",
          onSelect: onAction,
        },
      ],
      onSelect: vi.fn(),
      onCreate: vi.fn(),
      onClose,
    });

    const input = document.querySelector<HTMLInputElement>(".qs-input")!;
    input.value = "daily";
    input.dispatchEvent(new Event("input"));

    const first = document.querySelector<HTMLButtonElement>(".qs-item.is-action");
    expect(first?.querySelector(".qs-item-title")?.textContent).toBe("Today's Daily Note (Projects)");

    document.querySelector<HTMLButtonElement>(".qs-close-btn")?.click();
    expect(onClose).toHaveBeenCalledTimes(1);
    expect(document.querySelector(".modal-backdrop")).toBeNull();
  });

  it("resolves selected sub-vault id from openChoiceDialog", async () => {
    const promise = openChoiceDialog({
      title: "Today's Daily Note",
      items: [
        { id: "Projects", title: "Projects", subtitle: "Projects/Daily/2026/12/2026-12-30-Wednesday.md" },
        { id: "", title: "vault", subtitle: "2026-12-30.md" },
      ],
    });

    const rows = document.querySelectorAll<HTMLButtonElement>(".choice-modal .qs-item");
    expect(rows.length).toBe(2);
    rows[0].click();

    await expect(promise).resolves.toBe("Projects");
  });

  it("loads vault daily-notes fields, updates live preview, and submits editor toggles from openSettingsDialog", async () => {
    const onSave = vi.fn().mockResolvedValue(undefined);
    const promise = openSettingsDialog({
      activeVault: "",
      vimMode: true,
      showLineNumber: true,
      configs: [
        {
          vault: "",
          label: "vault",
          enabled: true,
          folder: "",
          format: "YYYY-MM-DD",
          template: "",
          hasCustomConfig: false,
        },
        {
          vault: "GoogleX",
          label: "GoogleX",
          enabled: true,
          folder: "Daily",
          format: "YYYY/MM/YYYY-MM-DD-dddd",
          template: "",
          hasCustomConfig: true,
        },
      ],
      onSave,
    });

    const select = document.querySelector<HTMLSelectElement>('select[name="activeVault"]')!;
    const pathInput = document.querySelector<HTMLInputElement>('input[name="dailyPath"]')!;
    const preview = document.querySelector<HTMLElement>(".settings-preview-path")!;
    const vimInput = document.querySelector<HTMLInputElement>('input[name="vimMode"]')!;
    const lineNumInput = document.querySelector<HTMLInputElement>('input[name="showLineNumber"]')!;

    // Defaults to root vault and initial editor settings
    expect(select.value).toBe("");
    expect(pathInput.value).toBe("YYYY-MM-DD");
    expect(vimInput.checked).toBe(true);
    expect(lineNumInput.checked).toBe(true);

    // Switching vault loads that sub-vault's combined path format
    select.value = "GoogleX";
    select.dispatchEvent(new Event("change"));
    expect(pathInput.value).toBe("Daily/YYYY/MM/YYYY-MM-DD-dddd");
    expect(preview.textContent).toMatch(/^GoogleX\/Daily\/\d{4}\/\d{2}\/\d{4}-\d{2}-\d{2}-\w+\.md$/);

    // Switch back to root and enter single path format
    select.value = "";
    select.dispatchEvent(new Event("change"));
    pathInput.value = "Daily/YYYY/MM/YYYY-MM-DD-dddd";
    pathInput.dispatchEvent(new Event("input"));
    expect(preview.textContent).toMatch(/^Daily\/\d{4}\/\d{2}\/\d{4}-\d{2}-\d{2}-\w+\.md$/);

    // Toggle editor switches
    vimInput.checked = false;
    lineNumInput.checked = false;

    document.querySelector<HTMLFormElement>(".settings-form")!.dispatchEvent(
      new Event("submit", { cancelable: true }),
    );

    await expect(promise).resolves.toBe(true);
    expect(onSave).toHaveBeenCalledWith({
      activeVault: "",
      folder: "Daily",
      format: "YYYY/MM/YYYY-MM-DD-dddd",
      template: "",
      vimMode: false,
      showLineNumber: false,
    });
  });

  it("hides Vim keybindings toggle on mobile while preserving vimMode and showing line numbers", async () => {
    const onSave = vi.fn().mockResolvedValue(undefined);
    const promise = openSettingsDialog({
      activeVault: "",
      vimMode: false,
      showLineNumber: true,
      hideVimOption: true,
      configs: [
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
      onSave,
    });

    expect(document.querySelector('input[name="vimMode"]')).toBeNull();
    const lineNumInput = document.querySelector<HTMLInputElement>('input[name="showLineNumber"]')!;
    expect(lineNumInput.checked).toBe(true);
    lineNumInput.checked = false;

    document.querySelector<HTMLFormElement>(".settings-form")!.dispatchEvent(
      new Event("submit", { cancelable: true }),
    );

    await expect(promise).resolves.toBe(true);
    expect(onSave).toHaveBeenCalledWith({
      activeVault: "",
      folder: "",
      format: "YYYY-MM-DD",
      template: "",
      vimMode: false,
      showLineNumber: false,
    });
  });
});
