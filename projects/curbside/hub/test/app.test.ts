import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { after, before, describe, it } from 'node:test';
import sharp from 'sharp';
import { checkCraigslistGuardrail, buildFullDescription, buildEbaySoldCompsUrl, formatDollars } from '../../shared/types.ts';
import { LoginRateLimiter, type CloudflareJwk } from '../src/auth.ts';
import { createApp } from '../src/app.ts';

function extractCookie(res: Response): string {
  const raw = res.headers.get('set-cookie');
  assert.ok(raw, 'expected Set-Cookie header');
  return raw.split(';')[0];
}

describe('Curbside Hub API', () => {
  let tmpDir: string;
  let uploadsDir: string;
  let app: ReturnType<typeof createApp>['app'];
  let db: ReturnType<typeof createApp>['db'];
  let cookie: string;

  before(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'curbside-test-'));
    uploadsDir = path.join(tmpDir, 'uploads');
    const created = createApp({
      dbPath: path.join(tmpDir, 'curbside.db'),
      uploadsDir,
      secureCookie: false,
      rateLimiter: new LoginRateLimiter(3, 60_000),
    });
    app = created.app;
    db = created.db;
  });

  after(() => {
    db.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it('blocks unauthenticated API access and exposes noindex headers', async () => {
    const robots = await app.request('/robots.txt');
    assert.equal(robots.status, 200);
    assert.match(await robots.text(), /Disallow: \//);
    assert.equal(robots.headers.get('x-robots-tag'), 'noindex, nofollow');

    const status = await app.request('/api/auth/status');
    assert.deepEqual(await status.json(), {
      needsSetup: true,
      authenticated: false,
      username: null,
      authProvider: 'local',
    });

    const blocked = await app.request('/api/items');
    assert.equal(blocked.status, 401);
  });

  it('completes first-run setup once and rate-limits bad logins', async () => {
    const setupRes = await app.request('/api/auth/setup', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ username: 'dad', password: 'garagesale2026' }),
    });
    assert.equal(setupRes.status, 201);
    cookie = extractCookie(setupRes);

    // Second setup attempt must be rejected.
    const repeatSetup = await app.request('/api/auth/setup', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ username: 'other', password: 'password123' }),
    });
    assert.equal(repeatSetup.status, 409);

    // Rate limit bad login attempts after 3 failures.
    for (let i = 0; i < 3; i += 1) {
      const bad = await app.request('/api/auth/login', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'x-forwarded-for': '203.0.113.9' },
        body: JSON.stringify({ username: 'dad', password: 'wrong' }),
      });
      assert.equal(bad.status, 401);
    }
    const throttled = await app.request('/api/auth/login', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'x-forwarded-for': '203.0.113.9' },
      body: JSON.stringify({ username: 'dad', password: 'garagesale2026' }),
    });
    assert.equal(throttled.status, 429);
    assert.ok(Number(throttled.headers.get('retry-after')) >= 1);
  });

  it('supports single-use magic setup links and revocable extension bearer tokens', async () => {
    const magicCreate = await app.request('/api/auth/magic-link', {
      method: 'POST',
      headers: { Cookie: cookie, 'Content-Type': 'application/json' },
      body: JSON.stringify({ nextPath: '/quick-photo/test' }),
    });
    assert.equal(magicCreate.status, 200);
    const { path: magicPath } = (await magicCreate.json()) as { path: string };

    const firstUse = await app.request(magicPath);
    assert.equal(firstUse.status, 302);
    assert.equal(firstUse.headers.get('location'), '/quick-photo/test');
    assert.ok(firstUse.headers.get('set-cookie'));

    const secondUse = await app.request(magicPath);
    assert.equal(secondUse.status, 401);

    const tokenRes = await app.request('/api/auth/tokens', {
      method: 'POST',
      headers: { Cookie: cookie, 'Content-Type': 'application/json' },
      body: JSON.stringify({ label: 'Windows Chrome' }),
    });
    assert.equal(tokenRes.status, 201);
    const created = (await tokenRes.json()) as { id: string; token: string };

    const viaBearer = await app.request('/api/bootstrap', {
      headers: { Authorization: `Bearer ${created.token}` },
    });
    assert.equal(viaBearer.status, 200);

    const revoke = await app.request(`/api/auth/tokens/${created.id}`, {
      method: 'DELETE',
      headers: { Cookie: cookie },
    });
    assert.equal(revoke.status, 200);

    const afterRevoke = await app.request('/api/bootstrap', {
      headers: { Authorization: `Bearer ${created.token}` },
    });
    assert.equal(afterRevoke.status, 401);
  });

  it('uploads photos, strips EXIF GPS metadata, rejects non-images, and enforces auth on photo fetches', async () => {
    const itemRes = await app.request('/api/items', {
      method: 'POST',
      headers: { Cookie: cookie, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        title: 'Craftsman 21" Lawn Mower',
        description: 'Starts on first pull.',
        condition: 'good',
        category: 'yard',
        priceCents: 7500,
      }),
    });
    assert.equal(itemRes.status, 201);
    const { item } = (await itemRes.json()) as { item: { id: string } };

    // Build a synthetic JPEG with embedded EXIF metadata.
    const jpegWithExif = await sharp({
      create: { width: 2200, height: 1100, channels: 3, background: { r: 30, g: 120, b: 80 } },
    })
      .withExif({ IFD0: { ImageDescription: 'SECRET HOME GPS 34.05,-118.25' } })
      .jpeg()
      .toBuffer();

    const fd = new FormData();
    fd.append('photos', new File([new Uint8Array(jpegWithExif)], 'mower.jpg', { type: 'image/jpeg' }));
    const uploadRes = await app.request(`/api/items/${item.id}/photos`, {
      method: 'POST',
      headers: { Cookie: cookie },
      body: fd,
    });
    assert.equal(uploadRes.status, 201);
    const uploaded = (await uploadRes.json()) as { photos: Array<{ id: string; width: number; height: number; url: string }> };
    assert.equal(uploaded.photos.length, 1);
    assert.equal(uploaded.photos[0].width, 1600);
    assert.equal(uploaded.photos[0].height, 800);

    // Unauthenticated photo access must be rejected.
    const unauthPhoto = await app.request(uploaded.photos[0].url);
    assert.equal(unauthPhoto.status, 401);

    // Authenticated photo fetch returns JPEG stripped of EXIF.
    const authPhoto = await app.request(uploaded.photos[0].url, { headers: { Cookie: cookie } });
    assert.equal(authPhoto.status, 200);
    const bytes = Buffer.from(await authPhoto.arrayBuffer());
    const meta = await sharp(bytes).metadata();
    assert.equal(meta.exif, undefined);
    assert.equal(bytes.includes(Buffer.from('SECRET HOME GPS')), false);

    // Non-image upload is cleanly rejected.
    const badFd = new FormData();
    badFd.append('photos', new File([Buffer.from('not an image')], 'evil.txt', { type: 'text/plain' }));
    const badUpload = await app.request(`/api/items/${item.id}/photos`, {
      method: 'POST',
      headers: { Cookie: cookie },
      body: badFd,
    });
    assert.equal(badUpload.status, 400);
  });

  it('tracks full lifecycle: post -> mark sold -> delist cascade -> undo -> closeout -> scoreboard', async () => {
    const createRes = await app.request('/api/items', {
      method: 'POST',
      headers: { Cookie: cookie, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        title: 'DeWalt Cordless Drill',
        priceCents: 6000,
        targetPlatforms: ['facebook', 'nextdoor', 'craigslist'],
      }),
    });
    const { item } = (await createRes.json()) as { item: { id: string } };

    // Post to Facebook & Nextdoor -> item auto-promotes to active.
    const fbRes = await app.request(`/api/items/${item.id}/listings/facebook`, {
      method: 'POST',
      headers: { Cookie: cookie, 'Content-Type': 'application/json' },
      body: JSON.stringify({ status: 'live', externalUrl: 'https://www.facebook.com/marketplace/item/12345' }),
    });
    const fbData = (await fbRes.json()) as { item: { status: string } };
    assert.equal(fbData.item.status, 'active');

    await app.request(`/api/items/${item.id}/listings/nextdoor`, {
      method: 'POST',
      headers: { Cookie: cookie, 'Content-Type': 'application/json' },
      body: JSON.stringify({ status: 'live', externalUrl: 'https://nextdoor.com/for_sale_and_free/999/' }),
    });

    // Drop price works cleanly.
    const dropRes = await app.request(`/api/items/${item.id}/drop-price`, {
      method: 'POST',
      headers: { Cookie: cookie, 'Content-Type': 'application/json' },
      body: JSON.stringify({ amountCents: 1000 }),
    });
    assert.equal(((await dropRes.json()) as { item: { priceCents: number } }).item.priceCents, 5000);

    // Mark sold on Facebook (already closed there) -> Nextdoor becomes delist_pending.
    const soldRes = await app.request(`/api/items/${item.id}/sold`, {
      method: 'POST',
      headers: { Cookie: cookie, 'Content-Type': 'application/json' },
      body: JSON.stringify({ soldPriceCents: 4500, soldPlatform: 'facebook', alreadyClosedOnSoldPlatform: true }),
    });
    const soldData = (await soldRes.json()) as {
      item: { status: string; soldPriceCents: number; listings: Array<{ platform: string; status: string }> };
      scoreboard: { earnedCents: number; clearedCount: number; pendingTakedownCount: number };
    };
    assert.equal(soldData.item.status, 'sold');
    assert.equal(soldData.scoreboard.earnedCents, 4500);
    assert.equal(soldData.scoreboard.clearedCount, 1);
    assert.equal(soldData.scoreboard.pendingTakedownCount, 1);

    // Undo restores item to active & listing back to live.
    const undoRes = await app.request(`/api/items/${item.id}/undo-sold`, {
      method: 'POST',
      headers: { Cookie: cookie },
    });
    const undoData = (await undoRes.json()) as { item: { status: string }; scoreboard: { earnedCents: number } };
    assert.equal(undoData.item.status, 'active');
    assert.equal(undoData.scoreboard.earnedCents, 0);

    // Mark sold again, then close Nextdoor listing -> pendingTakedownCount drops to 0.
    await app.request(`/api/items/${item.id}/sold`, {
      method: 'POST',
      headers: { Cookie: cookie, 'Content-Type': 'application/json' },
      body: JSON.stringify({ soldPriceCents: 4500, soldPlatform: 'facebook', alreadyClosedOnSoldPlatform: true }),
    });
    const closeRes = await app.request(`/api/items/${item.id}/listings/nextdoor/close`, {
      method: 'POST',
      headers: { Cookie: cookie },
    });
    const closeData = (await closeRes.json()) as { scoreboard: { pendingTakedownCount: number } };
    assert.equal(closeData.scoreboard.pendingTakedownCount, 0);
  });

  it('computes shared description, eBay sold comps URL, and Craigslist guardrails', () => {
    assert.equal(formatDollars(7500), '$75');
    assert.equal(formatDollars(0, true), 'Free');
    assert.equal(
      buildEbaySoldCompsUrl('Craftsman Mower'),
      'https://www.ebay.com/sch/i.html?_nkw=Craftsman%20Mower&LH_Sold=1&LH_Complete=1',
    );
    const desc = buildFullDescription(
      { description: 'Runs great.', condition: 'good' },
      { pickupFooter: 'Cash or Venmo.', crossStreets: 'Oak & Main' },
    );
    assert.match(desc, /Runs great\./);
    assert.match(desc, /Condition: Good\./);
    assert.match(desc, /Pickup near Oak & Main\./);

    const now = Date.now();
    const recentIso = new Date(now - 2 * 3600 * 1000).toISOString();
    const fakeItems = [1, 2, 3].map((n) => ({
      id: `item-${n}`,
      status: 'active' as const,
      title: `Item ${n}`,
      description: '',
      condition: 'good' as const,
      category: 'tools' as const,
      priceCents: 1000,
      isFree: false,
      targetPlatforms: ['craigslist' as const],
      soldPriceCents: null,
      soldPlatform: null,
      createdAt: recentIso,
      updatedAt: recentIso,
      listedAt: recentIso,
      soldAt: null,
      photos: [],
      listings: [
        {
          id: `l-${n}`,
          itemId: `item-${n}`,
          platform: 'craigslist' as const,
          status: 'live' as const,
          externalUrl: null,
          listedPriceCents: 1000,
          postedAt: recentIso,
          closedAt: null,
        },
      ],
    }));
    const guard = checkCraigslistGuardrail(fakeItems, 'item-1', now);
    assert.equal(guard.recent12hCount, 3);
    assert.equal(guard.itemPostedWithin48h, true);
    assert.equal(guard.warnings.length, 2);
  });
});

