import { describe, expect, it } from "vitest";
import {
  combineDailyNotePath,
  detectSubvaultForPath,
  formatLocalDate,
  formatLocalTime,
  previewDailyNotePath,
  resolveActiveVault,
  scopeFilesToVault,
  scopeTreeToVault,
  sortDailyVaultChoices,
  splitDailyNotePath,
} from "./daily";
import type { DailyNoteConfig, FileEntry, TreeNode } from "./types";

describe("Daily notes helpers", () => {
  const configs: DailyNoteConfig[] = [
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
      vault: "Projects",
      label: "Projects",
      enabled: true,
      folder: "Daily",
      format: "YYYY/MM/YYYY-MM-DD-dddd",
      template: "",
      hasCustomConfig: true,
    },
    {
      vault: "Work",
      label: "Work",
      enabled: true,
      folder: "",
      format: "YYYY-MM-DD",
      template: "",
      hasCustomConfig: false,
    },
  ];

  it("formats local date, time, and Moment-style daily note paths", () => {
    const d = new Date(2026, 11, 30, 9, 5, 0);
    expect(formatLocalDate(d)).toBe("2026-12-30");
    expect(formatLocalTime(d)).toBe("09:05");
    expect(previewDailyNotePath(configs[1], d)).toBe("Projects/Daily/2026/12/2026-12-30-Wednesday.md");
    expect(previewDailyNotePath(configs[2], d)).toBe("Work/2026-12-30.md");
    expect(previewDailyNotePath(configs[0], d)).toBe("2026-12-30.md");
  });

  it("detects sub-vault from active note path and returns null at root", () => {
    expect(detectSubvaultForPath(configs, "Projects/Tickets/Foo.md")?.vault).toBe("Projects");
    expect(detectSubvaultForPath(configs, "Work/2024-05-10.md")?.vault).toBe("Work");
    expect(detectSubvaultForPath(configs, "README.md")).toBeNull();
    expect(detectSubvaultForPath(configs, null)).toBeNull();
  });

  it("orders custom-configured sub-vaults first in picker choices", () => {
    const sorted = sortDailyVaultChoices(configs);
    expect(sorted.map((c) => c.label)).toEqual(["Projects", "vault", "Work"]);
  });

  it("defaults active vault to root and scopes tree/files to selected sub-vault", () => {
    expect(resolveActiveVault(configs, null)).toBe("");
    expect(resolveActiveVault(configs, "")).toBe("");
    expect(resolveActiveVault(configs, "Projects")).toBe("Projects");
    expect(resolveActiveVault(configs, "DeletedVault")).toBe("");

    const tree: TreeNode[] = [
      { name: "README.md", path: "README.md", type: "file" },
      {
        name: "Projects",
        path: "Projects",
        type: "dir",
        children: [
          { name: "Plan.md", path: "Projects/Plan.md", type: "file" },
        ],
      },
    ];
    expect(scopeTreeToVault(tree, "")).toBe(tree);
    expect(scopeTreeToVault(tree, "Projects").map((n) => n.path)).toEqual(["Projects/Plan.md"]);
    expect(scopeTreeToVault(tree, "Missing")).toEqual([]);

    const files: FileEntry[] = [
      { path: "README.md", name: "README.md", basename: "README", aliases: [], mtime: "" },
      { path: "Projects/Plan.md", name: "Plan.md", basename: "Plan", aliases: [], mtime: "" },
    ];
    expect(scopeFilesToVault(files, "").length).toBe(2);
    expect(scopeFilesToVault(files, "Projects").map((f) => f.path)).toEqual(["Projects/Plan.md"]);
  });

  it("splits and combines single daily-note path formats into Obsidian folder + format", () => {
    expect(combineDailyNotePath({ folder: "Daily", format: "YYYY/MM/YYYY-MM-DD-dddd" })).toBe(
      "Daily/YYYY/MM/YYYY-MM-DD-dddd",
    );
    expect(combineDailyNotePath({ folder: "", format: "YYYY-MM-DD" })).toBe("YYYY-MM-DD");

    expect(splitDailyNotePath("Daily/YYYY/MM/YYYY-MM-DD-dddd")).toEqual({
      folder: "Daily",
      format: "YYYY/MM/YYYY-MM-DD-dddd",
    });
    expect(splitDailyNotePath("./YYYY/MM/YYYY-MM-DD-dddd")).toEqual({
      folder: "",
      format: "YYYY/MM/YYYY-MM-DD-dddd",
    });
    expect(splitDailyNotePath("/Journal/Personal/YYYY/MM/DD.md")).toEqual({
      folder: "Journal/Personal",
      format: "YYYY/MM/DD",
    });
    expect(splitDailyNotePath("YYYY-MM-DD")).toEqual({
      folder: "",
      format: "YYYY-MM-DD",
    });
    expect(splitDailyNotePath("Daily/")).toEqual({
      folder: "Daily",
      format: "YYYY-MM-DD",
    });
    // Preserves ../ so backend validation rejects traversal
    expect(splitDailyNotePath("../escape/YYYY-MM-DD")).toEqual({
      folder: "../escape",
      format: "YYYY-MM-DD",
    });
  });
});
