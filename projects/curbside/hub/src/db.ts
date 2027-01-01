import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import {
  CATEGORIES,
  CONDITIONS,
  DEFAULT_SETTINGS,
  PLATFORMS,
  type CurbsideSettings,
  type ItemCategory,
  type ItemCondition,
  type ItemPhoto,
  type ItemRecord,
  type ItemStatus,
  type ListingStatus,
  type Platform,
  type PlatformListing,
  type ScoreboardStats,
} from '../../shared/types.ts';
import { MAGIC_LINK_TTL_MS, SESSION_TTL_MS, hashPassword, randomToken, sha256, verifyPassword } from './auth.ts';

interface UserRow {
  id: string;
  username: string;
  password_hash: string;
}

interface ItemRow {
  id: string;
  status: string;
  title: string;
  description: string;
  condition: string;
  category: string;
  price_cents: number;
  is_free: number;
  target_platforms_json: string;
  sold_price_cents: number | null;
  sold_platform: string | null;
  created_at: string;
  updated_at: string;
  listed_at: string | null;
  sold_at: string | null;
}

interface PhotoRow {
  id: string;
  item_id: string;
  file_name: string;
  width: number;
  height: number;
  sort_order: number;
}

interface ListingRow {
  id: string;
  item_id: string;
  platform: string;
  status: string;
  external_url: string | null;
  listed_price_cents: number | null;
  posted_at: string | null;
  closed_at: string | null;
}

export interface ApiTokenInfo {
  id: string;
  label: string;
  createdAt: string;
  revokedAt: string | null;
}

function isPlatform(value: unknown): value is Platform {
  return typeof value === 'string' && (PLATFORMS as readonly string[]).includes(value);
}

function normalizePlatforms(input: unknown, fallback: Platform[]): Platform[] {
  if (!Array.isArray(input)) return [...fallback];
  const deduped = Array.from(new Set(input.filter(isPlatform)));
  return deduped.length > 0 ? deduped : [...fallback];
}

function normalizeCondition(input: unknown): ItemCondition {
  return typeof input === 'string' && (CONDITIONS as readonly string[]).includes(input)
    ? (input as ItemCondition)
    : 'good';
}

function normalizeCategory(input: unknown): ItemCategory {
  return typeof input === 'string' && (CATEGORIES as readonly string[]).includes(input)
    ? (input as ItemCategory)
    : 'other';
}

export class CurbsideDb {
  readonly sqlite: DatabaseSync;

  constructor(dbPath: string) {
    if (dbPath !== ':memory:') {
      fs.mkdirSync(path.dirname(dbPath), { recursive: true });
    }
    this.sqlite = new DatabaseSync(dbPath);
    this.sqlite.exec('PRAGMA journal_mode = WAL;');
    this.sqlite.exec('PRAGMA foreign_keys = ON;');
    this.migrate();
  }

  close(): void {
    this.sqlite.close();
  }

  private migrate(): void {
    this.sqlite.exec(`
      CREATE TABLE IF NOT EXISTS users (
        id TEXT PRIMARY KEY,
        username TEXT NOT NULL UNIQUE,
        password_hash TEXT NOT NULL,
        created_at TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS sessions (
        token_hash TEXT PRIMARY KEY,
        user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
        expires_at TEXT NOT NULL,
        created_at TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS magic_links (
        token_hash TEXT PRIMARY KEY,
        user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
        expires_at TEXT NOT NULL,
        used_at TEXT
      );

      CREATE TABLE IF NOT EXISTS api_tokens (
        id TEXT PRIMARY KEY,
        token_hash TEXT NOT NULL UNIQUE,
        user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
        label TEXT NOT NULL,
        created_at TEXT NOT NULL,
        revoked_at TEXT
      );

      CREATE TABLE IF NOT EXISTS items (
        id TEXT PRIMARY KEY,
        status TEXT NOT NULL DEFAULT 'ready',
        title TEXT NOT NULL DEFAULT '',
        description TEXT NOT NULL DEFAULT '',
        condition TEXT NOT NULL DEFAULT 'good',
        category TEXT NOT NULL DEFAULT 'other',
        price_cents INTEGER NOT NULL DEFAULT 0,
        is_free INTEGER NOT NULL DEFAULT 0,
        target_platforms_json TEXT NOT NULL DEFAULT '["facebook","nextdoor","craigslist"]',
        sold_price_cents INTEGER,
        sold_platform TEXT,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        listed_at TEXT,
        sold_at TEXT
      );

      CREATE TABLE IF NOT EXISTS item_photos (
        id TEXT PRIMARY KEY,
        item_id TEXT NOT NULL REFERENCES items(id) ON DELETE CASCADE,
        file_name TEXT NOT NULL,
        width INTEGER NOT NULL DEFAULT 0,
        height INTEGER NOT NULL DEFAULT 0,
        sort_order INTEGER NOT NULL DEFAULT 0,
        created_at TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS platform_listings (
        id TEXT PRIMARY KEY,
        item_id TEXT NOT NULL REFERENCES items(id) ON DELETE CASCADE,
        platform TEXT NOT NULL,
        status TEXT NOT NULL DEFAULT 'pending',
        external_url TEXT,
        listed_price_cents INTEGER,
        posted_at TEXT,
        closed_at TEXT,
        UNIQUE(item_id, platform)
      );

      CREATE TABLE IF NOT EXISTS settings (
        key TEXT PRIMARY KEY,
        value TEXT NOT NULL
      );
    `);
  }

