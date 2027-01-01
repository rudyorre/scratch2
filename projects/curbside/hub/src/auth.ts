import crypto from 'node:crypto';
import type { Context } from 'hono';

export const SESSION_COOKIE_NAME = 'curbside_session';
export const CF_ACCESS_COOKIE_NAME = 'CF_Authorization';
export const SESSION_TTL_MS = 90 * 24 * 60 * 60 * 1000;
export const MAGIC_LINK_TTL_MS = 10 * 60 * 1000;

export interface CloudflareJwk extends crypto.JsonWebKey {
  kid?: string;
}

export interface CloudflareAccessConfig {
  teamDomain: string;
  aud: string;
  fetchJwks?: () => Promise<CloudflareJwk[]>;
}

function normalizeTeamDomain(raw: string): string {
  return raw
    .trim()
    .replace(/^https?:\/\//i, '')
    .replace(/\/+$/, '')
    .toLowerCase();
}

function decodeBase64UrlJson<T>(segment: string): T | null {
  try {
    return JSON.parse(Buffer.from(segment, 'base64url').toString('utf8')) as T;
  } catch {
    return null;
  }
}

export class CloudflareAccessVerifier {
  readonly teamDomain: string;
  readonly issuer: string;
  readonly aud: string;
  private readonly fetchJwksFn: () => Promise<CloudflareJwk[]>;
  private cachedKeys = new Map<string, crypto.KeyObject>();
  private cacheExpiresAt = 0;
  private lastFetchAt = 0;

  constructor(config: CloudflareAccessConfig) {
    this.teamDomain = normalizeTeamDomain(config.teamDomain);
    if (!this.teamDomain) throw new Error('Cloudflare Access teamDomain cannot be empty.');
    this.aud = config.aud.trim();
    if (!this.aud) throw new Error('Cloudflare Access aud cannot be empty.');
    this.issuer = `https://${this.teamDomain}`;
    this.fetchJwksFn =
      config.fetchJwks ??
      (async () => {
        const res = await fetch(`${this.issuer}/cdn-cgi/access/certs`, {
          headers: { Accept: 'application/json' },
        });
        if (!res.ok) throw new Error(`Failed to fetch Cloudflare Access certs (${res.status})`);
        const body = (await res.json()) as { keys?: CloudflareJwk[] };
        return Array.isArray(body.keys) ? body.keys : [];
      });
  }

  private async getPublicKey(kid: string, nowMs: number): Promise<crypto.KeyObject | null> {
    if (nowMs < this.cacheExpiresAt && this.cachedKeys.has(kid)) {
      return this.cachedKeys.get(kid) ?? null;
    }
    // Avoid hammering certs endpoint on repeated forged unknown kids.
    if (this.cachedKeys.size > 0 && nowMs < this.cacheExpiresAt && nowMs - this.lastFetchAt < 30_000) {
      return null;
    }
    try {
      this.lastFetchAt = nowMs;
      const jwks = await this.fetchJwksFn();
      const next = new Map<string, crypto.KeyObject>();
      for (const jwk of jwks) {
        if (!jwk.kid) continue;
        try {
          next.set(jwk.kid, crypto.createPublicKey({ key: jwk, format: 'jwk' }));
        } catch {
          // Skip malformed key entries.
        }
      }
      if (next.size > 0) {
        this.cachedKeys = next;
        this.cacheExpiresAt = nowMs + 15 * 60 * 1000;
      }
      return this.cachedKeys.get(kid) ?? null;
    } catch {
      return null;
    }
  }

  async verify(jwt: string, nowMs = Date.now()): Promise<{ email: string } | null> {
    const parts = jwt.trim().split('.');
    if (parts.length !== 3) return null;
    const [headerB64, payloadB64, sigB64] = parts;
    if (!headerB64 || !payloadB64 || !sigB64) return null;

    const header = decodeBase64UrlJson<{ alg?: unknown; kid?: unknown }>(headerB64);
    const payload = decodeBase64UrlJson<{
      iss?: unknown;
      aud?: unknown;
      exp?: unknown;
      nbf?: unknown;
      email?: unknown;
    }>(payloadB64);
    if (!header || !payload) return null;

    if (header.alg !== 'RS256' || typeof header.kid !== 'string' || !header.kid) return null;
    if (payload.iss !== this.issuer) return null;

    const audList = Array.isArray(payload.aud)
      ? payload.aud
      : typeof payload.aud === 'string'
        ? [payload.aud]
        : [];
    if (!audList.includes(this.aud)) return null;

    const nowSec = Math.floor(nowMs / 1000);
    if (typeof payload.exp !== 'number' || payload.exp <= nowSec - 30) return null;
    if (payload.nbf !== undefined && (typeof payload.nbf !== 'number' || payload.nbf > nowSec + 60)) {
      return null;
    }
    if (typeof payload.email !== 'string' || !payload.email.includes('@')) return null;

    const key = await this.getPublicKey(header.kid, nowMs);
    if (!key) return null;

    const signature = Buffer.from(sigB64, 'base64url');
    const verified = crypto.verify('RSA-SHA256', Buffer.from(`${headerB64}.${payloadB64}`), key, signature);
    if (!verified) return null;

    return { email: payload.email.trim().toLowerCase() };
  }
}

export function randomToken(bytes = 32): string {
  return crypto.randomBytes(bytes).toString('hex');
}

export function sha256(value: string): string {
  return crypto.createHash('sha256').update(value).digest('hex');
}

export function hashPassword(password: string): string {
  const salt = crypto.randomBytes(16).toString('hex');
  const derived = crypto.scryptSync(password, salt, 64).toString('hex');
  return `scrypt:${salt}:${derived}`;
}

export function verifyPassword(password: string, stored: string): boolean {
  const parts = stored.split(':');
  if (parts.length !== 3 || parts[0] !== 'scrypt') return false;
  const [, salt, hexHash] = parts;
  const expected = Buffer.from(hexHash, 'hex');
  const actual = crypto.scryptSync(password, salt, expected.length);
  if (actual.length !== expected.length) return false;
  return crypto.timingSafeEqual(actual, expected);
}

export function parseCookies(header: string | undefined): Record<string, string> {
  const result: Record<string, string> = {};
  if (!header) return result;
  for (const pair of header.split(';')) {
    const idx = pair.indexOf('=');
    if (idx === -1) continue;
    const key = pair.slice(0, idx).trim();
    const val = pair.slice(idx + 1).trim();
    if (key) result[key] = decodeURIComponent(val);
  }
  return result;
}

export function buildSessionCookie(
  token: string,
  options: { secure: boolean; maxAgeSeconds?: number },
): string {
  const maxAge = options.maxAgeSeconds ?? Math.floor(SESSION_TTL_MS / 1000);
  const parts = [
    `${SESSION_COOKIE_NAME}=${encodeURIComponent(token)}`,
    'Path=/',
    'HttpOnly',
    'SameSite=Lax',
    `Max-Age=${maxAge}`,
  ];
  if (options.secure) parts.push('Secure');
  return parts.join('; ');
}

export function clearSessionCookie(secure: boolean): string {
  return buildSessionCookie('', { secure, maxAgeSeconds: 0 });
}

export function isHttpsRequest(c: Context, forceSecure?: boolean): boolean {
  if (forceSecure === true) return true;
  if (forceSecure === false) return false;
  const proto = c.req.header('x-forwarded-proto');
  if (proto) return proto.split(',')[0].trim() === 'https';
  return c.req.url.startsWith('https://');
}

export function getClientIp(c: Context): string {
  const cf = c.req.header('cf-connecting-ip');
  if (cf) return cf.trim();
  const forwarded = c.req.header('x-forwarded-for');
  if (forwarded) return forwarded.split(',')[0].trim();
  return 'local';
}

export class LoginRateLimiter {
  private readonly attempts = new Map<string, number[]>();
  private readonly maxAttempts: number;
  private readonly windowMs: number;

  constructor(maxAttempts = 8, windowMs = 15 * 60 * 1000) {
    this.maxAttempts = maxAttempts;
    this.windowMs = windowMs;
  }

  check(key: string, now = Date.now()): { allowed: boolean; retryAfterSeconds: number } {
    const cutoff = now - this.windowMs;
    const list = (this.attempts.get(key) ?? []).filter((ts) => ts > cutoff);
    if (list.length >= this.maxAttempts) {
      const oldest = list[0];
      const retryAfterSeconds = Math.max(1, Math.ceil((oldest + this.windowMs - now) / 1000));
      this.attempts.set(key, list);
      return { allowed: false, retryAfterSeconds };
    }
    this.attempts.set(key, list);
    return { allowed: true, retryAfterSeconds: 0 };
  }

  recordFailure(key: string, now = Date.now()): void {
    const cutoff = now - this.windowMs;
    const list = (this.attempts.get(key) ?? []).filter((ts) => ts > cutoff);
    list.push(now);
    this.attempts.set(key, list);
  }

  clear(key: string): void {
    this.attempts.delete(key);
  }
}
