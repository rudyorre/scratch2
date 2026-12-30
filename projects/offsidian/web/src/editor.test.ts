import { describe, expect, it } from "vitest";
import { assetUrl } from "./api";
import { findWikilinkAtPos, resolveInitialVimMode } from "./editor";

describe("Editor & URL helpers", () => {
  it("extracts [[wikilink]] and ![[embed]] under cursor for Mod+Click", () => {
    const line = "Check [[Projects/Architecture Design#Flow|Flow]] and ![[Drawing.excalidraw | center]].";

    expect(findWikilinkAtPos(line, 2)).toBeNull();

    const first = findWikilinkAtPos(line, 12);
    expect(first).toEqual({
      embed: false,
      target: "Projects/Architecture Design",
      heading: "Flow",
      alias: "Flow",
      raw: "[[Projects/Architecture Design#Flow|Flow]]",
    });

    const second = findWikilinkAtPos(line, 60);
    expect(second).toEqual({
      embed: true,
      target: "Drawing.excalidraw",
      heading: "",
      alias: "center",
      raw: "![[Drawing.excalidraw | center]]",
    });
  });

  it("properly URL-encodes asset paths with spaces, quotes, and special characters", () => {
    const url = assetUrl("Projects/Alert config 'SyncHook' (1).png");
    expect(url).toBe(
      "/api/asset?path=Projects%2FAlert%20config%20'SyncHook'%20(1).png",
    );
  });

  it("disables Vim mode on mobile regardless of vault config or saved preference", () => {
    expect(resolveInitialVimMode(true, null, true)).toBe(false);
    expect(resolveInitialVimMode(true, "true", true)).toBe(false);
    expect(resolveInitialVimMode(true, null, false)).toBe(true);
    expect(resolveInitialVimMode(true, "false", false)).toBe(false);
    expect(resolveInitialVimMode(false, "true", false)).toBe(true);
  });
});
