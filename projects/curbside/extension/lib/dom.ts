import type { SerializedPhoto } from './types.ts';

export function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

export function jitterDelay(minMs = 320, maxMs = 680): Promise<void> {
  const span = Math.max(0, maxMs - minMs);
  return sleep(minMs + Math.floor(Math.random() * (span + 1)));
}

export function isVisible(el: Element | null): el is HTMLElement {
  if (!(el instanceof HTMLElement)) return false;
  const style = window.getComputedStyle(el);
  if (style.display === 'none' || style.visibility === 'hidden' || style.opacity === '0') return false;
  const rect = el.getBoundingClientRect();
  return rect.width > 0 && rect.height > 0;
}

function getAccessibleLabel(el: HTMLElement): string {
  const parts: string[] = [];
  const ariaLabel = el.getAttribute('aria-label');
  if (ariaLabel) parts.push(ariaLabel);
  const placeholder = el.getAttribute('placeholder');
  if (placeholder) parts.push(placeholder);
  const name = el.getAttribute('name');
  if (name) parts.push(name);
  const testId = el.getAttribute('data-testid');
  if (testId) parts.push(testId);

  const labelledBy = el.getAttribute('aria-labelledby');
  if (labelledBy) {
    for (const id of labelledBy.split(/\s+/)) {
      const ref = document.getElementById(id);
      if (ref?.textContent) parts.push(ref.textContent);
    }
  }

  if (el.id) {
    const label = document.querySelector(`label[for="${CSS.escape(el.id)}"]`);
    if (label?.textContent) parts.push(label.textContent);
  }

  const wrappingLabel = el.closest('label');
  if (wrappingLabel?.textContent) parts.push(wrappingLabel.textContent);

  return parts.join(' ').replace(/\s+/g, ' ').trim();
}

export function findInputField(
  patterns: RegExp[],
  selector = 'input:not([type="hidden"]):not([type="file"]):not([type="checkbox"]):not([type="radio"]):not([type="submit"]), textarea',
): HTMLInputElement | HTMLTextAreaElement | null {
  const candidates = Array.from(document.querySelectorAll(selector)).filter(isVisible);
  for (const pattern of patterns) {
    for (const el of candidates) {
      if (pattern.test(getAccessibleLabel(el))) {
        return el as HTMLInputElement | HTMLTextAreaElement;
      }
    }
  }
  return null;
}

export function findContentEditable(patterns: RegExp[]): HTMLElement | null {
  const candidates = Array.from(
    document.querySelectorAll('[contenteditable="true"], [role="textbox"]'),
  ).filter(isVisible);
  for (const pattern of patterns) {
    for (const el of candidates) {
      if (pattern.test(getAccessibleLabel(el))) return el;
    }
  }
  return candidates[0] ?? null;
}

export function setReactInputValue(el: HTMLInputElement | HTMLTextAreaElement, value: string): void {
  el.focus();
  const proto =
    el instanceof HTMLTextAreaElement
      ? window.HTMLTextAreaElement.prototype
      : window.HTMLInputElement.prototype;
  const nativeSetter = Object.getOwnPropertyDescriptor(proto, 'value')?.set;
  if (nativeSetter) {
    nativeSetter.call(el, value);
  } else {
    el.value = value;
  }
  el.dispatchEvent(new Event('input', { bubbles: true }));
  el.dispatchEvent(new Event('change', { bubbles: true }));
  el.dispatchEvent(new Event('blur', { bubbles: true }));
}

export function setLexicalOrEditableText(el: HTMLElement, text: string): boolean {
  el.focus();
  const selection = window.getSelection();
  if (selection) {
    const range = document.createRange();
    range.selectNodeContents(el);
    selection.removeAllRanges();
    selection.addRange(range);
  }

  // Try Lexical-friendly synthetic paste first, then execCommand insertText fallback.
  try {
    const dt = new DataTransfer();
    dt.setData('text/plain', text);
    const pasteEvent = new ClipboardEvent('paste', {
      bubbles: true,
      cancelable: true,
      clipboardData: dt,
    });
    el.dispatchEvent(pasteEvent);
    if ((el.textContent ?? '').trim().includes(text.slice(0, 12).trim())) {
      return true;
    }
  } catch {
    // Fall through to execCommand.
  }

  try {
    document.execCommand('insertText', false, text);
    el.dispatchEvent(
      new InputEvent('input', {
        bubbles: true,
        inputType: 'insertText',
        data: text,
      }),
    );
    return (el.textContent ?? '').trim().length > 0;
  } catch {
    return false;
  }
}