  hasAnyUser(): boolean {
    const row = this.sqlite.prepare('SELECT COUNT(*) AS count FROM users').get() as { count: number };
    return row.count > 0;
  }

  createUser(username: string, password: string): { id: string; username: string } {
    const clean = username.trim().toLowerCase();
    if (clean.length < 2) throw new Error('Username must be at least 2 characters.');
    if (password.length < 6) throw new Error('Password must be at least 6 characters.');
    const id = crypto.randomUUID();
    const now = new Date().toISOString();
    this.sqlite
      .prepare('INSERT INTO users (id, username, password_hash, created_at) VALUES (?, ?, ?, ?)')
      .run(id, clean, hashPassword(password), now);
    return { id, username: clean };
  }

  ensureExternalUser(email: string): { id: string; username: string } {
    const clean = email.trim().toLowerCase();
    const existing = this.sqlite
      .prepare('SELECT id, username FROM users WHERE username = ?')
      .get(clean) as { id: string; username: string } | undefined;
    if (existing) return existing;
    const id = crypto.randomUUID();
    const now = new Date().toISOString();
    // Prefix 'external:' is always rejected by verifyPassword() so password login stays disabled.
    this.sqlite
      .prepare('INSERT INTO users (id, username, password_hash, created_at) VALUES (?, ?, ?, ?)')
      .run(id, clean, 'external:cloudflare-access', now);
    return { id, username: clean };
  }

  authenticateUser(username: string, password: string): { id: string; username: string } | null {
    const clean = username.trim().toLowerCase();
    const row = this.sqlite
      .prepare('SELECT id, username, password_hash FROM users WHERE username = ?')
      .get(clean) as UserRow | undefined;
    if (!row) return null;
    if (!verifyPassword(password, row.password_hash)) return null;
    return { id: row.id, username: row.username };
  }

  createSession(userId: string): string {
    const token = randomToken(32);
    const now = Date.now();
    this.sqlite
      .prepare('INSERT INTO sessions (token_hash, user_id, expires_at, created_at) VALUES (?, ?, ?, ?)')
      .run(sha256(token), userId, new Date(now + SESSION_TTL_MS).toISOString(), new Date(now).toISOString());
    return token;
  }

  validateSession(token: string): { id: string; username: string } | null {
    const tokenHash = sha256(token);
    const row = this.sqlite
      .prepare(
        `SELECT u.id, u.username, s.expires_at
         FROM sessions s JOIN users u ON u.id = s.user_id
         WHERE s.token_hash = ?`,
      )
      .get(tokenHash) as { id: string; username: string; expires_at: string } | undefined;
    if (!row) return null;
    if (Date.parse(row.expires_at) <= Date.now()) {
      this.sqlite.prepare('DELETE FROM sessions WHERE token_hash = ?').run(tokenHash);
      return null;
    }
    // Rolling refresh when session is within 60 days of expiring.
    const nextExpiry = Date.now() + SESSION_TTL_MS;
    if (nextExpiry - Date.parse(row.expires_at) > 24 * 60 * 60 * 1000) {
      this.sqlite
        .prepare('UPDATE sessions SET expires_at = ? WHERE token_hash = ?')
        .run(new Date(nextExpiry).toISOString(), tokenHash);
    }
    return { id: row.id, username: row.username };
  }

