import { describe, expect, it } from "vitest";
import {
  detectSubvaultForPath,
  formatLocalDate,
  formatLocalTime,
  previewDailyNotePath,
  sortDailyVaultChoices,
} from "./daily";
import type { DailyNoteConfig } from "./types";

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
});