export async function dataUrlToFile(photo: SerializedPhoto): Promise<File> {
  const res = await fetch(photo.dataUrl);
  const blob = await res.blob();
  return new File([blob], photo.name, { type: blob.type || 'image/jpeg' });
}

export async function injectPhotos(photos: SerializedPhoto[]): Promise<boolean> {
  if (photos.length === 0) return false;
  const inputs = Array.from(document.querySelectorAll<HTMLInputElement>('input[type="file"]'));
  const target =
    inputs.find((i) => (i.accept || '').includes('image')) ??
    inputs.find((i) => i.multiple) ??
    inputs[0];
  if (!target) return false;

  const dt = new DataTransfer();
  for (const photo of photos) {
    dt.items.add(await dataUrlToFile(photo));
  }
  target.files = dt.files;
  target.dispatchEvent(new Event('input', { bubbles: true }));
  target.dispatchEvent(new Event('change', { bubbles: true }));
  return true;
}

export function findActionButton(patterns: RegExp[]): HTMLElement | null {
  const candidates = Array.from(
    document.querySelectorAll('button, [role="button"], a, input[type="submit"], input[type="button"]'),
  ).filter(isVisible);
  for (const pattern of patterns) {
    for (const el of candidates) {
      const label = `${getAccessibleLabel(el)} ${(el.textContent ?? '').trim()} ${(el as HTMLInputElement).value ?? ''}`.trim();
      if (pattern.test(label)) return el;
    }
  }
  return null;
}

export function highlightElement(el: HTMLElement, badgeText: string): void {
  document.querySelectorAll('.curbside-highlight-badge').forEach((n) => n.remove());
  el.scrollIntoView({ behavior: 'smooth', block: 'center' });
  el.style.outline = '4px solid #156c47';
  el.style.outlineOffset = '3px';
  el.style.boxShadow = '0 0 0 8px rgba(21, 108, 71, 0.25)';

  const badge = document.createElement('div');
  badge.className = 'curbside-highlight-badge';
  badge.textContent = badgeText;
  Object.assign(badge.style, {
    position: 'fixed',
    top: '14px',
    left: '50%',
    transform: 'translateX(-50%)',
    zIndex: '2147483647',
    background: '#156c47',
    color: '#ffffff',
    padding: '10px 18px',
    borderRadius: '999px',
    fontWeight: '700',
    fontSize: '16px',
    fontFamily: '-apple-system, BlinkMacSystemFont, Segoe UI, sans-serif',
    boxShadow: '0 6px 20px rgba(0,0,0,0.25)',
  });
  document.body.appendChild(badge);
  window.setTimeout(() => badge.remove(), 12000);
}

export function collectSanitizedDomDiagnostic(): string {
  const controls = Array.from(
    document.querySelectorAll('input, textarea, select, [contenteditable="true"], [role="combobox"], [role="textbox"], button, [role="button"]'),
  )
    .filter(isVisible)
    .slice(0, 80)
    .map((el) => ({
      tag: el.tagName.toLowerCase(),
      type: el.getAttribute('type') ?? undefined,
      role: el.getAttribute('role') ?? undefined,
      name: el.getAttribute('name') ?? undefined,
      ariaLabel: el.getAttribute('aria-label') ?? undefined,
      placeholder: el.getAttribute('placeholder') ?? undefined,
      text:
        el.tagName === 'BUTTON' || el.getAttribute('role') === 'button'
          ? (el.textContent ?? '').replace(/\s+/g, ' ').trim().slice(0, 40)
          : undefined,
    }));

  return JSON.stringify(
    {
      origin: window.location.origin,
      pathname: window.location.pathname,
      controlCount: controls.length,
      controls,
    },
    null,
    2,
  );
}