  deleteSession(token: string): void {
    this.sqlite.prepare('DELETE FROM sessions WHERE token_hash = ?').run(sha256(token));
  }

  createMagicLink(userId: string): { token: string; expiresAt: string } {
    const token = randomToken(24);
    const expiresAt = new Date(Date.now() + MAGIC_LINK_TTL_MS).toISOString();
    this.sqlite
      .prepare('INSERT INTO magic_links (token_hash, user_id, expires_at, used_at) VALUES (?, ?, ?, NULL)')
      .run(sha256(token), userId, expiresAt);
    return { token, expiresAt };
  }

  consumeMagicLink(token: string): { id: string; username: string } | null {
    const tokenHash = sha256(token);
    const row = this.sqlite
      .prepare(
        `SELECT u.id, u.username, m.expires_at, m.used_at
         FROM magic_links m JOIN users u ON u.id = m.user_id
         WHERE m.token_hash = ?`,
      )
      .get(tokenHash) as
      | { id: string; username: string; expires_at: string; used_at: string | null }
      | undefined;
    if (!row || row.used_at || Date.parse(row.expires_at) <= Date.now()) return null;
    const res = this.sqlite
      .prepare('UPDATE magic_links SET used_at = ? WHERE token_hash = ? AND used_at IS NULL')
      .run(new Date().toISOString(), tokenHash);
    if (res.changes !== 1) return null;
    return { id: row.id, username: row.username };
  }

  createApiToken(userId: string, label: string): { id: string; label: string; token: string; createdAt: string } {
    const id = crypto.randomUUID();
    const token = `cs_${randomToken(24)}`;
    const cleanLabel = label.trim() || 'Chrome Extension';
    const createdAt = new Date().toISOString();
    this.sqlite
      .prepare(
        'INSERT INTO api_tokens (id, token_hash, user_id, label, created_at, revoked_at) VALUES (?, ?, ?, ?, ?, NULL)',
      )
      .run(id, sha256(token), userId, cleanLabel, createdAt);
    return { id, label: cleanLabel, token, createdAt };
  }

  validateApiToken(token: string): { id: string; username: string } | null {
    const row = this.sqlite
      .prepare(
        `SELECT u.id, u.username
         FROM api_tokens t JOIN users u ON u.id = t.user_id
         WHERE t.token_hash = ? AND t.revoked_at IS NULL`,
      )
      .get(sha256(token)) as { id: string; username: string } | undefined;
    return row ?? null;
  }

  listApiTokens(userId: string): ApiTokenInfo[] {
    const rows = this.sqlite
      .prepare(
        'SELECT id, label, created_at, revoked_at FROM api_tokens WHERE user_id = ? ORDER BY created_at DESC',
      )
      .all(userId) as Array<{ id: string; label: string; created_at: string; revoked_at: string | null }>;
    return rows.map((r) => ({
      id: r.id,
      label: r.label,
      createdAt: r.created_at,
      revokedAt: r.revoked_at,
    }));
  }

  revokeApiToken(userId: string, tokenId: string): boolean {
    const res = this.sqlite
      .prepare('UPDATE api_tokens SET revoked_at = ? WHERE id = ? AND user_id = ? AND revoked_at IS NULL')
      .run(new Date().toISOString(), tokenId, userId);
    return res.changes > 0;
  }

