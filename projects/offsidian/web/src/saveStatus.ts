import type { SaveState } from "./types";

/**
 * Delay before surfacing "Unsaved" / "Saving…" in the topbar. Normal edits that
 * autosave cleanly to the devbox within this window stay quiet with no chip flicker.
 */
export const SAVE_STATUS_REVEAL_MS = 3000;

export interface SaveStatusView {
  state: SaveState;
  visible: boolean;
  label: string;
  title: string;
}

const LABELS: Record<SaveState, string> = {
  saved: "Saved",
  unsaved: "Unsaved",
  saving: "Saving…",
  conflict: "Conflict",
  error: "Save failed",
};

const TITLES: Record<SaveState, string> = {
  saved: "Saved to devbox",
  unsaved: "Unsaved changes — click or press ⌘S to save to devbox",
  saving: "Saving to devbox…",
  conflict: "Note modified externally",
  error: "Save failed — click to retry",
};

/**
 * Controls the conservative topbar save pill:
 * - Hidden while saved or during brief unsaved/saving cycles
 * - Revealed after `revealDelayMs` if edits still haven't finished saving
 * - Shown immediately on save errors or external edit conflicts
 */
export class SaveStatusController {
  private state: SaveState = "saved";
  private visible = false;
  private revealTimer: ReturnType<typeof setTimeout> | null = null;

  constructor(
    private readonly onChange: (view: SaveStatusView) => void,
    private readonly revealDelayMs = SAVE_STATUS_REVEAL_MS,
  ) {}

  getState(): SaveState {
    return this.state;
  }

  isVisible(): boolean {
    return this.visible;
  }

  getView(): SaveStatusView {
    return {
      state: this.state,
      visible: this.visible,
      label: LABELS[this.state],
      title: TITLES[this.state],
    };
  }

  setState(next: SaveState): void {
    this.state = next;

    if (next === "saved") {
      this.clearTimer();
      this.visible = false;
      this.emit();
      return;
    }

    if (next === "conflict" || next === "error") {
      this.clearTimer();
      this.visible = true;
      this.emit();
      return;
    }

    // "unsaved" or "saving": start a single grace timer from when edits first became dirty
    if (!this.visible && this.revealTimer === null) {
      this.revealTimer = setTimeout(() => {
        this.revealTimer = null;
        if (this.state === "unsaved" || this.state === "saving") {
          this.visible = true;
          this.emit();
        }
      }, this.revealDelayMs);
    }

    this.emit();
  }

  destroy(): void {
    this.clearTimer();
  }

  private clearTimer(): void {
    if (this.revealTimer !== null) {
      clearTimeout(this.revealTimer);
      this.revealTimer = null;
    }
  }

  private emit(): void {
    this.onChange(this.getView());
  }
}
