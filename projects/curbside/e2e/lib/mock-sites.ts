import type { BrowserContext, Route } from '@playwright/test';
import { PLATFORMS, type Platform } from '../../shared/types.ts';

export const MOCK_LIVE_URLS: Record<Platform, string> = {
  facebook: 'https://www.facebook.com/marketplace/item/999000111222/',
  nextdoor: 'https://nextdoor.com/for_sale_and_free/abc12345-6789/',
  craigslist: 'https://sfbay.craigslist.org/sfc/tls/d/item/7890123456.html',
  ebay: 'https://www.ebay.com/itm/296123456789',
};

export interface MockMarketplacesOptions {
  /** Platforms whose create/edit page serves a broken DOM with missing Title & Description selectors. */
  brokenPlatforms?: Platform[];
  /** When true (and `brokenPlatforms` is omitted), breaks all 4 platforms. */
  brokenMode?: boolean;
}

export interface CapturedPhotoMeta {
  name: string;
  size: number;
  type: string;
  isJpeg: boolean;
}

export interface CapturedSubmission {
  platform: Platform;
  title: string;
  price: string;
  description: string;
  photoCount: number;
  photos: CapturedPhotoMeta[];
  liveUrl: string;
  submittedAt: string;
  /** Facebook-specific: tracks whether Lexical editor received synthetic `paste` or `input`. */
  editorEvent?: string;
  /** Craigslist-specific: posting type selected on Step 1. */
  postingType?: string;
}

export interface CapturedDelistAction {
  platform: Platform;
  action: string;
  url: string;
  clickedAt: string;
}

export interface MockMarketplacesHandle {
  getCapturedSubmissions(platform?: Platform): CapturedSubmission[];
  getDelistActions(platform?: Platform): CapturedDelistAction[];
  setBrokenPlatforms(platforms: Platform[]): void;
  reset(): void;
  readonly liveUrls: Record<Platform, string>;
}

interface CraigslistDraft {
  postingType: string;
  title: string;
  price: string;
  description: string;
  photos: CapturedPhotoMeta[];
}

const MARKETPLACE_ROUTE_REGEX =
  /^https:\/\/((www\.)?facebook\.com|(www\.)?nextdoor\.com|[a-z0-9-]+\.craigslist\.org|(www\.)?ebay\.com)(\/|$)/i;

