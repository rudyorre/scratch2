import { afterEach, describe, expect, it, vi } from "vitest";
import { SaveStatusController, type SaveStatusView } from "./saveStatus";

describe("SaveStatusController", () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it("stays hidden when edits autosave before the reveal threshold", () => {
    vi.useFakeTimers();
    const views: SaveStatusView[] = [];
    const ctrl = new SaveStatusController((v) => views.push(v), 3000);

    ctrl.setState("unsaved");
    vi.advanceTimersByTime(800);
    ctrl.setState("saving");
    vi.advanceTimersByTime(100);
    ctrl.setState("saved");
    vi.advanceTimersByTime(5000);

    expect(views.every((v) => !v.visible)).toBe(true);
    ctrl.destroy();
  });

  it("reveals Unsaved/Saving after threshold elapses without completing a save", () => {
    vi.useFakeTimers();
    let latest: SaveStatusView | null = null;
    const ctrl = new SaveStatusController((v) => {
      latest = v;
    }, 3000);

    ctrl.setState("unsaved");
    expect(latest!.visible).toBe(false);

    // Repeated keystrokes should not reset the reveal clock
    vi.advanceTimersByTime(1500);
    ctrl.setState("unsaved");
    expect(latest!.visible).toBe(false);

    vi.advanceTimersByTime(1500);
    expect(latest!.visible).toBe(true);
    expect(latest!.label).toBe("Unsaved");

    // Transitions smoothly to Saving… once already visible, then hides when saved
    ctrl.setState("saving");
    expect(latest!.visible).toBe(true);
    expect(latest!.label).toBe("Saving…");

    ctrl.setState("saved");
    expect(latest!.visible).toBe(false);
    ctrl.destroy();
  });

  it("reveals Saving… if a save request hangs past the threshold", () => {
    vi.useFakeTimers();
    let latest: SaveStatusView | null = null;
    const ctrl = new SaveStatusController((v) => {
      latest = v;
    }, 3000);

    ctrl.setState("unsaved");
    vi.advanceTimersByTime(800);
    ctrl.setState("saving");
    expect(latest!.visible).toBe(false);

    vi.advanceTimersByTime(2200);
    expect(latest!.visible).toBe(true);
    expect(latest!.label).toBe("Saving…");
    ctrl.destroy();
  });

  it("shows error and conflict immediately without waiting", () => {
    vi.useFakeTimers();
    let latest: SaveStatusView | null = null;
    const ctrl = new SaveStatusController((v) => {
      latest = v;
    }, 3000);

    ctrl.setState("error");
    expect(latest!.visible).toBe(true);
    expect(latest!.label).toBe("Save failed");

    ctrl.setState("saved");
    expect(latest!.visible).toBe(false);

    ctrl.setState("conflict");
    expect(latest!.visible).toBe(true);
    expect(latest!.label).toBe("Conflict");
    ctrl.destroy();
  });
});
