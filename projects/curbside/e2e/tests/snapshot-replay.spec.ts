import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  chromium,
  expect,
  test,
  type BrowserContext,
  type Page,
  type Worker,
} from '@playwright/test';
import type { DelistReport, FillPayload, FillReport, SerializedPhoto } from '../../extension/lib/types.ts';
import { createExifTestJpeg } from '../lib/hub-fixture.ts';
import {
  assertSafeButtonLabel,
  deleteScopedTestDraft,
  findScopedTestDraftContainer,
  SafetyViolationError,
  SYNTHETIC_TEST_MARKER,
} from '../live/probe.ts';
import {
  sanitizeDiagnosticJson,
  sanitizeHtmlSnapshot,
} from '../live/sanitize-snapshot.ts';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const EXTENSION_PATH = path.resolve(__dirname, '../../extension/.output/chrome-mv3');
const SNAPSHOTS_DIR = path.resolve(__dirname, '../fixtures/snapshots');

const SNAPSHOT_FILES = [
  'facebook-create.html',
  'facebook-delist.html',
  'nextdoor-create.html',
  'craigslist-form.html',
  'craigslist-photos.html',
  'ebay-create.html',
] as const;

function readSnapshot(name: (typeof SNAPSHOT_FILES)[number]): string {
  return fs.readFileSync(path.join(SNAPSHOTS_DIR, name), 'utf8');
}

async function sendMessageToUrlTab<T>(
  sw: Worker,
  urlPrefix: string,
  message: Record<string, unknown>,
): Promise<T> {
  return sw.evaluate(
    async ({ prefix, msg }) => {
      const tabs = await chrome.tabs.query({});
      const tab = tabs.find((t) => typeof t.url === 'string' && t.url.startsWith(prefix));
      if (!tab?.id) throw new Error(`No tab matched URL prefix: ${prefix}`);
      return chrome.tabs.sendMessage(tab.id, msg);
    },
    { prefix: urlPrefix, msg: message },
  ) as Promise<T>;
}

