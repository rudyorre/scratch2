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
} from '@playwright/test';
import {
  buildFullDescription,
  type ItemRecord,
  type Platform,
} from '../../shared/types.ts';
import {
  createExifTestJpeg,
  startTestHub,
  type TestHubHandle,
} from '../lib/hub-fixture.ts';
import {
  installMockMarketplaces,
  MOCK_LIVE_URLS,
  type MockMarketplacesHandle,
} from '../lib/mock-sites.ts';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const EXTENSION_PATH = path.resolve(__dirname, '../../extension/.output/chrome-mv3');

interface ExtensionHarness {
  context: BrowserContext;
  marketPage: Page;
  sidepanelPage: Page;
  extensionId: string;
  mock: MockMarketplacesHandle;
  close(): Promise<void>;
}

async function launchExtensionHarness(): Promise<ExtensionHarness> {
  if (!fs.existsSync(path.join(EXTENSION_PATH, 'manifest.json'))) {
    throw new Error(
      `Built MV3 extension not found at ${EXTENSION_PATH}. Run "npm run build:ext" first.`,
    );
  }

  const userDataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'curbside-e2e-ext-'));
  let context: BrowserContext | null = null;
  try {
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

    await context.grantPermissions(['clipboard-read', 'clipboard-write']);

    let [sw] = context.serviceWorkers();
    if (!sw) sw = await context.waitForEvent('serviceworker');
    const extensionId = new URL(sw.url()).host;

    // Keep pages()[0] at about:blank as the pre-attached marketplace tab so chrome.tabs.update
    // reuses it cleanly with context.route already active (zero external DNS leaks).
    const marketPage = context.pages()[0] ?? (await context.newPage());
    if (marketPage.url() !== 'about:blank') {
      await marketPage.goto('about:blank');
    }

    const mock = await installMockMarketplaces(context);

    const sidepanelPage = await context.newPage();
    await sidepanelPage.goto(`chrome-extension://${extensionId}/sidepanel.html`);

    const activeContext = context;
    const close = async () => {
      try {
        await activeContext.close();
      } finally {
        fs.rmSync(userDataDir, { recursive: true, force: true });
      }
    };

    return { context: activeContext, marketPage, sidepanelPage, extensionId, mock, close };
  } catch (err) {
    await context?.close().catch(() => {});
    fs.rmSync(userDataDir, { recursive: true, force: true });
    throw err;
  }
}

async function connectSidePanel(sidepanelPage: Page, hubUrl: string, token: string): Promise<void> {
  await expect(sidepanelPage.getByRole('heading', { name: 'Connect Curbside' })).toBeVisible();
  await sidepanelPage.locator('input[type="url"]').fill(hubUrl);
  await sidepanelPage.locator('input[type="password"]').fill(token);
  await sidepanelPage.getByRole('button', { name: 'Save & Connect' }).click();
  await expect(sidepanelPage.getByText('Connected to Curbside!')).toBeVisible();
}

async function waitForPageReady(
  page: Page,
  urlPattern: RegExp,
  readySelector: string,
): Promise<void> {
  await expect(page).toHaveURL(urlPattern);
  await page.waitForLoadState('networkidle');
  await expect(page.locator(readySelector)).toBeVisible();
}

async function seedItemWithPhotos(
  hub: TestHubHandle,
  token: string,
  input: {
    title: string;
    description: string;
    priceCents: number;
    targetPlatforms: Platform[];
  },
  photoCount: number,
): Promise<ItemRecord> {
  const createRes = await fetch(`${hub.baseUrl}/api/items`, {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${token}`,
      'Content-Type': 'application/json',
    },
    body: JSON.stringify({
      title: input.title,
      description: input.description,
      condition: 'good',
      category: 'tools',
      priceCents: input.priceCents,
      isFree: false,
      targetPlatforms: input.targetPlatforms,
    }),
  });
  expect(createRes.status).toBe(201);
  const { item } = (await createRes.json()) as { item: ItemRecord };

  if (photoCount > 0) {
    const form = new FormData();
    for (let i = 0; i < photoCount; i += 1) {
      const buf = await createExifTestJpeg(`CURBSIDE_EXT_SECRET_${i + 1}`);
      form.append(
        'photos',
        new Blob([new Uint8Array(buf)], { type: 'image/jpeg' }),
        `item-photo-${i + 1}.jpg`,
      );
    }
    const uploadRes = await fetch(`${hub.baseUrl}/api/items/${item.id}/photos`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${token}` },
      body: form,
    });
    expect(uploadRes.status).toBe(201);
    const uploaded = (await uploadRes.json()) as { item: ItemRecord };
    return uploaded.item;
  }

  return item;
}

