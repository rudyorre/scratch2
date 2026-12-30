import type { DailyNoteConfig, FileEntry, TreeNode } from "./types";

const FULL_MONTHS = [
  "January",
  "February",
  "March",
  "April",
  "May",
  "June",
  "July",
  "August",
  "September",
  "October",
  "November",
  "December",
];

const SHORT_MONTHS = [
  "Jan",
  "Feb",
  "Mar",
  "Apr",
  "May",
  "Jun",
  "Jul",
  "Aug",
  "Sep",
  "Oct",
  "Nov",
  "Dec",
];

const FULL_DAYS = [
  "Sunday",
  "Monday",
  "Tuesday",
  "Wednesday",
  "Thursday",
  "Friday",
  "Saturday",
];

const SHORT_DAYS = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"];

function pad2(n: number): string {
  return String(n).padStart(2, "0");
}

export function formatLocalDate(d: Date): string {
  return `${d.getFullYear()}-${pad2(d.getMonth() + 1)}-${pad2(d.getDate())}`;
}

export function formatLocalTime(d: Date): string {
  return `${pad2(d.getHours())}:${pad2(d.getMinutes())}`;
}

/**
 * Formats a Date in local time using Obsidian/Moment.js tokens so the UI can preview
 * the exact target path that POST /api/daily-note will open or create.
 */
export function formatMomentLocal(layout: string, d: Date): string {
  let out = "";
  const year = d.getFullYear();
  const month = d.getMonth();
  const day = d.getDate();
  const weekday = d.getDay();
  const hours24 = d.getHours();
  const hours12 = hours24 % 12 || 12;
  const mins = d.getMinutes();
  const secs = d.getSeconds();
  const isPM = hours24 >= 12;

  for (let i = 0; i < layout.length; ) {
    if (layout[i] === "[") {
      const end = layout.indexOf("]", i + 1);
      if (end !== -1) {
        out += layout.slice(i + 1, end);
        i = end + 1;
        continue;
      }
    }

    const rest = layout.slice(i);
    if (rest.startsWith("YYYY")) {
      out += String(year);
      i += 4;
    } else if (rest.startsWith("YY")) {
      out += String(year).slice(-2);
      i += 2;
    } else if (rest.startsWith("MMMM")) {
      out += FULL_MONTHS[month];
      i += 4;
    } else if (rest.startsWith("MMM")) {
      out += SHORT_MONTHS[month];
      i += 3;
    } else if (rest.startsWith("MM")) {
      out += pad2(month + 1);
      i += 2;
    } else if (rest.startsWith("M")) {
      out += String(month + 1);
      i += 1;
    } else if (rest.startsWith("DD")) {
      out += pad2(day);
      i += 2;
    } else if (rest.startsWith("D")) {
      out += String(day);
      i += 1;
    } else if (rest.startsWith("dddd")) {
      out += FULL_DAYS[weekday];
      i += 4;
    } else if (rest.startsWith("ddd")) {
      out += SHORT_DAYS[weekday];
      i += 3;
    } else if (rest.startsWith("dd")) {
      out += SHORT_DAYS[weekday].slice(0, 2);
      i += 2;
    } else if (rest.startsWith("HH")) {
      out += pad2(hours24);
      i += 2;
    } else if (rest.startsWith("H")) {
      out += String(hours24);
      i += 1;
    } else if (rest.startsWith("hh")) {
      out += pad2(hours12);
      i += 2;
    } else if (rest.startsWith("h")) {
      out += String(hours12);
      i += 1;
    } else if (rest.startsWith("mm")) {
      out += pad2(mins);
      i += 2;
    } else if (rest.startsWith("m")) {
      out += String(mins);
      i += 1;
    } else if (rest.startsWith("ss")) {
      out += pad2(secs);
      i += 2;
    } else if (rest.startsWith("s")) {
      out += String(secs);
      i += 1;
    } else if (rest.startsWith("A")) {
      out += isPM ? "PM" : "AM";
      i += 1;
    } else if (rest.startsWith("a")) {
      out += isPM ? "pm" : "am";
      i += 1;
    } else {
      out += layout[i];
      i += 1;
    }
  }
  return out;
}

export function previewDailyNotePath(cfg: DailyNoteConfig, d: Date): string {
  const fmt = cfg.format.trim() || "YYYY-MM-DD";
  let formatted = formatMomentLocal(fmt, d).replace(/^\/+|\/+$/g, "");
  if (!formatted.toLowerCase().endsWith(".md")) {
    formatted += ".md";
  }
  const parts: string[] = [];
  if (cfg.vault) parts.push(cfg.vault.replace(/^\/+|\/+$/g, ""));
  if (cfg.folder) parts.push(cfg.folder.replace(/^\/+|\/+$/g, ""));
  parts.push(formatted);
  return parts.join("/");
}

const DYNAMIC_FOLDER_SEGMENT_RE =
  /(?:YYYY|YY|MMMM|MMM|MM|DD|dddd|ddd|HH|hh|mm|ss)|^[MD]$/;

