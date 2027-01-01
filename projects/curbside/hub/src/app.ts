import fs from 'node:fs';
import path from 'node:path';
import { Hono, type Context } from 'hono';
import {
  PLATFORMS,
  type CurbsideSettings,
  type Platform,
} from '../../shared/types.ts';
import {
  CF_ACCESS_COOKIE_NAME,
  CloudflareAccessVerifier,
  LoginRateLimiter,
  SESSION_COOKIE_NAME,
  buildSessionCookie,
  clearSessionCookie,
  getClientIp,
  isHttpsRequest,
  parseCookies,
  type CloudflareAccessConfig,
} from './auth.ts';
import { CurbsideDb } from './db.ts';
import { processAndSavePhoto, safePhotoPath } from './images.ts';

export interface CreateAppOptions {
  dbPath: string;
  uploadsDir: string;
  webDistDir?: string;
  secureCookie?: boolean;
  adminUser?: string;
  adminPass?: string;
  cloudflareAccess?: CloudflareAccessConfig;
  rateLimiter?: LoginRateLimiter;
}

type AuthUser = { id: string; username: string; provider: 'local' | 'cloudflare' | 'token' };

const MIME_BY_EXT: Record<string, string> = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.ico': 'image/x-icon',
  '.json': 'application/json; charset=utf-8',
  '.webmanifest': 'application/manifest+json; charset=utf-8',
};

function isPlatform(value: string): value is Platform {
  return (PLATFORMS as readonly string[]).includes(value);
}