  getSettings(): CurbsideSettings {
    const rows = this.sqlite.prepare('SELECT key, value FROM settings').all() as Array<{
      key: string;
      value: string;
    }>;
    const map = new Map(rows.map((r) => [r.key, r.value]));
    let defaultPlatforms = DEFAULT_SETTINGS.defaultPlatforms;
    const rawPlatforms = map.get('defaultPlatforms');
    if (rawPlatforms) {
      try {
        defaultPlatforms = normalizePlatforms(JSON.parse(rawPlatforms), DEFAULT_SETTINGS.defaultPlatforms);
      } catch {
        defaultPlatforms = DEFAULT_SETTINGS.defaultPlatforms;
      }
    }
    const parsedStale = Number(map.get('staleDays'));
    return {
      pickupFooter: map.get('pickupFooter') ?? DEFAULT_SETTINGS.pickupFooter,
      crossStreets: map.get('crossStreets') ?? DEFAULT_SETTINGS.crossStreets,
      defaultPlatforms,
      staleDays: Number.isFinite(parsedStale) && parsedStale >= 1 ? Math.floor(parsedStale) : DEFAULT_SETTINGS.staleDays,
    };
  }

  updateSettings(patch: Partial<CurbsideSettings>): CurbsideSettings {
    const current = this.getSettings();
    const next: CurbsideSettings = {
      pickupFooter: typeof patch.pickupFooter === 'string' ? patch.pickupFooter.trim() : current.pickupFooter,
      crossStreets: typeof patch.crossStreets === 'string' ? patch.crossStreets.trim() : current.crossStreets,
      defaultPlatforms: patch.defaultPlatforms
        ? normalizePlatforms(patch.defaultPlatforms, current.defaultPlatforms)
        : current.defaultPlatforms,
      staleDays:
        typeof patch.staleDays === 'number' && Number.isFinite(patch.staleDays) && patch.staleDays >= 1
          ? Math.floor(patch.staleDays)
          : current.staleDays,
    };

    const upsert = this.sqlite.prepare(
      'INSERT INTO settings (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value',
    );
    upsert.run('pickupFooter', next.pickupFooter);
    upsert.run('crossStreets', next.crossStreets);
    upsert.run('defaultPlatforms', JSON.stringify(next.defaultPlatforms));
    upsert.run('staleDays', String(next.staleDays));
    return next;
  }

  private hydrateItems(itemRows: ItemRow[]): ItemRecord[] {
    if (itemRows.length === 0) return [];
    const photoRows = this.sqlite
      .prepare('SELECT id, item_id, file_name, width, height, sort_order FROM item_photos ORDER BY sort_order ASC, created_at ASC')
      .all() as unknown as PhotoRow[];
    const listingRows = this.sqlite
      .prepare('SELECT id, item_id, platform, status, external_url, listed_price_cents, posted_at, closed_at FROM platform_listings')
      .all() as unknown as ListingRow[];

    const photosByItem = new Map<string, ItemPhoto[]>();
    for (const p of photoRows) {
      const list = photosByItem.get(p.item_id) ?? [];
      list.push({
        id: p.id,
        itemId: p.item_id,
        sortOrder: p.sort_order,
        width: p.width,
        height: p.height,
        url: `/api/photos/${p.id}`,
      });
      photosByItem.set(p.item_id, list);
    }

    const listingsByItem = new Map<string, PlatformListing[]>();
    for (const l of listingRows) {
      if (!isPlatform(l.platform)) continue;
      const list = listingsByItem.get(l.item_id) ?? [];
      list.push({
        id: l.id,
        itemId: l.item_id,
        platform: l.platform,
        status: l.status as ListingStatus,
        externalUrl: l.external_url,
        listedPriceCents: l.listed_price_cents,
        postedAt: l.posted_at,
        closedAt: l.closed_at,
      });
      listingsByItem.set(l.item_id, list);
    }

    return itemRows.map((row) => {
      let targetPlatforms: Platform[] = DEFAULT_SETTINGS.defaultPlatforms;
      try {
        targetPlatforms = normalizePlatforms(
          JSON.parse(row.target_platforms_json),
          DEFAULT_SETTINGS.defaultPlatforms,
        );
      } catch {
        targetPlatforms = DEFAULT_SETTINGS.defaultPlatforms;
      }
      return {
        id: row.id,
        status: row.status as ItemStatus,
        title: row.title,
        description: row.description,
        condition: normalizeCondition(row.condition),
        category: normalizeCategory(row.category),
        priceCents: row.price_cents,
        isFree: row.is_free === 1,
        targetPlatforms,
        soldPriceCents: row.sold_price_cents,
        soldPlatform: row.sold_platform,
        createdAt: row.created_at,
        updatedAt: row.updated_at,
        listedAt: row.listed_at,
        soldAt: row.sold_at,
        photos: photosByItem.get(row.id) ?? [],
        listings: listingsByItem.get(row.id) ?? [],
      };
    });
  }