function isDynamicFolderSegment(segment: string): boolean {
  const unescaped = segment.replace(/\[[^\]]*\]/g, "");
  return DYNAMIC_FOLDER_SEGMENT_RE.test(unescaped);
}

/**
 * Combines Obsidian's folder + format fields into a single human-friendly path format
 * (e.g. "Daily" + "YYYY/MM/YYYY-MM-DD-dddd" -> "Daily/YYYY/MM/YYYY-MM-DD-dddd").
 */
export function combineDailyNotePath(cfg: Pick<DailyNoteConfig, "folder" | "format">): string {
  const folder = cfg.folder.trim().replace(/^\/+|\/+$/g, "");
  const format = cfg.format.trim().replace(/^\/+|\/+$/g, "") || "YYYY-MM-DD";
  return folder ? `${folder}/${format}` : format;
}

/**
 * Splits a single daily-note path format into Obsidian's { folder, format } fields:
 * leading static segments (e.g. "Daily") become `folder`, and everything from the first
 * date-token segment (or the filename) onward becomes `format`.
 */
export function splitDailyNotePath(rawPath: string): { folder: string; format: string } {
  const trimmed = rawPath.trim().replace(/^(?:\.\/|\/)+/, "").replace(/\/{2,}/g, "/");
  if (!trimmed) {
    return { folder: "", format: "YYYY-MM-DD" };
  }

  // Trailing slash means the user entered a folder only; default filename to YYYY-MM-DD.
  if (trimmed.endsWith("/")) {
    const folderOnly = trimmed.replace(/\/+$/, "");
    return { folder: folderOnly, format: "YYYY-MM-DD" };
  }

  const withoutMd = trimmed.replace(/\.md$/i, "");
  const segments = withoutMd.split("/").filter((s) => s.length > 0);
  if (segments.length === 0) {
    return { folder: "", format: "YYYY-MM-DD" };
  }

  let splitIdx = segments.length - 1;
  for (let i = 0; i < segments.length - 1; i++) {
    if (isDynamicFolderSegment(segments[i])) {
      splitIdx = i;
      break;
    }
  }

  return {
    folder: segments.slice(0, splitIdx).join("/"),
    format: segments.slice(splitIdx).join("/") || "YYYY-MM-DD",
  };
}

/**
 * Returns the deepest non-root sub-vault containing notePath, or null if notePath is in root.
 */
export function detectSubvaultForPath(
  configs: DailyNoteConfig[],
  notePath: string | null | undefined,
): DailyNoteConfig | null {
  if (!notePath) return null;
  const clean = notePath.replace(/^\/+|\/+$/g, "");
  let best: DailyNoteConfig | null = null;
  for (const cfg of configs) {
    if (!cfg.enabled || !cfg.vault) continue;
    if (clean === cfg.vault || clean.startsWith(`${cfg.vault}/`)) {
      if (!best || cfg.vault.length > best.vault.length) {
        best = cfg;
      }
    }
  }
  return best;
}

/**
 * Orders enabled vault/sub-vault choices for the picker: vaults with an explicit daily-notes.json
 * come first, then root, then remaining sub-vaults alphabetically.
 */
export function sortDailyVaultChoices(configs: DailyNoteConfig[]): DailyNoteConfig[] {
  return configs
    .filter((c) => c.enabled)
    .slice()
    .sort((a, b) => {
      if (a.hasCustomConfig !== b.hasCustomConfig) {
        return a.hasCustomConfig ? -1 : 1;
      }
      if ((a.vault === "") !== (b.vault === "")) {
        return a.vault === "" ? -1 : 1;
      }
      return a.label.toLowerCase().localeCompare(b.label.toLowerCase());
    });
}

/**
 * Resolves the persisted active vault selection, defaulting to root ("") when unset or invalid.
 */
export function resolveActiveVault(
  configs: DailyNoteConfig[],
  storedVault: string | null,
): string {
  if (!storedVault) return "";
  const clean = storedVault.replace(/^\/+|\/+$/g, "");
  return configs.some((c) => c.vault === clean) ? clean : "";
}

/**
 * Scopes a vault file tree to the selected sub-vault directory, or returns the full tree for root.
 */
export function scopeTreeToVault(nodes: TreeNode[], activeVault: string): TreeNode[] {
  const clean = activeVault.replace(/^\/+|\/+$/g, "");
  if (!clean) return nodes;
  const segments = clean.split("/");
  let current = nodes;
  let prefix = "";
  for (const seg of segments) {
    prefix = prefix ? `${prefix}/${seg}` : seg;
    const dir = current.find((n) => n.type === "dir" && n.path === prefix);
    if (!dir) return [];
    current = dir.children ?? [];
  }
  return current;
}

/**
 * Filters file entries to the selected sub-vault, or returns all files when activeVault is root.
 */
export function scopeFilesToVault(files: FileEntry[], activeVault: string): FileEntry[] {
  const clean = activeVault.replace(/^\/+|\/+$/g, "");
  if (!clean) return files;
  const prefix = `${clean}/`;
  return files.filter((f) => f.path.startsWith(prefix));
}
