import { expect, test } from '@playwright/test';
import sharp from 'sharp';
import { buildEbaySoldCompsUrl } from '../../shared/types.ts';
import {
  DEFAULT_EXIF_SECRET_TAG,
  createExifTestJpeg,
  startTestHub,
} from '../lib/hub-fixture.ts';

test.describe('Curbside Web App E2E', () => {
  test('first-run setup, scoreboard, sign out, wrong password error, and clean sign-in', async ({
    page,
  }) => {
    const hub = await startTestHub();
    try {
      await page.goto(hub.baseUrl);
      await expect(
        page.getByRole('heading', { name: 'Create Your Login (One-Time Setup)' }),
      ).toBeVisible();

      await expect(page.locator('#auth-user')).toHaveValue('dad');
      await page.locator('#auth-pass').fill('garagesale2026');
      await page.getByRole('button', { name: 'Create Login & Start' }).click();

      const scoreboard = page.locator('section.scoreboard');
      await expect(scoreboard).toBeVisible();
      await expect(scoreboard.locator('.stat-card').nth(0)).toContainText('$0');
      await expect(scoreboard.locator('.stat-card').nth(0)).toContainText('Cash Made');
      await expect(scoreboard.locator('.stat-card').nth(1)).toContainText('0');
      await expect(scoreboard.locator('.stat-card').nth(1)).toContainText('Things Gone');
      await expect(scoreboard.locator('.stat-card').nth(2)).toContainText('0');
      await expect(scoreboard.locator('.stat-card').nth(2)).toContainText('For Sale Now');

      await page.getByRole('button', { name: 'Setup', exact: true }).click();
      await page.getByRole('button', { name: 'Sign Out of This Device' }).click();
      await expect(page.getByRole('heading', { name: 'Sign In' })).toBeVisible();

      await page.locator('#auth-user').fill('dad');
      await page.locator('#auth-pass').fill('wrong-password');
      await page.getByRole('button', { name: 'Sign In' }).click();
      await expect(page.locator('.banner.error')).toContainText('Wrong username or password.');

      await page.locator('#auth-pass').fill('garagesale2026');
      await page.getByRole('button', { name: 'Sign In' }).click();
      await expect(scoreboard).toBeVisible();
    } finally {
      await hub.close();
    }
  });

  test('create item with EXIF JPEG, verify EXIF stripped & 401 auth, sold/undo, and 14-day stale banner', async ({
    page,
  }) => {
    const hub = await startTestHub();
    try {
      const creds = hub.seedUserAndToken('dad', 'garagesale2026');
      await page.goto(hub.baseUrl);
      await page.locator('#auth-user').fill(creds.username);
      await page.locator('#auth-pass').fill(creds.password);
      await page.getByRole('button', { name: 'Sign In' }).click();
      await expect(page.locator('section.scoreboard')).toBeVisible();

      // Create item via UI
      await page.getByRole('button', { name: '+ Add Something to Sell' }).click();
      await expect(page.getByRole('heading', { name: 'Add Something to Sell' })).toBeVisible();

      const exifJpeg = await createExifTestJpeg(DEFAULT_EXIF_SECRET_TAG);
      expect(exifJpeg.toString('latin1')).toContain(DEFAULT_EXIF_SECRET_TAG);

      await page.locator('input[type="file"]').setInputFiles({
        name: 'craftsman-mower.jpg',
        mimeType: 'image/jpeg',
        buffer: exifJpeg,
      });
      const uploadedThumb = page.locator('.photo-tile img').first();
      await expect(uploadedThumb).toBeVisible();
      const photoPath = await uploadedThumb.getAttribute('src');
      expect(photoPath).toMatch(/^\/api\/photos\/.+$/);

      const title = 'Craftsman 21" Lawn Mower';
      await page.locator('#item-title').fill(title);
      await page.locator('#item-price').fill('145');
      await page.getByRole('button', { name: 'Like New', exact: true }).click();
      await page.getByRole('button', { name: 'Yard & Garage', exact: true }).click();
      await page.getByRole('button', { name: '+ Works great.', exact: true }).click();
      await page.getByRole('button', { name: '+ Smoke-free home.', exact: true }).click();
      await expect(page.locator('#item-desc')).toHaveValue('Works great. Smoke-free home.');

      // Verify Check Sold Prices on eBay URL and pickup footer preview
      const ebayCompsLink = page.getByRole('link', { name: /Check Sold Prices on eBay/ });
      await expect(ebayCompsLink).toHaveAttribute('href', buildEbaySoldCompsUrl(title));

      const preview = page.locator('.footer-preview');
      await expect(preview).toContainText('Works great. Smoke-free home.');
      await expect(preview).toContainText('Condition: Like New.');
      await expect(preview).toContainText("Cash or Venmo. Easy porch pickup. If this ad is still up, it's still available.");

      await page.getByRole('button', { name: 'Save Item', exact: true }).click();
      await expect(page.getByRole('heading', { name: title })).toBeVisible();

      // Verify unauthenticated photo fetch returns 401
      const unauthRes = await fetch(`${hub.baseUrl}${photoPath}`);
      expect(unauthRes.status).toBe(401);

      // Verify authenticated photo is served as JPEG with EXIF and secret GPS tag completely stripped
      const authedPhotoRes = await page.request.get(`${hub.baseUrl}${photoPath}`);
      expect(authedPhotoRes.status()).toBe(200);
      expect(authedPhotoRes.headers()['content-type']).toContain('image/jpeg');
      const photoBuf = await authedPhotoRes.body();
      const meta = await sharp(photoBuf).metadata();
      expect(meta.format).toBe('jpeg');
      expect(meta.exif).toBeUndefined();
      expect(meta.width).toBe(1600);
      expect(meta.height).toBe(960);
      const latin1 = photoBuf.toString('latin1');
      expect(latin1).not.toContain(DEFAULT_EXIF_SECRET_TAG);
      expect(latin1).not.toContain('CurbsideTestCamera');

      // Mark item Sold -> verify scoreboard -> Undo Sold -> verify restored
      await page.getByRole('button', { name: 'Mark as Sold' }).click();
      const soldDialog = page.getByRole('dialog');
      await expect(soldDialog).toBeVisible();
      await soldDialog.locator('#sold-price').fill('140');
      await soldDialog.getByRole('button', { name: 'Confirm Sold' }).click();

      const scoreboard = page.locator('section.scoreboard');
      await expect(scoreboard.locator('.stat-card').nth(0)).toContainText('$140');
      await expect(scoreboard.locator('.stat-card').nth(1)).toContainText('1');

      await page.getByRole('button', { name: /^Sold \(1\)$/ }).click();
      await expect(page.locator('.item-price')).toContainText('Sold $140');
      await page.getByRole('button', { name: 'Undo Sold' }).click();

      await expect(scoreboard.locator('.stat-card').nth(0)).toContainText('$0');
      await expect(scoreboard.locator('.stat-card').nth(1)).toContainText('0');
      await page.getByRole('button', { name: /^Ready to Post \(1\)$/ }).click();
      await expect(page.getByRole('heading', { name: title })).toBeVisible();

      // Mark one platform live so the item is Active, then backdate listed_at by 15 days in SQLite
      await page.getByRole('button', { name: 'Post / Copy Details' }).click();
      const postDialog = page.getByRole('dialog');
      await postDialog.getByRole('button', { name: 'I Posted It' }).first().click();
      await postDialog.getByRole('button', { name: 'Close' }).click();

      const fifteenDaysAgo = new Date(Date.now() - 15 * 86_400_000).toISOString();
      hub.db.sqlite
        .prepare('UPDATE items SET listed_at = ? WHERE title = ?')
        .run(fifteenDaysAgo, title);

      await page.reload();
      await page.getByRole('button', { name: /^For Sale \(1\)$/ }).click();

      const staleBox = page.locator('.stale-box');
      await expect(staleBox).toBeVisible();
      await expect(staleBox).toContainText('Up for 15 days');

      // Drop Price $10 ($145 -> $135)
      await staleBox.getByRole('button', { name: 'Drop Price $10' }).click();
      await expect(page.locator('.item-price')).toContainText('$135');

      // Make it Free ($135 -> Free)
      await staleBox.getByRole('button', { name: 'Make it Free' }).click();
      await expect(page.locator('.item-price')).toContainText('Free');

      // Donate / Toss -> Things Gone increments, For Sale drops to 0
      await staleBox.getByRole('button', { name: 'Donate / Toss' }).click();
      await expect(scoreboard.locator('.stat-card').nth(1)).toContainText('1');
      await expect(scoreboard.locator('.stat-card').nth(2)).toContainText('0');
      await page.getByRole('button', { name: /^Sold \(1\)$/ }).click();
      await expect(page.locator('.item-price')).toContainText('Donated / Cleared');
    } finally {
      await hub.close();
    }
  });

  test('setup screen: defaults, extension connection key create/revoke, and 1-tap iPhone magic link', async ({
    page,
    browser,
  }) => {
    const hub = await startTestHub();
    try {
      const creds = hub.seedUserAndToken('dad', 'garagesale2026');
      await page.goto(hub.baseUrl);
      await page.locator('#auth-user').fill(creds.username);
      await page.locator('#auth-pass').fill(creds.password);
      await page.getByRole('button', { name: 'Sign In' }).click();
      await expect(page.locator('section.scoreboard')).toBeVisible();

      await page.getByRole('button', { name: 'Setup', exact: true }).click();
      await page.locator('#set-streets').fill('Oak St & Main Ave');
      await page.locator('#set-footer').fill('Porch pickup only. Cash or Zelle.');
      await page.getByRole('button', { name: 'Save Defaults' }).click();
      await expect(page.locator('.banner.success')).toContainText('Settings saved.');

      const updatedSettings = hub.db.getSettings();
      expect(updatedSettings.crossStreets).toBe('Oak St & Main Ave');
      expect(updatedSettings.pickupFooter).toBe('Porch pickup only. Cash or Zelle.');

      // Verify pickup footer + cross streets appear in editor preview
      await page.getByRole('button', { name: '← Back Home' }).click();
      await page.getByRole('button', { name: '+ Add Something to Sell' }).click();
      await expect(page.locator('.footer-preview')).toContainText(
        'Porch pickup only. Cash or Zelle. Pickup near Oak St & Main Ave.',
      );
      await page.getByRole('button', { name: '← Back Home' }).click();
      await page.getByRole('button', { name: 'Setup', exact: true }).click();

      // Create Extension Connection Key and verify auth + revoke
      await page.getByRole('button', { name: 'Create Extension Connection Key' }).click();
      const tokenBox = page.locator('.token-box');
      await expect(tokenBox).toBeVisible();
      const extToken = (await tokenBox.textContent())?.trim() ?? '';
      expect(extToken).toMatch(/^cs_/);

      const okRes = await fetch(`${hub.baseUrl}/api/bootstrap`, {
        headers: { Authorization: `Bearer ${extToken}` },
      });
      expect(okRes.status).toBe(200);

      // Revoke the newly created key (row for "Windows Chrome Extension")
      const createdKeySpan = page.locator('span', { hasText: /^Windows Chrome Extension/ });
      await expect(createdKeySpan).toBeVisible();
      await createdKeySpan.locator('xpath=..').getByRole('button', { name: 'Revoke' }).click();
      await expect(createdKeySpan).toHaveCount(0);

      const revokedRes = await fetch(`${hub.baseUrl}/api/bootstrap`, {
        headers: { Authorization: `Bearer ${extToken}` },
      });
      expect(revokedRes.status).toBe(401);

      // Generate 1-tap iPhone Sign-In magic link -> verify works once in fresh context & fails on reuse
      const magicResponsePromise = page.waitForResponse(
        (res) => res.url().endsWith('/api/auth/magic-link') && res.request().method() === 'POST',
      );
      await page.getByRole('button', { name: 'Generate iPhone Sign-In QR' }).click();
      const magicRes = await magicResponsePromise;
      expect(magicRes.status()).toBe(200);
      const { path: magicPath } = (await magicRes.json()) as { path: string };
      expect(magicPath).toMatch(/^\/api\/auth\/magic\/.+/);

      const qrImg = page.getByAltText('One-time iPhone login QR');
      await expect(qrImg).toBeVisible();
      await expect(qrImg).toHaveAttribute('src', /^data:image\/png;base64,/);

      // Fresh browser context with zero cookies signs in via magic link
      const iphoneContext = await browser.newContext();
      try {
        const iphonePage = await iphoneContext.newPage();
        await iphonePage.goto(`${hub.baseUrl}${magicPath}`);
        await expect(iphonePage).toHaveURL(`${hub.baseUrl}/`);
        await expect(iphonePage.locator('section.scoreboard')).toBeVisible();
      } finally {
        await iphoneContext.close();
      }

      // Reusing the same magic link in another fresh context must fail with 401
      const reuseRes = await fetch(`${hub.baseUrl}${magicPath}`, { redirect: 'manual' });
      expect(reuseRes.status).toBe(401);
      expect(await reuseRes.text()).toContain('expired or was already used');
    } finally {
      await hub.close();
    }
  });
});