export function createApp(options: CreateAppOptions): { app: Hono; db: CurbsideDb } {
  const db = new CurbsideDb(options.dbPath);
  const rateLimiter = options.rateLimiter ?? new LoginRateLimiter();
  const cfVerifier = options.cloudflareAccess
    ? new CloudflareAccessVerifier(options.cloudflareAccess)
    : null;

  if (!db.hasAnyUser() && options.adminUser && options.adminPass) {
    db.createUser(options.adminUser, options.adminPass);
  }

  const app = new Hono();

  app.use('*', async (c, next) => {
    await next();
    c.header('X-Robots-Tag', 'noindex, nofollow');
    c.header('X-Content-Type-Options', 'nosniff');
    c.header('Referrer-Policy', 'same-origin');
  });

  app.get('/robots.txt', (c) => c.text('User-agent: *\nDisallow: /\n'));
  app.get('/api/health', (c) => c.json({ ok: true }));

  const resolveAuth = async (c: Context): Promise<AuthUser | null> => {
    const authHeader = c.req.header('authorization');
    if (authHeader?.startsWith('Bearer ')) {
      const token = authHeader.slice(7).trim();
      if (token) {
        const user = db.validateApiToken(token);
        if (user) return { ...user, provider: 'token' };
      }
    }
    const cookies = parseCookies(c.req.header('cookie'));
    if (cfVerifier) {
      const jwt = c.req.header('cf-access-jwt-assertion') ?? cookies[CF_ACCESS_COOKIE_NAME];
      if (jwt) {
        const verified = await cfVerifier.verify(jwt);
        if (verified) {
          const user = db.ensureExternalUser(verified.email);
          return { ...user, provider: 'cloudflare' };
        }
      }
    }
    const sessionToken = cookies[SESSION_COOKIE_NAME];
    if (sessionToken) {
      const user = db.validateSession(sessionToken);
      if (user) return { ...user, provider: 'local' };
    }
    return null;
  };

  app.get('/api/auth/status', async (c) => {
    const user = await resolveAuth(c);
    return c.json({
      needsSetup: !cfVerifier && !db.hasAnyUser(),
      authenticated: Boolean(user),
      username: user?.username ?? null,
      authProvider: user?.provider ?? (cfVerifier ? 'cloudflare' : 'local'),
    });
  });

  app.post('/api/auth/setup', async (c) => {
    if (db.hasAnyUser()) {
      return c.json({ error: 'Account is already set up. Please sign in.' }, 409);
    }
    const body = (await c.req.json().catch(() => ({}))) as { username?: string; password?: string };
    try {
      const user = db.createUser(body.username ?? '', body.password ?? '');
      const token = db.createSession(user.id);
      c.header('Set-Cookie', buildSessionCookie(token, { secure: isHttpsRequest(c, options.secureCookie) }));
      return c.json({ ok: true, username: user.username }, 201);
    } catch (err) {
      return c.json({ error: err instanceof Error ? err.message : 'Setup failed.' }, 400);
    }
  });

  app.post('/api/auth/login', async (c) => {
    const ip = getClientIp(c);
    const rate = rateLimiter.check(ip);
    if (!rate.allowed) {
      c.header('Retry-After', String(rate.retryAfterSeconds));
      return c.json({ error: 'Too many sign-in tries. Please wait a few minutes and try again.' }, 429);
    }
    const body = (await c.req.json().catch(() => ({}))) as { username?: string; password?: string };
    const user = db.authenticateUser(body.username ?? '', body.password ?? '');
    if (!user) {
      rateLimiter.recordFailure(ip);
      return c.json({ error: 'Wrong username or password.' }, 401);
    }
    rateLimiter.clear(ip);
    const token = db.createSession(user.id);
    c.header('Set-Cookie', buildSessionCookie(token, { secure: isHttpsRequest(c, options.secureCookie) }));
    return c.json({ ok: true, username: user.username });
  });

  app.post('/api/auth/logout', (c) => {
    const cookies = parseCookies(c.req.header('cookie'));
    const sessionToken = cookies[SESSION_COOKIE_NAME];
    if (sessionToken) db.deleteSession(sessionToken);
    c.header('Set-Cookie', clearSessionCookie(isHttpsRequest(c, options.secureCookie)));
    return c.json({ ok: true });
  });

  app.get('/api/auth/magic/:token', (c) => {
    const user = db.consumeMagicLink(c.req.param('token'));
    if (!user) {
      return c.text('This sign-in link expired or was already used. Ask Rudy for a fresh QR code or sign in with your password.', 401);
    }
    const sessionToken = db.createSession(user.id);
    c.header('Set-Cookie', buildSessionCookie(sessionToken, { secure: isHttpsRequest(c, options.secureCookie) }));
    const nextPath = c.req.query('next');
    const safeNext = nextPath && nextPath.startsWith('/') && !nextPath.startsWith('//') ? nextPath : '/';
    return c.redirect(safeNext, 302);
  });

  const requireAuth = async (c: Context): Promise<AuthUser | Response> => {
    const user = await resolveAuth(c);
    if (!user) return c.json({ error: 'Please sign in first.' }, 401);
    return user;
  };

  app.post('/api/auth/magic-link', async (c) => {
    const user = await requireAuth(c);
    if (user instanceof Response) return user;
    const body = (await c.req.json().catch(() => ({}))) as { nextPath?: string };
    const { token, expiresAt } = db.createMagicLink(user.id);
    const nextQuery =
      body.nextPath && body.nextPath.startsWith('/') && !body.nextPath.startsWith('//')
        ? `?next=${encodeURIComponent(body.nextPath)}`
        : '';
    return c.json({ path: `/api/auth/magic/${token}${nextQuery}`, expiresAt });
  });

  app.get('/api/auth/tokens', async (c) => {
    const user = await requireAuth(c);
    if (user instanceof Response) return user;
    return c.json({ tokens: db.listApiTokens(user.id) });
  });

  app.post('/api/auth/tokens', async (c) => {
    const user = await requireAuth(c);
    if (user instanceof Response) return user;
    const body = (await c.req.json().catch(() => ({}))) as { label?: string };
    const created = db.createApiToken(user.id, body.label ?? 'Windows Chrome Extension');
    return c.json(created, 201);
  });

  app.delete('/api/auth/tokens/:id', async (c) => {
    const user = await requireAuth(c);
    if (user instanceof Response) return user;
    const ok = db.revokeApiToken(user.id, c.req.param('id'));
    return ok ? c.json({ ok: true }) : c.json({ error: 'Token not found.' }, 404);
  });

  app.get('/api/bootstrap', async (c) => {
    const user = await requireAuth(c);
    if (user instanceof Response) return user;
    return c.json({
      username: user.username,
      items: db.listItems(),
      settings: db.getSettings(),
      scoreboard: db.getScoreboard(),
    });
  });

  app.get('/api/items', async (c) => {
    const user = await requireAuth(c);
    if (user instanceof Response) return user;
    return c.json({ items: db.listItems(), scoreboard: db.getScoreboard() });
  });

  app.post('/api/items', async (c) => {
    const user = await requireAuth(c);
    if (user instanceof Response) return user;
    const body = (await c.req.json().catch(() => ({}))) as Parameters<CurbsideDb['createItem']>[0];
    const item = db.createItem(body);
    return c.json({ item, scoreboard: db.getScoreboard() }, 201);
  });

  app.get('/api/items/:id', async (c) => {
    const user = await requireAuth(c);
    if (user instanceof Response) return user;
    const item = db.getItem(c.req.param('id'));
    if (!item) return c.json({ error: 'Item not found.' }, 404);
    return c.json({ item });
  });

  app.patch('/api/items/:id', async (c) => {
    const user = await requireAuth(c);
    if (user instanceof Response) return user;
    const body = (await c.req.json().catch(() => ({}))) as Parameters<CurbsideDb['updateItem']>[1];
    const item = db.updateItem(c.req.param('id'), body);
    if (!item) return c.json({ error: 'Item not found.' }, 404);
    return c.json({ item, scoreboard: db.getScoreboard() });
  });

  app.delete('/api/items/:id', async (c) => {
    const user = await requireAuth(c);
    if (user instanceof Response) return user;
    const res = db.deleteItem(c.req.param('id'));
    if (!res.deleted) return c.json({ error: 'Item not found.' }, 404);
    for (const fileName of res.fileNames) {
      try {
        fs.unlinkSync(safePhotoPath(options.uploadsDir, fileName));
      } catch {
        // Best-effort cleanup of local file.
      }
    }
    return c.json({ ok: true, scoreboard: db.getScoreboard() });
  });

  app.post('/api/items/:id/photos', async (c) => {
    const user = await requireAuth(c);
    if (user instanceof Response) return user;
    const itemId = c.req.param('id');
    if (!db.getItem(itemId)) return c.json({ error: 'Item not found.' }, 404);

    const formData = await c.req.formData().catch(() => null);
    if (!formData) return c.json({ error: 'Expected multipart photo upload.' }, 400);

    const files: File[] = [];
    for (const [, value] of formData.entries()) {
      if (value instanceof File) files.push(value);
    }
    if (files.length === 0) return c.json({ error: 'No photos attached.' }, 400);

    const saved = [];
    for (const file of files) {
      try {
        const buffer = Buffer.from(await file.arrayBuffer());
        const processed = await processAndSavePhoto(buffer, options.uploadsDir);
        const photo = db.addPhoto(itemId, processed.fileName, processed.width, processed.height);
        if (photo) saved.push(photo);
      } catch (err) {
        return c.json(
          { error: err instanceof Error ? err.message : 'Could not read image file.' },
          400,
        );
      }
    }

    return c.json({ photos: saved, item: db.getItem(itemId) }, 201);
  });

  app.get('/api/photos/:id', async (c) => {
    const user = await requireAuth(c);
    if (user instanceof Response) return user;
    const photo = db.getPhotoRecord(c.req.param('id'));
    if (!photo) return c.json({ error: 'Photo not found.' }, 404);
    try {
      const filePath = safePhotoPath(options.uploadsDir, photo.fileName);
      const data = fs.readFileSync(filePath);
      return new Response(data, {
        status: 200,
        headers: {
          'Content-Type': 'image/jpeg',
          'Cache-Control': 'private, max-age=3600',
          'X-Content-Type-Options': 'nosniff',
        },
      });
    } catch {
      return c.json({ error: 'Photo file missing.' }, 404);
    }
  });

  app.delete('/api/photos/:id', async (c) => {
    const user = await requireAuth(c);
    if (user instanceof Response) return user;
    const res = db.deletePhoto(c.req.param('id'));
    if (!res.deleted) return c.json({ error: 'Photo not found.' }, 404);
    if (res.fileName) {
      try {
        fs.unlinkSync(safePhotoPath(options.uploadsDir, res.fileName));
      } catch {
        // Ignore already-removed file.
      }
    }
    return c.json({ ok: true });
  });

  app.post('/api/items/:id/sold', async (c) => {
    const user = await requireAuth(c);
    if (user instanceof Response) return user;
    const body = (await c.req.json().catch(() => ({}))) as {
      soldPriceCents?: number;
      soldPlatform?: string | null;
      alreadyClosedOnSoldPlatform?: boolean;
    };
    const item = db.markItemSold(c.req.param('id'), body);
    if (!item) return c.json({ error: 'Item not found.' }, 404);
    return c.json({ item, scoreboard: db.getScoreboard() });
  });

  app.post('/api/items/:id/undo-sold', async (c) => {
    const user = await requireAuth(c);
    if (user instanceof Response) return user;
    const item = db.undoItemSold(c.req.param('id'));
    if (!item) return c.json({ error: 'Item not found.' }, 404);
    return c.json({ item, scoreboard: db.getScoreboard() });
  });

  app.post('/api/items/:id/donated', async (c) => {
    const user = await requireAuth(c);
    if (user instanceof Response) return user;
    const item = db.markItemDonated(c.req.param('id'));
    if (!item) return c.json({ error: 'Item not found.' }, 404);
    return c.json({ item, scoreboard: db.getScoreboard() });
  });

  app.post('/api/items/:id/drop-price', async (c) => {
    const user = await requireAuth(c);
    if (user instanceof Response) return user;
    const body = (await c.req.json().catch(() => ({}))) as { amountCents?: number };
    const item = db.dropItemPrice(c.req.param('id'), body.amountCents);
    if (!item) return c.json({ error: 'Item not found.' }, 404);
    return c.json({ item, scoreboard: db.getScoreboard() });
  });

  app.post('/api/items/:id/make-free', async (c) => {
    const user = await requireAuth(c);
    if (user instanceof Response) return user;
    const item = db.updateItem(c.req.param('id'), { priceCents: 0, isFree: true });
    if (!item) return c.json({ error: 'Item not found.' }, 404);
    return c.json({ item, scoreboard: db.getScoreboard() });
  });

  app.post('/api/items/:id/listings/:platform', async (c) => {
    const user = await requireAuth(c);
    if (user instanceof Response) return user;
    const platform = c.req.param('platform');
    if (!isPlatform(platform)) return c.json({ error: 'Unsupported platform.' }, 400);
    const body = (await c.req.json().catch(() => ({}))) as {
      status?: 'pending' | 'live' | 'delist_pending' | 'closed';
      externalUrl?: string | null;
      listedPriceCents?: number | null;
    };
    const item = db.upsertPlatformListing(c.req.param('id'), platform, body);
    if (!item) return c.json({ error: 'Item not found.' }, 404);
    return c.json({ item, scoreboard: db.getScoreboard() });
  });

  app.post('/api/items/:id/listings/:platform/close', async (c) => {
    const user = await requireAuth(c);
    if (user instanceof Response) return user;
    const platform = c.req.param('platform');
    if (!isPlatform(platform)) return c.json({ error: 'Unsupported platform.' }, 400);
    const item = db.markListingClosed(c.req.param('id'), platform);
    if (!item) return c.json({ error: 'Item not found.' }, 404);
    return c.json({ item, scoreboard: db.getScoreboard() });
  });

  app.get('/api/settings', async (c) => {
    const user = await requireAuth(c);
    if (user instanceof Response) return user;
    return c.json({ settings: db.getSettings() });
  });

  app.patch('/api/settings', async (c) => {
    const user = await requireAuth(c);
    if (user instanceof Response) return user;
    const body = (await c.req.json().catch(() => ({}))) as Partial<CurbsideSettings>;
    return c.json({ settings: db.updateSettings(body) });
  });

  // Serve built web app when present (SPA fallback for client routes like /quick-photo/:id).
  if (options.webDistDir && fs.existsSync(options.webDistDir)) {
    const distRoot = path.resolve(options.webDistDir);
    app.get('*', (c) => {
      if (c.req.path.startsWith('/api/')) return c.json({ error: 'Not found.' }, 404);
      const reqPath = c.req.path === '/' ? '/index.html' : c.req.path;
      const candidate = path.resolve(distRoot, `.${reqPath}`);
      if (candidate.startsWith(distRoot) && fs.existsSync(candidate) && fs.statSync(candidate).isFile()) {
        const ext = path.extname(candidate).toLowerCase();
        return new Response(fs.readFileSync(candidate), {
          headers: { 'Content-Type': MIME_BY_EXT[ext] ?? 'application/octet-stream' },
        });
      }
      const indexHtml = path.join(distRoot, 'index.html');
      if (fs.existsSync(indexHtml)) {
        return new Response(fs.readFileSync(indexHtml), {
          headers: { 'Content-Type': 'text/html; charset=utf-8' },
        });
      }
      return c.text('Curbside Hub running. Build web/ to serve the UI.', 200);
    });
  }

  return { app, db };
}
