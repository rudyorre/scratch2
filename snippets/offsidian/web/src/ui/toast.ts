export type ToastKind = "info" | "success" | "warning" | "error";

let container: HTMLElement | null = null;

function ensureContainer(): HTMLElement {
  if (container && document.body.contains(container)) return container;
  container = document.createElement("div");
  container.className = "toast-stack";
  container.setAttribute("aria-live", "polite");
  document.body.appendChild(container);
  return container;
}

export function showToast(message: string, kind: ToastKind = "info", durationMs = 3600): void {
  const host = ensureContainer();
  const el = document.createElement("div");
  el.className = `toast toast-${kind}`;
  el.textContent = message;
  host.appendChild(el);

  requestAnimationFrame(() => el.classList.add("is-visible"));

  const remove = () => {
    el.classList.remove("is-visible");
    window.setTimeout(() => el.remove(), 220);
  };

  el.addEventListener("click", remove);
  window.setTimeout(remove, durationMs);
}
