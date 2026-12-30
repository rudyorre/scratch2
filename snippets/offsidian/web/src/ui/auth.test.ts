import { afterEach, describe, expect, it, vi } from "vitest";
import { ApiError, api } from "../api";
import { renderAuthView } from "./auth";

describe("Auth login UI", () => {
  afterEach(() => {
    vi.restoreAllMocks();
    vi.useRealTimers();
    document.body.innerHTML = "";
  });

  it("renders only server-enabled auth methods", () => {
    const root = document.createElement("div");
    renderAuthView(root, {
      status: {
        authenticated: false,
        authRequired: true,
        user: null,
        methods: { google: true, pin: false, cloudflare: false },
      },
      onAuthenticated: () => {},
    });

    expect(root.querySelector('a[href^="/api/auth/google/login"]')).not.toBeNull();
    expect(root.querySelector("form.auth-pin-form")).toBeNull();
    expect(root.querySelector(".auth-cloudflare")).toBeNull();
  });

  it("shows rate-limit countdown on 429 PIN response and re-enables after timeout", async () => {
    vi.useFakeTimers();
    vi.spyOn(api, "loginPin").mockRejectedValue(
      new ApiError(429, { error: "too many attempts", code: "rate_limited", retryAfterSec: 3 }),
    );

    const root = document.createElement("div");
    renderAuthView(root, {
      status: {
        authenticated: false,
        authRequired: true,
        user: null,
        methods: { google: false, pin: true, cloudflare: false },
      },
      onAuthenticated: () => {},
    });

    const input = root.querySelector<HTMLInputElement>("#offsidian-pin-input")!;
    const button = root.querySelector<HTMLButtonElement>('button[type="submit"]')!;
    const form = root.querySelector<HTMLFormElement>("form.auth-pin-form")!;
    const errorEl = root.querySelector<HTMLElement>(".auth-error")!;

    input.value = "0000";
    form.dispatchEvent(new Event("submit", { cancelable: true }));
    await vi.waitFor(() => expect(errorEl.textContent).toContain("3s"));
    expect(button.disabled).toBe(true);

    vi.advanceTimersByTime(4000);
    expect(button.disabled).toBe(false);
    expect(errorEl.textContent).toBe("");
  });
});