  listItems(): ItemRecord[] {
    const rows = this.sqlite
      .prepare('SELECT * FROM items ORDER BY updated_at DESC, created_at DESC')
      .all() as unknown as ItemRow[];
    return this.hydrateItems(rows);
  }

  getItem(id: string): ItemRecord | null {
    const row = this.sqlite.prepare('SELECT * FROM items WHERE id = ?').get(id) as ItemRow | undefined;
    if (!row) return null;
    return this.hydrateItems([row])[0] ?? null;
  }

  createItem(input: {
    title?: string;
    description?: string;
    condition?: ItemCondition;
    category?: ItemCategory;
    priceCents?: number;
    isFree?: boolean;
    targetPlatforms?: Platform[];
  }): ItemRecord {
    const id = crypto.randomUUID();
    const now = new Date().toISOString();
    const settings = this.getSettings();
    const isFree = Boolean(input.isFree);
    const priceCents = isFree
      ? 0
      : Math.max(0, Math.round(typeof input.priceCents === 'number' && Number.isFinite(input.priceCents) ? input.priceCents : 0));
    const targetPlatforms = normalizePlatforms(input.targetPlatforms, settings.defaultPlatforms);

    this.sqlite
      .prepare(
        `INSERT INTO items
         (id, status, title, description, condition, category, price_cents, is_free, target_platforms_json, created_at, updated_at)
         VALUES (?, 'ready', ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        id,
        (input.title ?? '').trim(),
        (input.description ?? '').trim(),
        normalizeCondition(input.condition),
        normalizeCategory(input.category),
        priceCents,
        isFree ? 1 : 0,
        JSON.stringify(targetPlatforms),
        now,
        now,
      );

    return this.getItem(id)!;
  }

  updateItem(
    id: string,
    patch: {
      title?: string;
      description?: string;
      condition?: ItemCondition;
      category?: ItemCategory;
      priceCents?: number;
      isFree?: boolean;
      targetPlatforms?: Platform[];
    },
  ): ItemRecord | null {
    const existing = this.getItem(id);
    if (!existing) return null;
    const isFree = patch.isFree !== undefined ? Boolean(patch.isFree) : existing.isFree;
    const priceCents = isFree
      ? 0
      : patch.priceCents !== undefined && Number.isFinite(patch.priceCents)
        ? Math.max(0, Math.round(patch.priceCents))
        : existing.priceCents;
    const targetPlatforms = patch.targetPlatforms
      ? normalizePlatforms(patch.targetPlatforms, existing.targetPlatforms)
      : existing.targetPlatforms;
    const now = new Date().toISOString();

    this.sqlite
      .prepare(
        `UPDATE items
         SET title = ?, description = ?, condition = ?, category = ?, price_cents = ?, is_free = ?, target_platforms_json = ?, updated_at = ?
         WHERE id = ?`,
      )
      .run(
        patch.title !== undefined ? patch.title.trim() : existing.title,
        patch.description !== undefined ? patch.description.trim() : existing.description,
        patch.condition !== undefined ? normalizeCondition(patch.condition) : existing.condition,
        patch.category !== undefined ? normalizeCategory(patch.category) : existing.category,
        priceCents,
        isFree ? 1 : 0,
        JSON.stringify(targetPlatforms),
        now,
        id,
      );

    return this.getItem(id);
  }

  deleteItem(id: string): { deleted: boolean; fileNames: string[] } {
    const photoRows = this.sqlite
      .prepare('SELECT file_name FROM item_photos WHERE item_id = ?')
      .all(id) as Array<{ file_name: string }>;
    const res = this.sqlite.prepare('DELETE FROM items WHERE id = ?').run(id);
    return {
      deleted: res.changes > 0,
      fileNames: photoRows.map((p) => p.file_name),
    };
  }

  addPhoto(itemId: string, fileName: string, width: number, height: number): ItemPhoto | null {
    const existing = this.getItem(itemId);
    if (!existing) return null;
    const id = crypto.randomUUID();
    const now = new Date().toISOString();
    const nextOrder = existing.photos.length;
    this.sqlite
      .prepare(
        'INSERT INTO item_photos (id, item_id, file_name, width, height, sort_order, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)',
      )
      .run(id, itemId, fileName, width, height, nextOrder, now);
    this.sqlite.prepare('UPDATE items SET updated_at = ? WHERE id = ?').run(now, itemId);
    return { id, itemId, sortOrder: nextOrder, width, height, url: `/api/photos/${id}` };
  }

  getPhotoRecord(photoId: string): { id: string; itemId: string; fileName: string } | null {
    const row = this.sqlite
      .prepare('SELECT id, item_id, file_name FROM item_photos WHERE id = ?')
      .get(photoId) as { id: string; item_id: string; file_name: string } | undefined;
    if (!row) return null;
    return { id: row.id, itemId: row.item_id, fileName: row.file_name };
  }

  deletePhoto(photoId: string): { deleted: boolean; fileName: string | null } {
    const row = this.getPhotoRecord(photoId);
    if (!row) return { deleted: false, fileName: null };
    this.sqlite.prepare('DELETE FROM item_photos WHERE id = ?').run(photoId);
    this.sqlite.prepare('UPDATE items SET updated_at = ? WHERE id = ?').run(new Date().toISOString(), row.itemId);
    return { deleted: true, fileName: row.fileName };
  }

  upsertPlatformListing(
    itemId: string,
    platform: Platform,
    input: { status?: ListingStatus; externalUrl?: string | null; listedPriceCents?: number | null },
  ): ItemRecord | null {
    const item = this.getItem(itemId);
    if (!item) return null;
    const now = new Date().toISOString();
    const status: ListingStatus = input.status ?? 'live';
    const existing = item.listings.find((l) => l.platform === platform);
    const postedAt = status === 'live' ? existing?.postedAt ?? now : existing?.postedAt ?? null;
    const closedAt = status === 'closed' ? now : null;
    const externalUrl = input.externalUrl !== undefined ? input.externalUrl : existing?.externalUrl ?? null;
    const listedPriceCents =
      input.listedPriceCents !== undefined
        ? input.listedPriceCents
        : existing?.listedPriceCents ?? item.priceCents;

    if (existing) {
      this.sqlite
        .prepare(
          `UPDATE platform_listings
           SET status = ?, external_url = ?, listed_price_cents = ?, posted_at = ?, closed_at = ?
           WHERE id = ?`,
        )
        .run(status, externalUrl, listedPriceCents, postedAt, closedAt, existing.id);
    } else {
      this.sqlite
        .prepare(
          `INSERT INTO platform_listings
           (id, item_id, platform, status, external_url, listed_price_cents, posted_at, closed_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
        )
        .run(crypto.randomUUID(), itemId, platform, status, externalUrl, listedPriceCents, postedAt, closedAt);
    }

    if (status === 'live' && item.status === 'ready') {
      this.sqlite
        .prepare('UPDATE items SET status = ?, listed_at = COALESCE(listed_at, ?), updated_at = ? WHERE id = ?')
        .run('active', now, now, itemId);
    } else {
      this.sqlite.prepare('UPDATE items SET updated_at = ? WHERE id = ?').run(now, itemId);
    }
    return this.getItem(itemId);
  }

