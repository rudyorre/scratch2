import { ApiError, api } from "../api";
import type { AuthStatus } from "../types";

export interface AuthViewOptions {
  status: AuthStatus;
  notice?: string;
  onAuthenticated: () => void;
}

export function renderAuthView(root: HTMLElement, opts: AuthViewOptions): void {
  root.innerHTML = "";
  const { methods } = opts.status;

  const wrapper = document.createElement("div");
  wrapper.className = "auth-screen";

  const card = document.createElement("div");
  card.className = "auth-card";

  const brand = document.createElement("div");
  brand.className = "auth-brand";
  brand.innerHTML = `
    <div class="auth-logo" aria-hidden="true">
      <svg width="26" height="26" viewBox="0 0 32 32" fill="none">
        <rect width="32" height="32" rx="8" fill="var(--bg-sidebar)" stroke="var(--border)" stroke-width="1.5"/>
        <path d="M9 9l7 15 7-15" stroke="var(--accent)" stroke-width="3" stroke-linecap="round" stroke-linejoin="round"/>
      </svg>
    </div>
    <div>
      <h1>offsidian</h1>
      <p class="auth-subtitle">Sign in to access your Obsidian vault</p>
    </div>
  `;
  card.appendChild(brand);

  if (opts.notice) {
    const notice = document.createElement("div");
    notice.className = "auth-notice";
    notice.textContent = opts.notice;
    card.appendChild(notice);
  }

  const actions = document.createElement("div");
  actions.className = "auth-methods";

  if (methods.google) {
    const nextPath = window.location.pathname + window.location.search;
    const href =
      nextPath && nextPath.startsWith("/") && !nextPath.startsWith("//")
        ? `/api/auth/google/login?next=${encodeURIComponent(nextPath)}`
        : "/api/auth/google/login";

    const googleBtn = document.createElement("a");
    googleBtn.className = "btn btn-google";
    googleBtn.href = href;
    googleBtn.innerHTML = `
      <svg width="16" height="16" viewBox="0 0 24 24" aria-hidden="true">
        <path fill="#4285F4" d="M23.49 12.27c0-.79-.07-1.54-.2-2.27H12v4.3h6.45a5.52 5.52 0 0 1-2.4 3.62v3h3.88c2.27-2.09 3.56-5.17 3.56-8.65z"/>
        <path fill="#34A853" d="M12 24c3.24 0 5.95-1.07 7.93-2.91l-3.88-3c-1.08.72-2.45 1.15-4.05 1.15-3.12 0-5.76-2.1-6.7-4.93H1.3v3.09A12 12 0 0 0 12 24z"/>
        <path fill="#FBBC05" d="M5.3 14.31A7.22 7.22 0 0 1 4.92 12c0-.8.14-1.58.38-2.31V6.6H1.3A12 12 0 0 0 0 12c0 1.94.46 3.77 1.3 5.4l4-3.09z"/>
        <path fill="#EA4335" d="M12 4.76c1.76 0 3.34.61 4.58 1.8l3.44-3.44C17.94 1.19 15.23 0 12 0A12 12 0 0 0 1.3 6.6l4 3.09c.94-2.83 3.58-4.93 6.7-4.93z"/>
      </svg>
      <span>Sign in with Google</span>
    `;
    actions.appendChild(googleBtn);
  }

  if (methods.google && methods.pin) {
    const divider = document.createElement("div");
    divider.className = "auth-divider";
    divider.innerHTML = "<span>or</span>";
    actions.appendChild(divider);
  }

  let timerId: number | null = null;
  if (methods.pin) {
    const form = document.createElement("form");
    form.className = "auth-pin-form";

    const label = document.createElement("label");
    label.htmlFor = "offsidian-pin-input";
    label.textContent = "Passcode / PIN";

    const input = document.createElement("input");
    input.id = "offsidian-pin-input";
    input.type = "password";
    input.autocomplete = "current-password";
    input.placeholder = "Enter passcode";
    input.required = true;
    input.className = "input";

    const submit = document.createElement("button");
    submit.type = "submit";
    submit.className = "btn btn-primary";
    submit.textContent = "Unlock Vault";

    const errorEl = document.createElement("div");
    errorEl.className = "auth-error";
    errorEl.setAttribute("role", "alert");

    const startCountdown = (seconds: number, baseMsg: string) => {
      if (timerId !== null) window.clearInterval(timerId);
      let remaining = Math.max(1, Math.ceil(seconds));
      submit.disabled = true;
      input.disabled = true;

      const update = () => {
        if (remaining <= 0) {
          if (timerId !== null) window.clearInterval(timerId);
          timerId = null;
          submit.disabled = false;
          input.disabled = false;
          errorEl.textContent = "";
          input.focus();
          return;
        }
        errorEl.textContent = `${baseMsg} Try again in ${remaining}s.`;
        remaining--;
      };

      update();
      timerId = window.setInterval(update, 1000);
    };

    form.addEventListener("submit", async (e) => {
      e.preventDefault();
      const pin = input.value;
      if (!pin) return;
      errorEl.textContent = "";
      submit.disabled = true;
      submit.textContent = "Checking…";

      try {
        await api.loginPin(pin);
        if (timerId !== null) window.clearInterval(timerId);
        opts.onAuthenticated();
      } catch (err) {
        submit.textContent = "Unlock Vault";
        if (err instanceof ApiError && err.status === 429) {
          startCountdown(err.retryAfterSec ?? 30, err.message || "Too many attempts.");
        } else {
          submit.disabled = false;
          errorEl.textContent = err instanceof Error ? err.message : "Invalid passcode";
          input.select();
          input.focus();
        }
      }
    });

    form.append(label, input, submit, errorEl);
    actions.appendChild(form);
    if (!methods.google) {
      queueMicrotask(() => input.focus());
    }
  }

  if (methods.cloudflare) {
    const cfBox = document.createElement("div");
    cfBox.className = "auth-cloudflare";
    cfBox.innerHTML = `
      <p><strong>Cloudflare Access Protected</strong></p>
      <p>This vault is gated behind Cloudflare Access. Sign in through your Cloudflare Access portal and reload this page.</p>
    `;
    const reloadBtn = document.createElement("button");
    reloadBtn.type = "button";
    reloadBtn.className = "btn btn-secondary";
    reloadBtn.textContent = "Reload";
    reloadBtn.addEventListener("click", () => window.location.reload());
    cfBox.appendChild(reloadBtn);
    actions.appendChild(cfBox);
  }

  if (!methods.google && !methods.pin && !methods.cloudflare) {
    const empty = document.createElement("div");
    empty.className = "auth-error";
    empty.textContent = "Authentication is required, but no sign-in method is configured on the server.";
    actions.appendChild(empty);
  }

  card.appendChild(actions);
  wrapper.appendChild(card);
  root.appendChild(wrapper);
}