test.describe('Sanitized DOM Snapshot Replay (Real MV3 Extension)', () => {
  let userDataDir = '';
  let context: BrowserContext;
  let sw: Worker;
  let page: Page;
  let samplePhotos: SerializedPhoto[] = [];
  const snapshotOverrides = new Map<string, string>();

  test.beforeAll(async () => {
    if (!fs.existsSync(path.join(EXTENSION_PATH, 'manifest.json'))) {
      throw new Error(
        `Built MV3 extension not found at ${EXTENSION_PATH}. Run "npm run build:ext" first.`,
      );
    }

    const jpegBuf = await createExifTestJpeg('SNAPSHOT_TEST_TAG');
    const dataUrl = `data:image/jpeg;base64,${jpegBuf.toString('base64')}`;
    samplePhotos = [
      { name: 'photo-1.jpg', dataUrl },
      { name: 'photo-2.jpg', dataUrl },
    ];

    userDataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'curbside-e2e-snap-'));
    context = await chromium.launchPersistentContext(userDataDir, {
      channel: 'chromium',
      headless: true,
      ignoreDefaultArgs: ['--disable-extensions'],
      args: [
        '--headless=new',
        `--disable-extensions-except=${EXTENSION_PATH}`,
        `--load-extension=${EXTENSION_PATH}`,
        '--host-resolver-rules=MAP * ~NOTFOUND , EXCLUDE 127.0.0.1 , EXCLUDE localhost',
      ],
    });

    const workers = context.serviceWorkers();
    sw = workers[0] ?? (await context.waitForEvent('serviceworker'));

    await context.route(/^https:\/\/.*/i, async (route) => {
      const url = route.request().url();
      for (const [prefix, html] of snapshotOverrides.entries()) {
        if (url.startsWith(prefix)) {
          await route.fulfill({
            status: 200,
            contentType: 'text/html; charset=utf-8',
            body: html,
          });
          return;
        }
      }
      await route.fulfill({ status: 204, body: '' });
    });

    page = context.pages()[0] ?? (await context.newPage());
  });

  test.afterAll(async () => {
    try {
      await context?.close();
    } finally {
      if (userDataDir) fs.rmSync(userDataDir, { recursive: true, force: true });
    }
  });

  test('all committed snapshots contain zero scripts, iframes, inline handlers, or data URIs', () => {
    for (const file of SNAPSHOT_FILES) {
      const html = readSnapshot(file);
      expect(html, `${file} must not contain <script>`).not.toMatch(/<script\b/i);
      expect(html, `${file} must not contain <iframe>`).not.toMatch(/<iframe\b/i);
      expect(html, `${file} must not contain inline on* handlers`).not.toMatch(
        /\son[a-z]+\s*=/i,
      );
      expect(html, `${file} must not contain data: URIs`).not.toMatch(/data:/i);
    }
  });

  test('facebook-create.html snapshot fills Photos, Title, Price, and contenteditable Description', async () => {
    const url = 'https://www.facebook.com/marketplace/create/item';
    snapshotOverrides.set(url, readSnapshot('facebook-create.html'));
    await page.goto(url, { waitUntil: 'networkidle' });

    const payload: FillPayload = {
      platform: 'facebook',
      title: 'Honda Self-Propelled Mower',
      priceDollars: '165',
      isFree: false,
      description: 'Starts on first pull.\n\nCondition: Good.\n\nCash or Venmo.',
      condition: 'good',
      category: 'yard',
      photos: samplePhotos,
    };

    const report = await sendMessageToUrlTab<FillReport>(sw, url, {
      type: 'CURBSIDE_FILL',
      payload,
    });

    expect(report.filledFields).toEqual(
      expect.arrayContaining(['Photos', 'Title', 'Price', 'Description']),
    );
    await expect(page.locator('#fb-snap-title')).toHaveValue(payload.title);
    await expect(page.locator('#fb-snap-price')).toHaveValue('165');
    await expect(page.locator('#fb-snap-desc')).toContainText('Starts on first pull.');
    const fileCount = await page
      .locator('input[type="file"]')
      .evaluate((el) => (el as HTMLInputElement).files?.length ?? 0);
    expect(fileCount).toBe(2);
  });

  test('facebook-delist.html snapshot highlights Mark as sold button', async () => {
    const url = 'https://www.facebook.com/marketplace/item/111222333/';
    snapshotOverrides.set(url, readSnapshot('facebook-delist.html'));
    await page.goto(url, { waitUntil: 'networkidle' });

    const report = await sendMessageToUrlTab<DelistReport>(sw, url, {
      type: 'CURBSIDE_HIGHLIGHT_DELIST',
      platform: 'facebook',
    });

    expect(report.found).toBe(true);
    expect(report.label).toBe('Mark as sold');
    await expect(page.locator('.curbside-highlight-badge')).toBeVisible();
    const outlineColor = await page
      .locator('[aria-label="Mark as sold"]')
      .evaluate((el) => window.getComputedStyle(el).outlineColor);
    expect(outlineColor).toBe('rgb(21, 108, 71)');
  });

  test('nextdoor-create.html snapshot fills Photos, Title, Price, and Description', async () => {
    const url = 'https://nextdoor.com/for_sale_and_free/?create=true';
    snapshotOverrides.set(url, readSnapshot('nextdoor-create.html'));
    await page.goto(url, { waitUntil: 'networkidle' });

    const payload: FillPayload = {
      platform: 'nextdoor',
      title: 'Solid Oak Dining Table',
      priceDollars: '220',
      isFree: false,
      description: 'Seats 6 comfortably.\n\nCondition: Like New.',
      condition: 'like_new',
      category: 'furniture',
      photos: samplePhotos,
    };

    const report = await sendMessageToUrlTab<FillReport>(sw, url, {
      type: 'CURBSIDE_FILL',
      payload,
    });

    expect(report.filledFields).toEqual(
      expect.arrayContaining(['Photos', 'Title', 'Price', 'Description']),
    );
    await expect(page.locator('#nd-snap-title')).toHaveValue(payload.title);
    await expect(page.locator('#nd-snap-price')).toHaveValue('220');
    await expect(page.locator('#nd-snap-desc')).toHaveValue(payload.description);
    const fileCount = await page
      .locator('#nd-snap-photos')
      .evaluate((el) => (el as HTMLInputElement).files?.length ?? 0);
    expect(fileCount).toBe(2);
  });

  test('craigslist-form.html & craigslist-photos.html snapshots fill text form and image uploader cleanly', async () => {
    const formUrl = 'https://post.craigslist.org/k/snapshot/edit';
    snapshotOverrides.set(formUrl, readSnapshot('craigslist-form.html'));
    await page.goto(formUrl, { waitUntil: 'networkidle' });

    const payload: FillPayload = {
      platform: 'craigslist',
      title: 'Makita 10-Inch Miter Saw',
      priceDollars: '130',
      isFree: false,
      description: 'Sharp blade included.\n\nCondition: Good.',
      condition: 'good',
      category: 'tools',
      photos: samplePhotos,
    };

    const formReport = await sendMessageToUrlTab<FillReport>(sw, formUrl, {
      type: 'CURBSIDE_FILL',
      payload,
    });
    expect(formReport.filledFields).toEqual(
      expect.arrayContaining(['Title', 'Price', 'Description']),
    );
    expect(formReport.missingFields).toEqual([]);
    await expect(page.locator('#PostingTitle')).toHaveValue(payload.title);
    await expect(page.locator('#price')).toHaveValue('130');
    await expect(page.locator('#PostingBody')).toHaveValue(payload.description);

    const photosUrl = 'https://post.craigslist.org/k/snapshot/images';
    snapshotOverrides.set(photosUrl, readSnapshot('craigslist-photos.html'));
    await page.goto(photosUrl, { waitUntil: 'networkidle' });

    const photosReport = await sendMessageToUrlTab<FillReport>(sw, photosUrl, {
      type: 'CURBSIDE_FILL',
      payload,
    });
    expect(photosReport.filledFields).toEqual(['Photos']);
    const fileCount = await page
      .locator('#cl-snap-file')
      .evaluate((el) => (el as HTMLInputElement).files?.length ?? 0);
    expect(fileCount).toBe(2);
  });

  test('ebay-create.html snapshot fills Photos, Title, Price, and Description', async () => {
    const url = 'https://www.ebay.com/sl/sell';
    snapshotOverrides.set(url, readSnapshot('ebay-create.html'));
    await page.goto(url, { waitUntil: 'networkidle' });

    const payload: FillPayload = {
      platform: 'ebay',
      title: 'Vintage Coleman Lantern 200A',
      priceDollars: '95',
      isFree: false,
      description: 'Clean globe and fount.\n\nCondition: Used / Works.',
      condition: 'used',
      category: 'other',
      photos: samplePhotos,
    };

    const report = await sendMessageToUrlTab<FillReport>(sw, url, {
      type: 'CURBSIDE_FILL',
      payload,
    });

    expect(report.filledFields).toEqual(
      expect.arrayContaining(['Photos', 'Title', 'Price', 'Description']),
    );
    await expect(page.locator('#ebay-snap-title')).toHaveValue(payload.title);
    await expect(page.locator('#ebay-snap-price')).toHaveValue('95');
    await expect(page.locator('#ebay-snap-desc')).toHaveValue(payload.description);
    const fileCount = await page
      .locator('#ebay-snap-photos')
      .evaluate((el) => (el as HTMLInputElement).files?.length ?? 0);
    expect(fileCount).toBe(2);
  });

  test('sanitizeHtmlSnapshot strips PII/scripts while staying replayable through the real extension, and probe safety guard blocks publish buttons', async () => {
    const dirtyFacebookHtml = `<!doctype html>
      <html>
        <head><script>alert("xss")</script></head>
        <body>
          <iframe src="https://evil.example/tracker"></iframe>
          <main role="main">
            <img src="data:image/png;base64,iVBORw0KGgoAAAANSUhEUg==" alt="Rudy Orre avatar" />
            <a href="https://www.facebook.com/profile.php?id=1000123456789">Rudy Orre</a>
            <p>Contact rudy.test@example.com or (415) 555-0199 at 742 Evergreen Terrace, Springfield, CA 94107</p>
            <input type="hidden" name="fb_dtsg" value="AQHsecretCsrfToken12345" />
            <input type="file" accept="image/*" multiple />
            <input id="t" type="text" aria-label="Title" onclick="steal()" />
            <input id="p" type="text" aria-label="Price" />
            <div id="d" contenteditable="true" role="textbox" aria-label="Description"></div>
            <button type="button">Next</button>
          </main>
        </body>
      </html>`;

    const cleanHtml = sanitizeHtmlSnapshot(
      dirtyFacebookHtml,
      'https://www.facebook.com/marketplace/create/item',
      { redactNames: ['Rudy', 'Orre'] },
    );

    expect(cleanHtml).not.toMatch(/<script\b/i);
    expect(cleanHtml).not.toMatch(/<iframe\b/i);
    expect(cleanHtml).not.toMatch(/\sonclick=/i);
    expect(cleanHtml).not.toContain('rudy.test@example.com');
    expect(cleanHtml).not.toContain('555-0199');
    expect(cleanHtml).not.toContain('742 Evergreen Terrace');
    expect(cleanHtml).not.toContain('AQHsecretCsrfToken12345');
    expect(cleanHtml).not.toContain('Rudy');
    expect(cleanHtml).not.toContain('Orre');
    expect(cleanHtml).not.toContain('data:image/png');

    // Replay the sanitized HTML directly through the real MV3 Facebook adapter
    const url = 'https://www.facebook.com/marketplace/create/item';
    snapshotOverrides.set(url, cleanHtml);
    await page.goto(url, { waitUntil: 'networkidle' });

    const report = await sendMessageToUrlTab<FillReport>(sw, url, {
      type: 'CURBSIDE_FILL',
      payload: {
        platform: 'facebook',
        title: 'Sanitized Replay Test Lamp',
        priceDollars: '45',
        isFree: false,
        description: 'Sanitized DOM still fills cleanly.',
        condition: 'good',
        category: 'home',
        photos: samplePhotos,
      } satisfies FillPayload,
    });
    expect(report.filledFields).toEqual(
      expect.arrayContaining(['Photos', 'Title', 'Price', 'Description']),
    );

    // Sanitize diagnostic JSON also redacts personal info
    const cleanDiag = sanitizeDiagnosticJson(
      JSON.stringify({
        origin: 'https://www.facebook.com',
        controls: [{ tag: 'button', text: 'Email rudy@example.com cs_secretToken1234567890' }],
      }),
      { redactNames: ['Rudy'] },
    );
    expect(cleanDiag).not.toContain('rudy@example.com');
    expect(cleanDiag).not.toContain('cs_secretToken1234567890');

    // Live probe publish & bulk-delete safety guard blocks dangerous buttons and permits drafts
    for (const dangerous of [
      'Publish',
      'Publish now',
      'Next',
      'Continue',
      'Post',
      'Post item',
      'Repost',
      'List it',
      'List item',
      'List with displayed fees',
      'List for free',
      'List your item',
      'List',
      'Submit',
      'Complete listing',
      'Create listing',
      'Delete all',
      'Delete selected',
      'Delete 5 drafts',
    ]) {
      expect(() => assertSafeButtonLabel(dangerous), `must block "${dangerous}"`).toThrow(
        SafetyViolationError,
      );
    }
    for (const safe of [
      'Save draft',
      'Save for later',
      'Delete draft',
      'Delete listing',
      'Delete this posting',
      'Discard',
      'Drafts',
      'More',
      'Actions',
    ]) {
      expect(() => assertSafeButtonLabel(safe), `must allow "${safe}"`).not.toThrow();
    }
  });

  test('sanitizeHtmlSnapshot blocks sneaky PII vectors (mailto, tel, /profile.php, JSON data-*, prefilled inputs, nested svg)', () => {
    const sneakyHtml = `<!doctype html>
      <html>
        <body>
          <main
            data-props="{&quot;email&quot;:&quot;hidden@example.com&quot;,&quot;phone&quot;:&quot;4155550199&quot;,&quot;lat&quot;:37.7749,&quot;city&quot;:&quot;San Mateo&quot;}"
            data-pagelet="ProfileCometHeader_1000123456789"
            data-store='{"actor":"SecretSeller","zip":"94107"}'
            data-custom-blob='{"secretToken":"leak_me_please"}'
            data-testid="keep-this-testid"
          >
            <svg><svg><text>svg-secret-name</text></svg><text>outer-svg-secret</text></svg>
            <a href="mailto:rudy.personal@example.com">Email me</a>
            <a href="tel:+14155550199">Call me</a>
            <a href="/profile.php?id=1000123456789">Relative FB profile</a>
            <a href="//www.facebook.com/profile.php?id=1000999888777">Proto-relative FB profile</a>
            <a href="https://l.facebook.com/l.php?u=https%3A%2F%2Fexample.com%2Frudy">Link shim</a>
            <p>
              Plain text leaks: mailto:encoded%40example.com, tel:+442079460958, tel:555-0199,
              /profile.php?id=1000555666777, //www.facebook.com/profile.php?id=1000888999000
            </p>
            <input type="text" name="x_obfuscated_99" aria-label="Title" value="Private Personal Location" />
            <input value="Bare Default Text Input Secret" />
            <input type="email" value="prefilled@corp.example" />
            <input type="tel" value="555-0199" />
            <input type="radio" name="id" value="fso" />
            <input type="submit" value="Continue" />
            <textarea name="pickup_address">123 Secret Porch Lane</textarea>
            <div contenteditable="true" data-lexical-editor="true" aria-label="Description"></div>
          </main>
        </body>
      </html>`;

    const clean = sanitizeHtmlSnapshot(
      sneakyHtml,
      'https://www.facebook.com/marketplace/create/item',
      { redactNames: ['Rudy', 'Orre'] },
    );

    // Every sneaky PII vector must be completely gone
    for (const secret of [
      'hidden@example.com',
      '4155550199',
      '37.7749',
      'San Mateo',
      'ProfileCometHeader',
      'SecretSeller',
      'leak_me_please',
      'data-props',
      'data-pagelet',
      'data-store',
      'data-custom-blob',
      'svg-secret-name',
      'outer-svg-secret',
      'mailto:',
      'tel:',
      'rudy.personal@example.com',
      'encoded%40example.com',
      '442079460958',
      '555-0199',
      'profile.php?id=',
      '1000123456789',
      '1000999888777',
      '1000555666777',
      '1000888999000',
      'l.facebook.com/l.php',
      'Private Personal Location',
      'Bare Default Text Input Secret',
      'prefilled@corp.example',
      '123 Secret Porch Lane',
    ]) {
      expect(clean, `sanitized HTML must not contain "${secret}"`).not.toContain(secret);
    }

    // Structural replay attributes & radio/submit values must stay intact
    expect(clean).toContain('data-testid="keep-this-testid"');
    expect(clean).toContain('data-lexical-editor="true"');
    expect(clean).toContain('value="fso"');
    expect(clean).toContain('value="Continue"');
  });

  test('draft-and-delete scoping never touches real personal listings under container-bleed or menu-fallback layouts', async () => {
    // 1. Container-bleed attack: real listing has Delete button, synthetic draft has no card button.
    const containerBleedUrl = 'https://www.facebook.com/marketplace/you/selling?case=bleed';
    snapshotOverrides.set(
      containerBleedUrl,
      `<!doctype html><html><body>
        <div class="list">
          <div class="card" id="real-card">
            <h3>Honda Lawn Mower</h3>
            <button id="real-delete" onclick="window.__realDeleted = true">Delete</button>
          </div>
          <div class="card" id="test-card">
            <span>${SYNTHETIC_TEST_MARKER} Vintage Red Lamp Test</span>
          </div>
        </div>
      </body></html>`,
    );
    await page.goto(containerBleedUrl, { waitUntil: 'networkidle' });
    const bleedContainer = await findScopedTestDraftContainer(page);
    expect(bleedContainer.match).toBeNull();
    const bleedResult = await deleteScopedTestDraft(page, {
      platformTag: 'facebook',
      deletePatterns: [/\bdelete\s+draft\b/i, /^delete$/i],
      menuPatterns: [/^more$/i],
      confirmPatterns: [/^delete$/i],
    });
    expect(bleedResult.deleted).toBe(false);
    expect(await page.evaluate(() => Boolean((window as unknown as { __realDeleted?: boolean }).__realDeleted))).toBe(false);

    // 2. Menu-fallback attack: synthetic card has "More" opening a menu WITHOUT Delete, while a real listing has Delete on page.
    const menuFallbackUrl = 'https://www.facebook.com/marketplace/you/selling?case=menu';
    snapshotOverrides.set(
      menuFallbackUrl,
      `<!doctype html><html><body>
        <div class="list">
          <div class="card" id="real-card">
            <h3>Honda Lawn Mower</h3>
            <button id="real-delete" onclick="window.__realDeleted = true">Delete</button>
          </div>
          <div class="card" id="test-card">
            <span>${SYNTHETIC_TEST_MARKER} Vintage Red Lamp Test</span>
            <button id="test-more" onclick="document.getElementById('popup').hidden = false">More</button>
          </div>
        </div>
        <div id="popup" role="menu" hidden>
          <button role="menuitem">Edit draft</button>
        </div>
      </body></html>`,
    );
    await page.goto(menuFallbackUrl, { waitUntil: 'networkidle' });
    const menuOutcome = await deleteScopedTestDraft(page, {
      platformTag: 'facebook',
      deletePatterns: [/\bdelete\s+draft\b/i, /^delete$/i],
      menuPatterns: [/^more$/i],
      confirmPatterns: [/^delete$/i],
    });
    expect(menuOutcome.deleted).toBe(false);
    expect(await page.evaluate(() => Boolean((window as unknown as { __realDeleted?: boolean }).__realDeleted))).toBe(false);

    // 3. Valid isolated delete: deletes ONLY the [TEST DO NOT BUY] draft via popup menu + confirm dialog, leaving real listing untouched.
    const validDeleteUrl = 'https://www.facebook.com/marketplace/you/selling?case=valid';
    snapshotOverrides.set(
      validDeleteUrl,
      `<!doctype html><html><body>
        <div class="list">
          <div class="card" id="real-card">
            <h3>Honda Lawn Mower</h3>
            <button id="real-delete" onclick="window.__realDeleted = true">Delete</button>
          </div>
          <div class="card" id="test-card">
            <span>${SYNTHETIC_TEST_MARKER} Vintage Red Lamp Test</span>
            <button id="test-more" onclick="document.getElementById('popup').hidden = false">More</button>
          </div>
        </div>
        <div id="popup" role="menu" hidden>
          <button role="menuitem" onclick="document.getElementById('confirm').hidden = false">Delete draft</button>
        </div>
        <div id="confirm" role="dialog" hidden>
          <p>Delete this draft?</p>
          <button onclick="document.getElementById('test-card').remove(); document.getElementById('confirm').hidden = true;">Delete</button>
        </div>
      </body></html>`,
    );
    await page.goto(validDeleteUrl, { waitUntil: 'networkidle' });
    const validOutcome = await deleteScopedTestDraft(page, {
      platformTag: 'facebook',
      deletePatterns: [/\bdelete\s+draft\b/i, /^delete$/i],
      menuPatterns: [/^more$/i],
      confirmPatterns: [/^delete$/i],
    });
    expect(validOutcome.deleted).toBe(true);
    await expect(page.locator('#test-card')).toHaveCount(0);
    await expect(page.locator('#real-card')).toBeVisible();
    expect(await page.evaluate(() => Boolean((window as unknown as { __realDeleted?: boolean }).__realDeleted))).toBe(false);
  });
});