  markItemSold(
    itemId: string,
    input: { soldPriceCents?: number; soldPlatform?: string | null; alreadyClosedOnSoldPlatform?: boolean },
  ): ItemRecord | null {
    const item = this.getItem(itemId);
    if (!item) return null;
    const now = new Date().toISOString();
    const soldPriceCents =
      typeof input.soldPriceCents === 'number' && Number.isFinite(input.soldPriceCents)
        ? Math.max(0, Math.round(input.soldPriceCents))
        : item.priceCents;
    const soldPlatform = input.soldPlatform ? input.soldPlatform.trim() : null;

    this.sqlite
      .prepare(
        `UPDATE items
         SET status = 'sold', sold_price_cents = ?, sold_platform = ?, sold_at = ?, updated_at = ?
         WHERE id = ?`,
      )
      .run(soldPriceCents, soldPlatform, now, now, itemId);

    for (const listing of item.listings) {
      if (listing.status !== 'live') continue;
      if (input.alreadyClosedOnSoldPlatform && soldPlatform === listing.platform) {
        this.sqlite
          .prepare('UPDATE platform_listings SET status = ?, closed_at = ? WHERE id = ?')
          .run('closed', now, listing.id);
      } else {
        this.sqlite
          .prepare('UPDATE platform_listings SET status = ? WHERE id = ?')
          .run('delist_pending', listing.id);
      }
    }

    return this.getItem(itemId);
  }