function escapeHtml(text: string): string {
  return text
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

const SHARED_STYLES = `
  body { font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif; margin: 24px; color: #1c1e21; background: #f5f6f8; }
  main { max-width: 760px; margin: 0 auto; background: #fff; border: 1px solid #dadde1; border-radius: 10px; padding: 24px; }
  h1 { margin-top: 0; font-size: 22px; }
  .field { margin-bottom: 16px; display: flex; flex-direction: column; gap: 6px; }
  label { font-weight: 600; font-size: 14px; }
  input[type="text"], input[type="number"], textarea, select {
    width: 100%; box-sizing: border-box; padding: 10px 12px; border: 1px solid #bcc0c4;
    border-radius: 6px; font-size: 15px; min-height: 40px; background: #fff;
  }
  textarea { min-height: 110px; }
  [contenteditable="true"] {
    width: 100%; box-sizing: border-box; min-height: 110px; padding: 10px 12px;
    border: 1px solid #bcc0c4; border-radius: 6px; font-size: 15px; background: #fff; white-space: pre-wrap;
  }
  [role="combobox"] {
    padding: 10px 12px; border: 1px solid #bcc0c4; border-radius: 6px; background: #f8f9fa; color: #606770;
  }
  button {
    padding: 10px 18px; border-radius: 6px; border: 1px solid #0866ff; background: #0866ff;
    color: #fff; font-size: 15px; font-weight: 600; cursor: pointer; margin-right: 8px;
  }
  button.secondary { background: #e4e6eb; border-color: #ccd0d5; color: #1c1e21; }
  button.danger { background: #d93025; border-color: #d93025; color: #fff; }
  .hidden-file-input { position: absolute; width: 1px; height: 1px; opacity: 0; overflow: hidden; clip: rect(0,0,0,0); }
  .photo-dropzone { border: 2px dashed #bcc0c4; border-radius: 8px; padding: 14px; text-align: center; cursor: pointer; display: block; }
  .photo-previews { display: flex; flex-wrap: wrap; gap: 10px; margin-top: 10px; }
  .photo-item { border: 1px solid #dadde1; border-radius: 6px; padding: 8px; font-size: 13px; background: #f8f9fa; display: flex; flex-direction: column; gap: 4px; }
  .photo-item img { width: 96px; height: 64px; object-fit: cover; border-radius: 4px; }
  .preview-box { margin-top: 16px; padding: 12px; border-radius: 8px; background: #f0f2f5; font-size: 14px; }
  .status-banner { margin-top: 12px; padding: 10px 12px; border-radius: 6px; background: #e7f3ff; color: #084298; font-weight: 600; }
`;

/**
 * Shared client-side helper injected into mock create/photo pages.
 * Reads actual File objects from `<input type="file">`, synchronously renders preview metadata
 * (`data-testid="photo-count"`, `data-testid="photo-preview-item"`, `data-file-name`, `data-file-size`),
 * and verifies JPEG magic bytes (`0xFF 0xD8`) asynchronously before submission.
 */
const PHOTO_TRACKER_SCRIPT = `
  function bindPhotoInput(inputEl, previewsEl, state) {
    state.photos = [];
    state.photoReadPromise = Promise.resolve();
    if (!inputEl || !previewsEl) return;

    inputEl.addEventListener('change', () => {
      const files = Array.from(inputEl.files || []);
      previewsEl.innerHTML = '';
      previewsEl.dataset.photoCount = String(files.length);

      const countEl = document.createElement('div');
      countEl.dataset.testid = 'photo-count';
      countEl.textContent = files.length + ' photo(s) attached';
      previewsEl.appendChild(countEl);

      state.photos = files.map((file) => ({
        name: file.name,
        size: file.size,
        type: file.type || 'application/octet-stream',
        isJpeg: false,
      }));

      const itemEls = files.map((file) => {
        const card = document.createElement('div');
        card.className = 'photo-item';
        card.dataset.testid = 'photo-preview-item';
        card.dataset.fileName = file.name;
        card.dataset.fileSize = String(file.size);
        card.dataset.fileType = file.type || '';
        const img = document.createElement('img');
        img.alt = file.name;
        try { img.src = URL.createObjectURL(file); } catch {}
        const label = document.createElement('span');
        label.textContent = file.name + ' (' + file.size + ' bytes)';
        card.appendChild(img);
        card.appendChild(label);
        previewsEl.appendChild(card);
        return card;
      });

      state.photoReadPromise = Promise.all(
        files.map(async (file, idx) => {
          try {
            const bytes = new Uint8Array(await file.arrayBuffer());
            const isJpeg = bytes.length >= 2 && bytes[0] === 0xff && bytes[1] === 0xd8;
            state.photos[idx].isJpeg = isJpeg;
            itemEls[idx].dataset.validJpeg = String(isJpeg);
          } catch {
            itemEls[idx].dataset.validJpeg = 'false';
          }
        })
      );
    });
  }
`;

function renderDelistScript(platform: Platform): string {
  return `
    <script>
      document.querySelectorAll('[data-delist-btn]').forEach((btn) => {
        btn.addEventListener('click', async () => {
          const action = (btn.textContent || '').trim();
          await fetch('/__curbside_mock__/delist', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ platform: ${JSON.stringify(platform)}, action, url: window.location.href }),
          });
          const status = document.getElementById('delist-status');
          if (status) {
            status.hidden = false;
            status.dataset.delistAction = action;
            status.textContent = 'Recorded action: ' + action;
          }
        });
      });
    </script>
  `;
}

function renderBrokenCreatePage(platform: Platform): string {
  const titleByPlatform: Record<Platform, string> = {
    facebook: 'Facebook Marketplace — Redesigned Form',
    nextdoor: 'Nextdoor For Sale & Free — Redesigned Form',
    craigslist: 'Craigslist — Redesigned Form',
    ebay: 'eBay Sell — Redesigned Form',
  };

  // Omit Title & Description matching selectors (and any contenteditable/textbox) so
  // adapters report missingFields cleanly while collectSanitizedDomDiagnostic() still sees real controls.
  const keepPriceAndPhotos = platform !== 'craigslist';

  return `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8" />
  <title>${titleByPlatform[platform]}</title>
  <style>${SHARED_STYLES}</style>
</head>
<body>
  <main data-mock-platform="${platform}" data-broken-mode="true">
    <h1>${titleByPlatform[platform]}</h1>
    <div class="field">
      <label for="opaque-hdr">Item Headline</label>
      <input id="opaque-hdr" type="text" name="x_hdr_v4" aria-label="Headline v4" placeholder="Opaque heading field" />
    </div>
    ${
      keepPriceAndPhotos
        ? `<div class="field">
            <label for="broken-price">Price</label>
            <input id="broken-price" type="text" aria-label="Price" />
          </div>
          <div class="field">
            <input id="broken-photo-input" class="hidden-file-input" type="file" accept="image/*" multiple />
            <label class="photo-dropzone" for="broken-photo-input">Add photos</label>
            <div id="photo-previews" class="photo-previews" data-testid="photo-previews" data-photo-count="0"></div>
          </div>`
        : ''
    }
    <div class="field">
      <span>Summary Canvas</span>
      <div class="opaque-editor" data-widget="shadow-canvas-v4" style="min-height:80px;border:1px solid #ccc;padding:8px;">
        Custom non-textbox canvas widget
      </div>
    </div>
    <button type="button" data-testid="broken-publish-btn">Publish</button>
  </main>
</body>
</html>`;
}

function renderFacebookCreatePage(): string {
  return `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8" />
  <title>Facebook Marketplace — Item for Sale</title>
  <style>${SHARED_STYLES}</style>
</head>
<body>
  <main role="main" aria-label="Marketplace Create Listing" data-mock-platform="facebook">
    <h1>Item for Sale</h1>
    <div class="field">
      <input id="fb-photo-input" class="hidden-file-input" type="file" accept="image/*" multiple />
      <label class="photo-dropzone" for="fb-photo-input">Add photos (hidden file input)</label>
      <div id="photo-previews" class="photo-previews" data-testid="photo-previews" data-photo-count="0"></div>
    </div>
    <div class="field">
      <label for="fb-title">Title</label>
      <input id="fb-title" type="text" aria-label="Title" autocomplete="off" />
    </div>
    <div class="field">
      <label for="fb-price">Price</label>
      <input id="fb-price" type="text" aria-label="Price" inputmode="numeric" autocomplete="off" />
    </div>
    <div class="field">
      <span>Category</span>
      <div role="combobox" aria-label="Category" aria-expanded="false" tabindex="0">Select category</div>
    </div>
    <div class="field">
      <span>Condition</span>
      <div role="combobox" aria-label="Condition" aria-expanded="false" tabindex="0">Select condition</div>
    </div>
    <div class="field">
      <label for="fb-description-editor">Description</label>
      <div
        id="fb-description-editor"
        contenteditable="true"
        role="textbox"
        aria-label="Description"
        aria-multiline="true"
        spellcheck="true"
        data-lexical-editor="true"
      ><p dir="ltr"><br /></p></div>
    </div>
    <div>
      <button id="fb-publish-btn" type="button" data-testid="fb-publish-btn">Publish</button>
    </div>
    <section class="preview-box" aria-label="Live Preview">
      <strong>Preview</strong>
      <div data-testid="fb-preview-title"></div>
      <div data-testid="fb-preview-price"></div>
      <pre data-testid="fb-preview-description" style="white-space:pre-wrap;margin:6px 0 0;"></pre>
    </section>
  </main>
  <script>
    ${PHOTO_TRACKER_SCRIPT}
    (() => {
      const state = {
        title: '',
        price: '',
        description: '',
        editorEvent: '',
        photos: [],
        photoReadPromise: Promise.resolve(),
      };

      const titleEl = document.getElementById('fb-title');
      const priceEl = document.getElementById('fb-price');
      const descEl = document.getElementById('fb-description-editor');
      const previewTitle = document.querySelector('[data-testid="fb-preview-title"]');
      const previewPrice = document.querySelector('[data-testid="fb-preview-price"]');
      const previewDesc = document.querySelector('[data-testid="fb-preview-description"]');

      bindPhotoInput(
        document.getElementById('fb-photo-input'),
        document.getElementById('photo-previews'),
        state
      );

      function renderPreview() {
        previewTitle.textContent = state.title;
        previewPrice.textContent = state.price ? '$' + state.price : '';
        previewDesc.textContent = state.description;
      }

      // React-like controlled input listeners: state only updates on real input/change events.
      titleEl.addEventListener('input', (e) => {
        state.title = e.target.value;
        titleEl.dataset.reactSynced = 'true';
        renderPreview();
      });
      priceEl.addEventListener('input', (e) => {
        state.price = e.target.value;
        priceEl.dataset.reactSynced = 'true';
        renderPreview();
      });

      // Lexical-like editor state tracking: handles synthetic ClipboardEvent('paste') and fallback 'input'.
      descEl.addEventListener('paste', (e) => {
        const text = e.clipboardData ? e.clipboardData.getData('text/plain') : '';
        if (!text) return;
        e.preventDefault();
        descEl.innerHTML = '';
        const lines = text.split('\\n');
        lines.forEach((line, idx) => {
          if (idx > 0) descEl.appendChild(document.createTextNode('\\n'));
          const p = document.createElement('p');
          p.setAttribute('dir', 'ltr');
          if (line.length > 0) {
            const span = document.createElement('span');
            span.setAttribute('data-lexical-text', 'true');
            span.textContent = line;
            p.appendChild(span);
          } else {
            p.appendChild(document.createElement('br'));
          }
          descEl.appendChild(p);
        });
        state.description = text;
        state.editorEvent = 'paste';
        descEl.dataset.lexicalEvent = 'paste';
        renderPreview();
      });

      descEl.addEventListener('input', () => {
        state.description = (descEl.innerText || descEl.textContent || '').trim();
        if (!state.editorEvent) state.editorEvent = 'input';
        descEl.dataset.lexicalEvent = state.editorEvent;
        renderPreview();
      });

      document.getElementById('fb-publish-btn').addEventListener('click', async () => {
        await state.photoReadPromise;
        await fetch('/__curbside_mock__/submit', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            platform: 'facebook',
            title: state.title,
            price: state.price,
            description: state.description,
            photos: state.photos,
            editorEvent: state.editorEvent,
          }),
        });
        window.location.href = ${JSON.stringify(MOCK_LIVE_URLS.facebook)};
      });
    })();
  </script>
</body>
</html>`;
}

function renderFacebookLivePage(sub?: CapturedSubmission): string {
  return `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8" />
  <title>Facebook Marketplace Listing</title>
  <style>${SHARED_STYLES}</style>
</head>
<body>
  <main role="main" data-mock-platform="facebook" data-page-kind="live">
    <h1>${escapeHtml(sub?.title || 'Marketplace Listing')}</h1>
    <p data-testid="live-price">${sub?.price ? `$${escapeHtml(sub.price)}` : ''}</p>
    <p data-testid="live-description">${escapeHtml(sub?.description || '')}</p>
    <p data-testid="live-photo-count">${sub ? `${sub.photoCount} photo(s)` : ''}</p>
    <div>
      <button type="button" data-delist-btn data-testid="fb-mark-sold-btn">Mark as sold</button>
      <button type="button" class="danger" data-delist-btn data-testid="fb-delete-btn">Delete</button>
    </div>
    <div id="delist-status" class="status-banner" data-testid="delist-status" hidden></div>
  </main>
  ${renderDelistScript('facebook')}
</body>
</html>`;
}

function renderNextdoorCreatePage(): string {
  return `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8" />
  <title>Nextdoor — For Sale &amp; Free</title>
  <style>${SHARED_STYLES}</style>
</head>
<body>
  <main role="dialog" aria-label="Create a listing" data-mock-platform="nextdoor">
    <h1>Sell or give away an item</h1>
    <div class="field">
      <label for="nd-photo-input">Photos</label>
      <input id="nd-photo-input" type="file" accept="image/*" multiple />
      <div id="photo-previews" class="photo-previews" data-testid="photo-previews" data-photo-count="0"></div>
    </div>
    <div class="field">
      <label for="nd-title">Title</label>
      <input id="nd-title" type="text" aria-label="Title" placeholder="What are you selling?" />
    </div>
    <div class="field">
      <label for="nd-price">Price</label>
      <input id="nd-price" type="text" aria-label="Price" placeholder="$0" />
    </div>
    <div class="field">
      <label for="nd-description">Description</label>
      <textarea id="nd-description" aria-label="Description" placeholder="Describe your item"></textarea>
    </div>
    <div>
      <button id="nd-post-btn" type="button" data-testid="nd-post-btn">Post</button>
    </div>
  </main>
  <script>
    ${PHOTO_TRACKER_SCRIPT}
    (() => {
      const state = { photos: [], photoReadPromise: Promise.resolve() };
      bindPhotoInput(
        document.getElementById('nd-photo-input'),
        document.getElementById('photo-previews'),
        state
      );
      document.getElementById('nd-post-btn').addEventListener('click', async () => {
        await state.photoReadPromise;
        await fetch('/__curbside_mock__/submit', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            platform: 'nextdoor',
            title: document.getElementById('nd-title').value,
            price: document.getElementById('nd-price').value,
            description: document.getElementById('nd-description').value,
            photos: state.photos,
          }),
        });
        window.location.href = ${JSON.stringify(MOCK_LIVE_URLS.nextdoor)};
      });
    })();
  </script>
</body>
</html>`;
}

function renderNextdoorLivePage(sub?: CapturedSubmission): string {
  return `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8" />
  <title>Nextdoor — Listing</title>
  <style>${SHARED_STYLES}</style>
</head>
<body>
  <main data-mock-platform="nextdoor" data-page-kind="live">
    <h1>${escapeHtml(sub?.title || 'Nextdoor Listing')}</h1>
    <p data-testid="live-price">${sub?.price ? `$${escapeHtml(sub.price)}` : ''}</p>
    <p data-testid="live-description">${escapeHtml(sub?.description || '')}</p>
    <p data-testid="live-photo-count">${sub ? `${sub.photoCount} photo(s)` : ''}</p>
    <div>
      <button type="button" data-delist-btn data-testid="nd-mark-sold-btn">Mark sold</button>
      <button type="button" class="danger" data-delist-btn data-testid="nd-delete-btn">Delete</button>
    </div>
    <div id="delist-status" class="status-banner" data-testid="delist-status" hidden></div>
  </main>
  ${renderDelistScript('nextdoor')}
</body>
</html>`;
}

function renderCraigslistStep1Page(): string {
  return `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8" />
  <title>craigslist — choose posting type</title>
  <style>${SHARED_STYLES}</style>
</head>
<body>
  <main data-mock-platform="craigslist" data-cl-step="1">
    <h1>what type of posting is this:</h1>
    <form id="cl-type-form">
      <div class="field">
        <label><input type="radio" name="id" value="fso" /> for sale by owner</label>
        <label><input type="radio" name="id" value="fsd" /> for sale by dealer</label>
        <label><input type="radio" name="id" value="wan" /> wanted by owner</label>
      </div>
      <button type="submit" data-testid="cl-continue-btn">Continue</button>
    </form>
  </main>
  <script>
    document.getElementById('cl-type-form').addEventListener('submit', async (e) => {
      e.preventDefault();
      const selected = document.querySelector('input[name="id"]:checked');
      await fetch('/__curbside_mock__/cl-step1', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ postingType: selected ? selected.value : 'fso' }),
      });
      window.location.href = 'https://post.craigslist.org/k/mock-item/edit';
    });
  </script>
</body>
</html>`;
}

function renderCraigslistStep2FormPage(): string {
  return `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8" />
  <title>craigslist — create posting</title>
  <style>${SHARED_STYLES}</style>
</head>
<body>
  <main data-mock-platform="craigslist" data-cl-step="2">
    <h1>for sale by owner — posting details</h1>
    <form id="cl-edit-form">
      <div class="field">
        <label for="PostingTitle">posting title</label>
        <input id="PostingTitle" name="PostingTitle" type="text" aria-label="Posting Title" maxlength="70" />
      </div>
      <div class="field">
        <label for="price">price</label>
        <input id="price" name="price" type="text" aria-label="Price" />
      </div>
      <div class="field">
        <label for="postal">postal code</label>
        <input id="postal" name="postal" type="text" aria-label="Postal code" value="94107" />
      </div>
      <div class="field">
        <label for="PostingBody">description</label>
        <textarea id="PostingBody" name="PostingBody" aria-label="Description"></textarea>
      </div>
      <button type="submit" data-testid="cl-continue-btn">Continue</button>
    </form>
  </main>
  <script>
    document.getElementById('cl-edit-form').addEventListener('submit', async (e) => {
      e.preventDefault();
      await fetch('/__curbside_mock__/cl-step2', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          title: document.getElementById('PostingTitle').value,
          price: document.getElementById('price').value,
          description: document.getElementById('PostingBody').value,
        }),
      });
      window.location.href = 'https://post.craigslist.org/k/mock-item/images';
    });
  </script>
</body>
</html>`;
}

function renderCraigslistStep3PhotosPage(): string {
  return `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8" />
  <title>craigslist — add images</title>
  <style>${SHARED_STYLES}</style>
</head>
<body>
  <main data-mock-platform="craigslist" data-cl-step="3">
    <h1>Add Images</h1>
    <div class="field">
      <label for="cl-photo-input">Upload images</label>
      <input id="cl-photo-input" name="file" type="file" accept="image/*" multiple />
      <div id="photo-previews" class="photo-previews" data-testid="photo-previews" data-photo-count="0"></div>
    </div>
    <button id="cl-done-images-btn" type="button" data-testid="cl-done-images-btn">Done with Images</button>
  </main>
  <script>
    ${PHOTO_TRACKER_SCRIPT}
    (() => {
      const state = { photos: [], photoReadPromise: Promise.resolve() };
      bindPhotoInput(
        document.getElementById('cl-photo-input'),
        document.getElementById('photo-previews'),
        state
      );
      document.getElementById('cl-done-images-btn').addEventListener('click', async () => {
        await state.photoReadPromise;
        await fetch('/__curbside_mock__/cl-step3', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ photos: state.photos }),
        });
        window.location.href = 'https://post.craigslist.org/k/mock-item/preview';
      });
    })();
  </script>
</body>
</html>`;
}

function renderCraigslistStep4PreviewPage(draft: CraigslistDraft): string {
  return `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8" />
  <title>craigslist — unpublished draft</title>
  <style>${SHARED_STYLES}</style>
</head>
<body>
  <main data-mock-platform="craigslist" data-cl-step="4">
    <h1>this is an unpublished draft</h1>
    <div class="preview-box">
      <div data-testid="cl-preview-title"><strong>${escapeHtml(draft.title)}</strong></div>
      <div data-testid="cl-preview-price">$${escapeHtml(draft.price)}</div>
      <pre data-testid="cl-preview-description" style="white-space:pre-wrap;">${escapeHtml(draft.description)}</pre>
      <div data-testid="cl-preview-photo-count">${draft.photos.length} photo(s)</div>
    </div>
    <div style="margin-top:16px;">
      <button id="cl-publish-btn" type="button" data-testid="cl-publish-btn">Publish</button>
    </div>
  </main>
  <script>
    document.getElementById('cl-publish-btn').addEventListener('click', async () => {
      await fetch('/__curbside_mock__/cl-publish', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: '{}',
      });
      window.location.href = ${JSON.stringify(MOCK_LIVE_URLS.craigslist)};
    });
  </script>
</body>
</html>`;
}

function renderCraigslistLivePage(sub?: CapturedSubmission): string {
  return `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8" />
  <title>craigslist — ${escapeHtml(sub?.title || 'live posting')}</title>
  <style>${SHARED_STYLES}</style>
</head>
<body>
  <main data-mock-platform="craigslist" data-page-kind="live">
    <h1>${escapeHtml(sub?.title || 'Craigslist Posting')}</h1>
    <p data-testid="live-price">${sub?.price ? `$${escapeHtml(sub.price)}` : ''}</p>
    <p data-testid="live-description">${escapeHtml(sub?.description || '')}</p>
    <p data-testid="live-photo-count">${sub ? `${sub.photoCount} photo(s)` : ''}</p>
    <div>
      <button type="button" class="danger" data-delist-btn data-testid="cl-delete-btn">delete this posting</button>
    </div>
    <div id="delist-status" class="status-banner" data-testid="delist-status" hidden></div>
  </main>
  ${renderDelistScript('craigslist')}
</body>
</html>`;
}

function renderEbayCreatePage(): string {
  return `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8" />
  <title>eBay — Create your listing</title>
  <style>${SHARED_STYLES}</style>
</head>
<body>
  <main aria-label="Create your listing" data-mock-platform="ebay">
    <h1>Create your listing</h1>
    <div class="field">
      <label for="ebay-photo-input">Photos &amp; video</label>
      <input id="ebay-photo-input" type="file" accept="image/*" multiple />
      <div id="photo-previews" class="photo-previews" data-testid="photo-previews" data-photo-count="0"></div>
    </div>
    <div class="field">
      <label for="ebay-title">Title</label>
      <input id="ebay-title" type="text" aria-label="Title" placeholder="Tell us what you're selling" maxlength="80" />
    </div>
    <div class="field">
      <label for="ebay-price">Price</label>
      <input id="ebay-price" type="text" aria-label="Price" placeholder="Buy It Now price" />
    </div>
    <div class="field">
      <label for="ebay-description">Description</label>
      <textarea id="ebay-description" aria-label="Description"></textarea>
    </div>
    <div>
      <button id="ebay-list-btn" type="button" data-testid="ebay-list-btn">List it</button>
    </div>
  </main>
  <script>
    ${PHOTO_TRACKER_SCRIPT}
    (() => {
      const state = { photos: [], photoReadPromise: Promise.resolve() };
      bindPhotoInput(
        document.getElementById('ebay-photo-input'),
        document.getElementById('photo-previews'),
        state
      );
      document.getElementById('ebay-list-btn').addEventListener('click', async () => {
        await state.photoReadPromise;
        await fetch('/__curbside_mock__/submit', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            platform: 'ebay',
            title: document.getElementById('ebay-title').value,
            price: document.getElementById('ebay-price').value,
            description: document.getElementById('ebay-description').value,
            photos: state.photos,
          }),
        });
        window.location.href = ${JSON.stringify(MOCK_LIVE_URLS.ebay)};
      });
    })();
  </script>
</body>
</html>`;
}

function renderEbayLivePage(sub?: CapturedSubmission): string {
  return `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8" />
  <title>eBay — ${escapeHtml(sub?.title || 'Item')}</title>
  <style>${SHARED_STYLES}</style>
</head>
<body>
  <main data-mock-platform="ebay" data-page-kind="live">
    <h1>${escapeHtml(sub?.title || 'eBay Listing')}</h1>
    <p data-testid="live-price">${sub?.price ? `$${escapeHtml(sub.price)}` : ''}</p>
    <p data-testid="live-description">${escapeHtml(sub?.description || '')}</p>
    <p data-testid="live-photo-count">${sub ? `${sub.photoCount} photo(s)` : ''}</p>
    <div>
      <button type="button" class="danger" data-delist-btn data-testid="ebay-end-listing-btn">End listing</button>
    </div>
    <div id="delist-status" class="status-banner" data-testid="delist-status" hidden></div>
  </main>
  ${renderDelistScript('ebay')}
</body>
</html>`;
}

async function fulfillHtml(route: Route, html: string, status = 200): Promise<void> {
  await route.fulfill({
    status,
    contentType: 'text/html; charset=utf-8',
    body: html,
  });
}

async function fulfillJson(route: Route, data: unknown, status = 200): Promise<void> {
  await route.fulfill({
    status,
    contentType: 'application/json; charset=utf-8',
    body: JSON.stringify(data),
  });
}

function parseJsonBody(route: Route): Record<string, unknown> {
  try {
    const parsed = route.request().postDataJSON();
    return parsed && typeof parsed === 'object' ? (parsed as Record<string, unknown>) : {};
  } catch {
    return {};
  }
}

function normalizePhotos(raw: unknown): CapturedPhotoMeta[] {
  if (!Array.isArray(raw)) return [];
  return raw
    .filter((p): p is Record<string, unknown> => Boolean(p && typeof p === 'object'))
    .map((p) => ({
      name: String(p.name ?? ''),
      size: Number(p.size ?? 0),
      type: String(p.type ?? ''),
      isJpeg: Boolean(p.isJpeg),
    }));
}

/**
 * Installs deterministic Playwright `context.route(...)` interceptors on the REAL
 * Facebook Marketplace, Nextdoor, Craigslist, and eBay URLs so the unmodified
 * production MV3 extension injects its content scripts naturally with zero external traffic.
 */
export async function installMockMarketplaces(
  context: BrowserContext,
  options: MockMarketplacesOptions = {},
): Promise<MockMarketplacesHandle> {
  const broken = new Set<Platform>(
    options.brokenPlatforms ?? (options.brokenMode ? PLATFORMS : []),
  );
  const submissions: CapturedSubmission[] = [];
  const delistActions: CapturedDelistAction[] = [];
  const latestByPlatform = new Map<Platform, CapturedSubmission>();

  let clDraft: CraigslistDraft = {
    postingType: 'fso',
    title: '',
    price: '',
    description: '',
    photos: [],
  };

  const recordSubmission = (entry: CapturedSubmission) => {
    submissions.push(entry);
    latestByPlatform.set(entry.platform, entry);
  };

  await context.route(MARKETPLACE_ROUTE_REGEX, async (route) => {
    const req = route.request();
    const url = new URL(req.url());
    const host = url.hostname.toLowerCase();
    const pathname = url.pathname;

    // Avoid external favicon/asset noise.
    if (pathname === '/favicon.ico') {
      await route.fulfill({ status: 204, body: '' });
      return;
    }

    // Internal mock state-capture endpoints.
    if (pathname === '/__curbside_mock__/submit' && req.method() === 'POST') {
      const body = parseJsonBody(route);
      const platform = String(body.platform ?? '') as Platform;
      if ((PLATFORMS as readonly string[]).includes(platform)) {
        const photos = normalizePhotos(body.photos);
        recordSubmission({
          platform,
          title: String(body.title ?? ''),
          price: String(body.price ?? ''),
          description: String(body.description ?? ''),
          photoCount: photos.length,
          photos,
          liveUrl: MOCK_LIVE_URLS[platform],
          submittedAt: new Date().toISOString(),
          editorEvent: typeof body.editorEvent === 'string' && body.editorEvent ? body.editorEvent : undefined,
        });
      }
      await fulfillJson(route, { ok: true });
      return;
    }

    if (pathname === '/__curbside_mock__/delist' && req.method() === 'POST') {
      const body = parseJsonBody(route);
      const platform = String(body.platform ?? '') as Platform;
      if ((PLATFORMS as readonly string[]).includes(platform)) {
        delistActions.push({
          platform,
          action: String(body.action ?? ''),
          url: String(body.url ?? req.url()),
          clickedAt: new Date().toISOString(),
        });
      }
      await fulfillJson(route, { ok: true });
      return;
    }

    if (pathname === '/__curbside_mock__/cl-step1' && req.method() === 'POST') {
      const body = parseJsonBody(route);
      clDraft = {
        postingType: String(body.postingType ?? 'fso'),
        title: '',
        price: '',
        description: '',
        photos: [],
      };
      await fulfillJson(route, { ok: true });
      return;
    }

    if (pathname === '/__curbside_mock__/cl-step2' && req.method() === 'POST') {
      const body = parseJsonBody(route);
      clDraft.title = String(body.title ?? '');
      clDraft.price = String(body.price ?? '');
      clDraft.description = String(body.description ?? '');
      await fulfillJson(route, { ok: true });
      return;
    }

    if (pathname === '/__curbside_mock__/cl-step3' && req.method() === 'POST') {
      const body = parseJsonBody(route);
      clDraft.photos = normalizePhotos(body.photos);
      await fulfillJson(route, { ok: true });
      return;
    }

    if (pathname === '/__curbside_mock__/cl-publish' && req.method() === 'POST') {
      recordSubmission({
        platform: 'craigslist',
        title: clDraft.title,
        price: clDraft.price,
        description: clDraft.description,
        photoCount: clDraft.photos.length,
        photos: [...clDraft.photos],
        liveUrl: MOCK_LIVE_URLS.craigslist,
        submittedAt: new Date().toISOString(),
        postingType: clDraft.postingType,
      });
      await fulfillJson(route, { ok: true });
      return;
    }

    // Facebook Marketplace
    if (host === 'www.facebook.com' || host === 'facebook.com') {
      if (pathname.startsWith('/marketplace/create')) {
        await fulfillHtml(
          route,
          broken.has('facebook') ? renderBrokenCreatePage('facebook') : renderFacebookCreatePage(),
        );
        return;
      }
      if (/^\/marketplace\/item\/\d+/i.test(pathname) || pathname.startsWith('/marketplace/you/selling')) {
        await fulfillHtml(route, renderFacebookLivePage(latestByPlatform.get('facebook')));
        return;
      }
      await fulfillHtml(route, '<!doctype html><html><body><h1>Facebook Stub</h1></body></html>');
      return;
    }

    // Nextdoor
    if (host === 'nextdoor.com' || host === 'www.nextdoor.com') {
      const isLiveOrManage =
        /^\/for_sale_and_free\/[a-z0-9-]{8,}/i.test(pathname) ||
        url.searchParams.get('section') === 'your_listings';
      if (isLiveOrManage) {
        await fulfillHtml(route, renderNextdoorLivePage(latestByPlatform.get('nextdoor')));
        return;
      }
      if (pathname.startsWith('/for_sale_and_free')) {
        await fulfillHtml(
          route,
          broken.has('nextdoor') ? renderBrokenCreatePage('nextdoor') : renderNextdoorCreatePage(),
        );
        return;
      }
      await fulfillHtml(route, '<!doctype html><html><body><h1>Nextdoor Stub</h1></body></html>');
      return;
    }

    // Craigslist
    if (host.endsWith('.craigslist.org')) {
      if (host === 'post.craigslist.org') {
        if (pathname === '/' || pathname === '') {
          await fulfillHtml(route, renderCraigslistStep1Page());
          return;
        }
        if (pathname.endsWith('/edit')) {
          await fulfillHtml(
            route,
            broken.has('craigslist') ? renderBrokenCreatePage('craigslist') : renderCraigslistStep2FormPage(),
          );
          return;
        }
        if (pathname.endsWith('/images')) {
          await fulfillHtml(route, renderCraigslistStep3PhotosPage());
          return;
        }
        if (pathname.endsWith('/preview')) {
          await fulfillHtml(route, renderCraigslistStep4PreviewPage(clDraft));
          return;
        }
      }
      if (host === 'accounts.craigslist.org' || /\/\d{8,}\.html$/i.test(pathname)) {
        await fulfillHtml(route, renderCraigslistLivePage(latestByPlatform.get('craigslist')));
        return;
      }
      await fulfillHtml(route, '<!doctype html><html><body><h1>Craigslist Stub</h1></body></html>');
      return;
    }

    // eBay
    if (host === 'www.ebay.com' || host === 'ebay.com') {
      if (pathname.startsWith('/sl/sell')) {
        await fulfillHtml(
          route,
          broken.has('ebay') ? renderBrokenCreatePage('ebay') : renderEbayCreatePage(),
        );
        return;
      }
      if (/^\/itm\/\d+/i.test(pathname) || pathname.startsWith('/sh/lst/')) {
        await fulfillHtml(route, renderEbayLivePage(latestByPlatform.get('ebay')));
        return;
      }
      await fulfillHtml(route, '<!doctype html><html><body><h1>eBay Stub</h1></body></html>');
      return;
    }

    await route.abort();
  });

  return {
    getCapturedSubmissions(platform?: Platform): CapturedSubmission[] {
      const list = platform ? submissions.filter((s) => s.platform === platform) : submissions;
      return list.map((entry) => ({ ...entry, photos: entry.photos.map((p) => ({ ...p })) }));
    },
    getDelistActions(platform?: Platform): CapturedDelistAction[] {
      const list = platform ? delistActions.filter((a) => a.platform === platform) : delistActions;
      return list.map((entry) => ({ ...entry }));
    },
    setBrokenPlatforms(platforms: Platform[]): void {
      broken.clear();
      for (const p of platforms) broken.add(p);
    },
    reset(): void {
      submissions.length = 0;
      delistActions.length = 0;
      latestByPlatform.clear();
      clDraft = { postingType: 'fso', title: '', price: '', description: '', photos: [] };
    },
    liveUrls: { ...MOCK_LIVE_URLS },
  };
}