function signRs256Jwt(
  privateKey: crypto.KeyObject,
  header: Record<string, unknown>,
  payload: Record<string, unknown>,
): string {
  const h = Buffer.from(JSON.stringify(header)).toString('base64url');
  const p = Buffer.from(JSON.stringify(payload)).toString('base64url');
  const sig = crypto.sign('RSA-SHA256', Buffer.from(`${h}.${p}`), privateKey).toString('base64url');
  return `${h}.${p}.${sig}`;
}

describe('Cloudflare Access JWT verification', () => {
  it('verifies RS256 Cf-Access-Jwt-Assertion, auto-provisions user, and fails closed on invalid JWTs', async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'curbside-cf-test-'));
    const { publicKey, privateKey } = crypto.generateKeyPairSync('rsa', { modulusLength: 2048 });
    const otherKey = crypto.generateKeyPairSync('rsa', { modulusLength: 2048 });
    const jwk = { ...(publicKey.export({ format: 'jwk' }) as CloudflareJwk), kid: 'test-kid-1' };
    const aud = 'test-aud-12345';
    const teamDomain = 'rudbase.cloudflareaccess.com';

    const { app: cfApp, db: cfDb } = createApp({
      dbPath: path.join(tmp, 'cf.db'),
      uploadsDir: path.join(tmp, 'uploads'),
      secureCookie: true,
      cloudflareAccess: { teamDomain, aud, fetchJwks: async () => [jwk] },
    });

    try {
      const nowSec = Math.floor(Date.now() / 1000);
      const validJwt = signRs256Jwt(
        privateKey,
        { alg: 'RS256', kid: 'test-kid-1', typ: 'JWT' },
        { iss: `https://${teamDomain}`, aud: [aud], exp: nowSec + 600, email: 'rudyorre@gmail.com' },
      );

      // Unauthenticated request fails closed and skips local first-run setup.
      const unauthStatus = await cfApp.request('/api/auth/status');
      assert.deepEqual(await unauthStatus.json(), {
        needsSetup: false,
        authenticated: false,
        username: null,
        authProvider: 'cloudflare',
      });
      assert.equal((await cfApp.request('/api/bootstrap')).status, 401);

      // Valid Cloudflare Access JWT authenticates and auto-provisions user.
      const authedStatus = await cfApp.request('/api/auth/status', {
        headers: { 'Cf-Access-Jwt-Assertion': validJwt },
      });
      assert.deepEqual(await authedStatus.json(), {
        needsSetup: false,
        authenticated: true,
        username: 'rudyorre@gmail.com',
        authProvider: 'cloudflare',
      });

      const bootRes = await cfApp.request('/api/bootstrap', {
        headers: { 'Cf-Access-Jwt-Assertion': validJwt },
      });
      assert.equal(bootRes.status, 200);
      assert.equal(((await bootRes.json()) as { username: string }).username, 'rudyorre@gmail.com');

      // CF_Authorization cookie fallback works too.
      const cookieBoot = await cfApp.request('/api/bootstrap', {
        headers: { Cookie: `CF_Authorization=${validJwt}` },
      });
      assert.equal(cookieBoot.status, 200);

      // Auto-provisioned external user cannot log in with a password.
      const pwLogin = await cfApp.request('/api/auth/login', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ username: 'rudyorre@gmail.com', password: 'external:cloudflare-access' }),
      });
      assert.equal(pwLogin.status, 401);

      // Wrong signature, wrong aud, wrong iss, and expired JWT all fail closed.
      const badSig = signRs256Jwt(
        otherKey.privateKey,
        { alg: 'RS256', kid: 'test-kid-1' },
        { iss: `https://${teamDomain}`, aud: [aud], exp: nowSec + 600, email: 'rudyorre@gmail.com' },
      );
      const wrongAud = signRs256Jwt(
        privateKey,
        { alg: 'RS256', kid: 'test-kid-1' },
        { iss: `https://${teamDomain}`, aud: ['wrong-aud'], exp: nowSec + 600, email: 'rudyorre@gmail.com' },
      );
      const wrongIss = signRs256Jwt(
        privateKey,
        { alg: 'RS256', kid: 'test-kid-1' },
        { iss: 'https://evil.cloudflareaccess.com', aud: [aud], exp: nowSec + 600, email: 'rudyorre@gmail.com' },
      );
      const expired = signRs256Jwt(
        privateKey,
        { alg: 'RS256', kid: 'test-kid-1' },
        { iss: `https://${teamDomain}`, aud: [aud], exp: nowSec - 120, email: 'rudyorre@gmail.com' },
      );

      for (const badJwt of [badSig, wrongAud, wrongIss, expired, 'not-a-jwt']) {
        const res = await cfApp.request('/api/bootstrap', {
          headers: { 'Cf-Access-Jwt-Assertion': badJwt },
        });
        assert.equal(res.status, 401);
      }
    } finally {
      cfDb.close();
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });
});