  undoItemSold(itemId: string): ItemRecord | null {
    const item = this.getItem(itemId);
    if (!item) return null;
    const now = new Date().toISOString();
    this.sqlite
      .prepare('UPDATE platform_listings SET status = ?, closed_at = NULL WHERE item_id = ? AND status = ?')
      .run('live', itemId, 'delist_pending');

    const refreshed = this.getItem(itemId)!;
    const hasLive = refreshed.listings.some((l) => l.status === 'live');
    const nextStatus: ItemStatus = hasLive ? 'active' : 'ready';
    this.sqlite
      .prepare(
        `UPDATE items
         SET status = ?, sold_price_cents = NULL, sold_platform = NULL, sold_at = NULL, updated_at = ?
         WHERE id = ?`,
      )
      .run(nextStatus, now, itemId);

    return this.getItem(itemId);
  }

  markItemDonated(itemId: string): ItemRecord | null {
    const item = this.getItem(itemId);
    if (!item) return null;
    const now = new Date().toISOString();
    this.sqlite
      .prepare(
        `UPDATE items
         SET status = 'donated', sold_price_cents = 0, sold_platform = 'donated', sold_at = ?, updated_at = ?
         WHERE id = ?`,
      )
      .run(now, now, itemId);
    this.sqlite
      .prepare('UPDATE platform_listings SET status = ? WHERE item_id = ? AND status = ?')
      .run('delist_pending', itemId, 'live');
    return this.getItem(itemId);
  }

  dropItemPrice(itemId: string, amountCents?: number): ItemRecord | null {
    const item = this.getItem(itemId);
    if (!item) return null;
    const drop =
      typeof amountCents === 'number' && Number.isFinite(amountCents) && amountCents > 0
        ? Math.round(amountCents)
        : Math.max(500, Math.round(item.priceCents * 0.2));
    const nextPrice = Math.max(0, item.priceCents - drop);
    return this.updateItem(itemId, { priceCents: nextPrice, isFree: nextPrice === 0 });
  }

  markListingClosed(itemId: string, platform: Platform): ItemRecord | null {
    const item = this.getItem(itemId);
    if (!item) return null;
    const existing = item.listings.find((l) => l.platform === platform);
    const now = new Date().toISOString();
    if (existing) {
      this.sqlite
        .prepare('UPDATE platform_listings SET status = ?, closed_at = ? WHERE id = ?')
        .run('closed', now, existing.id);
    } else {
      this.sqlite
        .prepare(
          'INSERT INTO platform_listings (id, item_id, platform, status, closed_at) VALUES (?, ?, ?, ?, ?)',
        )
        .run(crypto.randomUUID(), itemId, platform, 'closed', now);
    }
    this.sqlite.prepare('UPDATE items SET updated_at = ? WHERE id = ?').run(now, itemId);
    return this.getItem(itemId);
  }

  getScoreboard(): ScoreboardStats {
    const items = this.listItems();
    let earnedCents = 0;
    let soldCount = 0;
    let donatedCount = 0;
    let activeCount = 0;
    let readyCount = 0;
    let pendingTakedownCount = 0;

    for (const item of items) {
      if (item.status === 'sold') {
        soldCount += 1;
        earnedCents += item.soldPriceCents ?? item.priceCents;
      } else if (item.status === 'donated') {
        donatedCount += 1;
      } else if (item.status === 'active') {
        activeCount += 1;
      } else if (item.status === 'ready') {
        readyCount += 1;
      }
      for (const l of item.listings) {
        if (l.status === 'delist_pending') pendingTakedownCount += 1;
      }
    }

    return {
      earnedCents,
      clearedCount: soldCount + donatedCount,
      soldCount,
      donatedCount,
      activeCount,
      readyCount,
      pendingTakedownCount,
    };
  }
}