test.describe('Curbside Real MV3 Extension E2E', () => {
  test('full 4-platform posting flow (FB Lexical + Nextdoor + CL multi-step + eBay), auto-capture, and 3-site take-down sweep', async () => {
    test.setTimeout(90_000);
    const hub = await startTestHub();
    let ext: ExtensionHarness | null = null;

    try {
      ext = await launchExtensionHarness();
      const creds = hub.seedUserAndToken('dad', 'garagesale2026', 'E2E Chrome Extension');
      await connectSidePanel(ext.sidepanelPage, hub.baseUrl, creds.token);

      const item = await seedItemWithPhotos(
        hub,
        creds.token,
        {
          title: 'DeWalt 20V Cordless Drill Kit',
          description: 'Includes two batteries, charger, and hard case. Works great.',
          priceCents: 8500,
          targetPlatforms: ['facebook', 'nextdoor', 'craigslist', 'ebay'],
        },
        2,
      );
      expect(item.photos).toHaveLength(2);
      const expectedDesc = buildFullDescription(item, hub.db.getSettings());

      await ext.sidepanelPage.getByRole('button', { name: 'Refresh' }).click();
      await expect(ext.sidepanelPage.getByText('Ready to Post (1)')).toBeVisible();
      await expect(ext.sidepanelPage.getByText(item.title)).toBeVisible();

      // Start Posting -> should reuse pre-attached marketPage and navigate to Facebook Marketplace
      await ext.sidepanelPage.getByRole('button', { name: 'Start Posting →' }).click();
      await waitForPageReady(
        ext.marketPage,
        /^https:\/\/www\.facebook\.com\/marketplace\/create\/item/,
        '#fb-title',
      );
      expect(ext.context.pages()).toHaveLength(2);

      // 1. Facebook Marketplace
      await ext.sidepanelPage.getByRole('button', { name: 'Fill This Page' }).click();
      await expect(ext.sidepanelPage.getByText('✓ Description filled')).toBeVisible();
      await expect(ext.sidepanelPage.getByText('✓ Photos filled')).toBeVisible();

      await expect(ext.marketPage.locator('#fb-title')).toHaveValue(item.title);
      await expect(ext.marketPage.locator('#fb-price')).toHaveValue('85');
      await expect(ext.marketPage.locator('#fb-description-editor')).toHaveAttribute(
        'data-lexical-event',
        'paste',
      );
      await expect(ext.marketPage.locator('#fb-description-editor')).toContainText(
        'Includes two batteries, charger, and hard case.',
      );
      await expect(ext.marketPage.locator('[data-testid="photo-previews"]')).toHaveAttribute(
        'data-photo-count',
        '2',
      );
      await expect(
        ext.marketPage.locator('[data-testid="photo-preview-item"][data-valid-jpeg="true"]'),
      ).toHaveCount(2);

      await ext.marketPage.locator('[data-testid="fb-publish-btn"]').click();
      await waitForPageReady(
        ext.marketPage,
        /^https:\/\/www\.facebook\.com\/marketplace\/item\/999000111222\/?$/,
        '[data-testid="fb-mark-sold-btn"]',
      );
      await expect(
        ext.sidepanelPage.getByText('✓ Live listing saved automatically!'),
      ).toBeVisible();

      const fbSub = ext.mock.getCapturedSubmissions('facebook')[0];
      expect(fbSub).toBeDefined();
      expect(fbSub.title).toBe(item.title);
      expect(fbSub.price).toBe('85');
      expect(fbSub.description).toBe(expectedDesc);
      expect(fbSub.editorEvent).toBe('paste');
      expect(fbSub.photoCount).toBe(2);
      expect(fbSub.photos.every((p) => p.isJpeg)).toBe(true);

      const fbListing = hub.db.getItem(item.id)?.listings.find((l) => l.platform === 'facebook');
      expect(fbListing?.status).toBe('live');
      expect(fbListing?.externalUrl).toBe(MOCK_LIVE_URLS.facebook);

      // Advance to Nextdoor
      await ext.sidepanelPage
        .getByRole('button', { name: 'I Posted It → Next: Nextdoor' })
        .click();
      await waitForPageReady(
        ext.marketPage,
        /^https:\/\/nextdoor\.com\/for_sale_and_free\/\?create=true/,
        '#nd-title',
      );

      // 2. Nextdoor
      await ext.sidepanelPage.getByRole('button', { name: 'Fill This Page' }).click();
      await expect(ext.sidepanelPage.getByText('✓ Description filled')).toBeVisible();
      await expect(ext.marketPage.locator('#nd-title')).toHaveValue(item.title);
      await expect(ext.marketPage.locator('#nd-price')).toHaveValue('85');
      await expect(ext.marketPage.locator('#nd-description')).toHaveValue(expectedDesc);
      await expect(
        ext.marketPage.locator('[data-testid="photo-preview-item"][data-valid-jpeg="true"]'),
      ).toHaveCount(2);

      await ext.marketPage.locator('[data-testid="nd-post-btn"]').click();
      await waitForPageReady(
        ext.marketPage,
        /^https:\/\/nextdoor\.com\/for_sale_and_free\/abc12345-6789\/?$/,
        '[data-testid="nd-mark-sold-btn"]',
      );
      await expect(
        ext.sidepanelPage.getByText('✓ Live listing saved automatically!'),
      ).toBeVisible();

      const ndSub = ext.mock.getCapturedSubmissions('nextdoor')[0];
      expect(ndSub?.photoCount).toBe(2);
      expect(ndSub?.photos.every((p) => p.isJpeg)).toBe(true);
      expect(
        hub.db.getItem(item.id)?.listings.find((l) => l.platform === 'nextdoor')?.externalUrl,
      ).toBe(MOCK_LIVE_URLS.nextdoor);

      // Advance to Craigslist (multi-step)
      await ext.sidepanelPage
        .getByRole('button', { name: 'I Posted It → Next: Craigslist' })
        .click();
      await waitForPageReady(
        ext.marketPage,
        /^https:\/\/post\.craigslist\.org\/$/,
        'input[value="fso"]',
      );

      // Craigslist Step 1: guidance before form appears
      await ext.sidepanelPage.getByRole('button', { name: 'Fill This Page' }).click();
      await expect(
        ext.sidepanelPage.getByText('⚠ Pick "for sale by owner" and category on the left first'),
      ).toBeVisible();

      await ext.marketPage.locator('input[value="fso"]').check();
      await ext.marketPage.locator('[data-testid="cl-continue-btn"]').click();
      await waitForPageReady(
        ext.marketPage,
        /^https:\/\/post\.craigslist\.org\/k\/mock-item\/edit$/,
        '#PostingTitle',
      );

      // Craigslist Step 2: title, price, description form
      await ext.sidepanelPage.getByRole('button', { name: 'Fill Page Again' }).click();
      await expect(ext.sidepanelPage.getByText('✓ Description filled')).toBeVisible();
      await expect(ext.marketPage.locator('#PostingTitle')).toHaveValue(item.title);
      await expect(ext.marketPage.locator('#price')).toHaveValue('85');
      await expect(ext.marketPage.locator('#PostingBody')).toHaveValue(expectedDesc);

      await ext.marketPage.locator('[data-testid="cl-continue-btn"]').click();
      await waitForPageReady(
        ext.marketPage,
        /^https:\/\/post\.craigslist\.org\/k\/mock-item\/images$/,
        '#cl-photo-input',
      );

      // Craigslist Step 3: separate photo upload page
      await ext.sidepanelPage.getByRole('button', { name: 'Fill Page Again' }).click();
      await expect(ext.sidepanelPage.getByText('✓ Photos filled')).toBeVisible();
      await expect(
        ext.marketPage.locator('[data-testid="photo-preview-item"][data-valid-jpeg="true"]'),
      ).toHaveCount(2);

      await ext.marketPage.locator('[data-testid="cl-done-images-btn"]').click();
      await waitForPageReady(
        ext.marketPage,
        /^https:\/\/post\.craigslist\.org\/k\/mock-item\/preview$/,
        '[data-testid="cl-publish-btn"]',
      );
      await expect(ext.marketPage.locator('[data-testid="cl-preview-photo-count"]')).toHaveText(
        '2 photo(s)',
      );

      // Craigslist Step 4: Publish -> URL auto-captured
      await ext.marketPage.locator('[data-testid="cl-publish-btn"]').click();
      await waitForPageReady(
        ext.marketPage,
        /^https:\/\/sfbay\.craigslist\.org\/sfc\/tls\/d\/item\/7890123456\.html$/,
        '[data-testid="cl-delete-btn"]',
      );
      await expect(
        ext.sidepanelPage.getByText('✓ Live listing saved automatically!'),
      ).toBeVisible();

      const clSub = ext.mock.getCapturedSubmissions('craigslist')[0];
      expect(clSub?.postingType).toBe('fso');
      expect(clSub?.title).toBe(item.title);
      expect(clSub?.price).toBe('85');
      expect(clSub?.photoCount).toBe(2);
      expect(clSub?.photos.every((p) => p.isJpeg)).toBe(true);
      expect(
        hub.db.getItem(item.id)?.listings.find((l) => l.platform === 'craigslist')?.externalUrl,
      ).toBe(MOCK_LIVE_URLS.craigslist);

      // Advance to eBay
      await ext.sidepanelPage.getByRole('button', { name: 'I Posted It → Next: eBay' }).click();
      await waitForPageReady(
        ext.marketPage,
        /^https:\/\/www\.ebay\.com\/sl\/sell/,
        '#ebay-title',
      );

      // 4. eBay
      await ext.sidepanelPage.getByRole('button', { name: 'Fill This Page' }).click();
      await expect(ext.sidepanelPage.getByText('✓ Description filled')).toBeVisible();
      await expect(ext.marketPage.locator('#ebay-title')).toHaveValue(item.title);
      await expect(ext.marketPage.locator('#ebay-price')).toHaveValue('85');
      await expect(ext.marketPage.locator('#ebay-description')).toHaveValue(expectedDesc);
      await expect(
        ext.marketPage.locator('[data-testid="photo-preview-item"][data-valid-jpeg="true"]'),
      ).toHaveCount(2);

      await ext.marketPage.locator('[data-testid="ebay-list-btn"]').click();
      await waitForPageReady(
        ext.marketPage,
        /^https:\/\/www\.ebay\.com\/itm\/296123456789$/,
        '[data-testid="ebay-end-listing-btn"]',
      );
      await expect(
        ext.sidepanelPage.getByText('✓ Live listing saved automatically!'),
      ).toBeVisible();

      const ebaySub = ext.mock.getCapturedSubmissions('ebay')[0];
      expect(ebaySub?.photoCount).toBe(2);
      expect(ebaySub?.photos.every((p) => p.isJpeg)).toBe(true);
      expect(
        hub.db.getItem(item.id)?.listings.find((l) => l.platform === 'ebay')?.externalUrl,
      ).toBe(MOCK_LIVE_URLS.ebay);

      await ext.sidepanelPage.getByRole('button', { name: 'I Posted It → All Done ✓' }).click();
      await expect(ext.sidepanelPage.getByText('All done posting that item!')).toBeVisible();

      // 5. Mark item Sold on Facebook (already closed on FB) -> 3 ads need take-down
      const soldRes = await fetch(`${hub.baseUrl}/api/items/${item.id}/sold`, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${creds.token}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({
          soldPriceCents: 8000,
          soldPlatform: 'facebook',
          alreadyClosedOnSoldPlatform: true,
        }),
      });
      expect(soldRes.status).toBe(200);
      expect(hub.db.getScoreboard().pendingTakedownCount).toBe(3);

      await ext.sidepanelPage.getByRole('button', { name: 'Refresh' }).click();
      const takedownBtn = ext.sidepanelPage.getByRole('button', {
        name: 'Take Down Sold Ads (3)',
      });
      await expect(takedownBtn).toBeVisible();
      await takedownBtn.click();

      const delistChecks: Array<{
        platform: Platform;
        urlRe: RegExp;
        btnTestId: string;
        nextLabel: string;
      }> = [
        {
          platform: 'nextdoor',
          urlRe: /^https:\/\/nextdoor\.com\/for_sale_and_free\/abc12345-6789\/?$/,
          btnTestId: 'nd-mark-sold-btn',
          nextLabel: 'Taken Down → Next Ad',
        },
        {
          platform: 'craigslist',
          urlRe: /^https:\/\/sfbay\.craigslist\.org\/sfc\/tls\/d\/item\/7890123456\.html$/,
          btnTestId: 'cl-delete-btn',
          nextLabel: 'Taken Down → Next Ad',
        },
        {
          platform: 'ebay',
          urlRe: /^https:\/\/www\.ebay\.com\/itm\/296123456789$/,
          btnTestId: 'ebay-end-listing-btn',
          nextLabel: 'Taken Down → All Done ✓',
        },
      ];

      for (const step of delistChecks) {
        await waitForPageReady(
          ext.marketPage,
          step.urlRe,
          `[data-testid="${step.btnTestId}"]`,
        );

        await ext.sidepanelPage
          .getByRole('button', { name: 'Highlight Delete / Sold Button' })
          .click();
        await expect(ext.marketPage.locator('.curbside-highlight-badge')).toBeVisible();

        const actionBtn = ext.marketPage.locator(`[data-testid="${step.btnTestId}"]`);
        const outlineColor = await actionBtn.evaluate(
          (el) => window.getComputedStyle(el).outlineColor,
        );
        expect(outlineColor).toBe('rgb(21, 108, 71)');

        await actionBtn.click();
        await expect(ext.marketPage.locator('[data-testid="delist-status"]')).toBeVisible();
        expect(ext.mock.getDelistActions(step.platform)).toHaveLength(1);

        await ext.sidepanelPage.getByRole('button', { name: step.nextLabel }).click();
      }

      await expect(ext.sidepanelPage.getByText('All sold ads taken down!')).toBeVisible();
      expect(hub.db.getScoreboard().pendingTakedownCount).toBe(0);
    } finally {
      await ext?.close();
      await hub.close();
    }
  });

  test('broken DOM resilience: missingFields, Copy Fields Manually clipboard fallback, and sanitized diagnostic without PII', async () => {
    const hub = await startTestHub();
    let ext: ExtensionHarness | null = null;

    try {
      ext = await launchExtensionHarness();
      const creds = hub.seedUserAndToken('dad', 'garagesale2026', 'E2E Broken DOM');
      await connectSidePanel(ext.sidepanelPage, hub.baseUrl, creds.token);

      ext.mock.setBrokenPlatforms(['facebook']);

      const secretTitle = 'Secret Antique Compass 88412';
      const secretNote = 'Private garage pickup note ZYX-9981.';
      const item = await seedItemWithPhotos(
        hub,
        creds.token,
        {
          title: secretTitle,
          description: secretNote,
          priceCents: 25000,
          targetPlatforms: ['facebook'],
        },
        1,
      );
      const expectedDesc = buildFullDescription(item, hub.db.getSettings());

      await ext.sidepanelPage.getByRole('button', { name: 'Refresh' }).click();
      await ext.sidepanelPage.getByRole('button', { name: 'Start Posting →' }).click();
      await waitForPageReady(
        ext.marketPage,
        /^https:\/\/www\.facebook\.com\/marketplace\/create\/item/,
        '[data-broken-mode="true"]',
      );

      await ext.sidepanelPage.getByRole('button', { name: 'Fill This Page' }).click();
      await expect(ext.sidepanelPage.getByText('⚠ Title')).toBeVisible();
      await expect(ext.sidepanelPage.getByText('⚠ Description')).toBeVisible();
      await expect(ext.sidepanelPage.getByText('✓ Price filled')).toBeVisible();
      await expect(ext.sidepanelPage.locator('.card.error')).toHaveCount(0);

      // Focus sidepanel tab so navigator.clipboard.writeText succeeds in headless Chromium
      await ext.sidepanelPage.bringToFront();

      await ext.sidepanelPage.getByRole('button', { name: 'Copy Fields Manually ▾' }).click();

      await ext.sidepanelPage.getByRole('button', { name: 'Copy Title' }).click();
      await expect(ext.sidepanelPage.getByText('Copied Title!')).toBeVisible();
      expect(await ext.sidepanelPage.evaluate(() => navigator.clipboard.readText())).toBe(
        secretTitle,
      );

      await ext.sidepanelPage.getByRole('button', { name: 'Copy Price' }).click();
      await expect(ext.sidepanelPage.getByText('Copied Price!')).toBeVisible();
      expect(await ext.sidepanelPage.evaluate(() => navigator.clipboard.readText())).toBe('250');

      await ext.sidepanelPage.getByRole('button', { name: 'Copy Full Description' }).click();
      await expect(ext.sidepanelPage.getByText('Copied Full Description!')).toBeVisible();
      expect(await ext.sidepanelPage.evaluate(() => navigator.clipboard.readText())).toBe(
        expectedDesc,
      );

      // Sanitized diagnostic targets the marketplace tab via session.tabId and leaks zero item values
      await ext.sidepanelPage.getByRole('button', { name: 'Copy Page Info (For Rudy)' }).click();
      await expect(
        ext.sidepanelPage.getByText(
          'Copied sanitized page info for Rudy (no personal data included).',
        ),
      ).toBeVisible();

      const diagnosticRaw = await ext.sidepanelPage.evaluate(() => navigator.clipboard.readText());
      const diagnostic = JSON.parse(diagnosticRaw) as {
        origin: string;
        pathname: string;
        controlCount: number;
        controls: Array<{ tag: string; ariaLabel?: string; text?: string }>;
      };

      expect(diagnostic.origin).toBe('https://www.facebook.com');
      expect(diagnostic.pathname).toBe('/marketplace/create/item');
      expect(diagnostic.controlCount).toBeGreaterThanOrEqual(3);
      expect(diagnostic.controls.some((c) => c.ariaLabel === 'Headline v4')).toBe(true);
      expect(diagnostic.controls.some((c) => c.text === 'Publish')).toBe(true);
      expect(diagnosticRaw).not.toContain(secretTitle);
      expect(diagnosticRaw).not.toContain(secretNote);
      expect(diagnosticRaw).not.toContain('ZYX-9981');
      expect(diagnosticRaw).not.toContain('250');
    } finally {
      await ext?.close();
      await hub.close();
    }
  });

  test('Craigslist guardrail displays amber warnings for 3+ recent 12h posts and 48h same-item repost', async () => {
    const hub = await startTestHub();
    let ext: ExtensionHarness | null = null;

    try {
      ext = await launchExtensionHarness();
      const creds = hub.seedUserAndToken('dad', 'garagesale2026', 'E2E CL Guardrail');
      await connectSidePanel(ext.sidepanelPage, hub.baseUrl, creds.token);

      // Seed 3 items posted to Craigslist within the last 3 hours
      for (let i = 1; i <= 3; i += 1) {
        const recent = hub.db.createItem({
          title: `Recent Garage Item ${i}`,
          priceCents: 2000,
          targetPlatforms: ['craigslist'],
        });
        hub.db.upsertPlatformListing(recent.id, 'craigslist', {
          status: 'live',
          externalUrl: `https://sfbay.craigslist.org/sfc/tls/d/item/789012340${i}.html`,
        });
      }

      // Seed target item in "ready" state whose own Craigslist listing was posted 6 hours ago
      const target = hub.db.createItem({
        title: 'Craftsman Bench Grinder',
        description: 'Runs smooth.',
        priceCents: 6000,
        targetPlatforms: ['craigslist'],
      });
      const sixHoursAgo = new Date(Date.now() - 6 * 3600 * 1000).toISOString();
      hub.db.upsertPlatformListing(target.id, 'craigslist', {
        status: 'closed',
        externalUrl: 'https://sfbay.craigslist.org/sfc/tls/d/item/7890123499.html',
      });
      hub.db.sqlite
        .prepare('UPDATE platform_listings SET posted_at = ? WHERE item_id = ? AND platform = ?')
        .run(sixHoursAgo, target.id, 'craigslist');

      await ext.sidepanelPage.getByRole('button', { name: 'Refresh' }).click();
      await expect(ext.sidepanelPage.getByText('Craftsman Bench Grinder')).toBeVisible();

      await ext.sidepanelPage.getByRole('button', { name: 'Start Posting →' }).click();
      await waitForPageReady(
        ext.marketPage,
        /^https:\/\/post\.craigslist\.org\/$/,
        'input[value="fso"]',
      );

      const warningCard = ext.sidepanelPage.locator('.card.amber');
      await expect(warningCard).toBeVisible();
      await expect(warningCard).toContainText('Heads-up for Craigslist:');
      await expect(warningCard).toContainText('less than 48 hours ago');
      await expect(warningCard).toContainText('last 12 hours');
    } finally {
      await ext?.close();
      await hub.close();
    }
  });
});
