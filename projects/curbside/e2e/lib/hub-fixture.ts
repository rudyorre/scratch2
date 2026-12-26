import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { serve, type ServerType } from '@hono/node-server';
import sharp from 'sharp';
import { createApp } from '../../hub/src/app.ts';
import type { CurbsideDb } from '../../hub/src/db.ts';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const DEFAULT_WEB_DIST_DIR = path.resolve(__dirname, '../../web/dist');

export const DEFAULT_EXIF_SECRET_TAG = 'CURBSIDE_EXIF_TEST_GPS_34.0522,-118.2437';

export interface StartTestHubOptions {
  /** Override built web UI directory. Defaults to `<repo>/web/dist`. */
  webDistDir?: string;
  /** Bind hostname. Defaults to `127.0.0.1` so extension host_permissions cover it. */
  host?: string;
  /** Keep the temp directory after `close()` for debugging. Defaults to `false`. */
  keepTempDir?: boolean;
}

export interface SeededCredentials {
  userId: string;
  username: string;
  password: string;
  token: string;
  tokenId: string;
}

export interface TestHubHandle {
  baseUrl: string;
  db: CurbsideDb;
  uploadsDir: string;
  tempDir: string;
  close(): Promise<void>;
  seedUserAndToken(username?: string, password?: string, tokenLabel?: string): SeededCredentials;
}

/**
 * Boots the real Curbside Hono app on an ephemeral loopback port (`0`) backed by
 * a fresh temp SQLite database, temp uploads directory, and the real built `web/dist`.
 */
export async function startTestHub(options: StartTestHubOptions = {}): Promise<TestHubHandle> {
  const host = options.host ?? '127.0.0.1';
  const webDistDir = options.webDistDir ?? DEFAULT_WEB_DIST_DIR;
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'curbside-e2e-hub-'));
  const dbPath = path.join(tempDir, 'curbside.db');
  const uploadsDir = path.join(tempDir, 'uploads');
  fs.mkdirSync(uploadsDir, { recursive: true });

  const { app, db } = createApp({
    dbPath,
    uploadsDir,
    webDistDir,
    secureCookie: false,
  });

  let server: ServerType;
  let port: number;
  try {
    const started = await new Promise<{ server: ServerType; port: number }>((resolve, reject) => {
      let srv: ServerType;
      const onError = (err: Error) => reject(err);
      srv = serve(
        {
          fetch: app.fetch,
          port: 0,
          hostname: host,
        },
        (info) => {
          srv.off('error', onError);
          resolve({ server: srv, port: info.port });
        },
      );
      srv.once('error', onError);
    });
    server = started.server;
    port = started.port;
  } catch (err) {
    db.close();
    if (!options.keepTempDir) {
      fs.rmSync(tempDir, { recursive: true, force: true });
    }
    throw err;
  }

  const baseUrl = `http://${host}:${port}`;
  let closed = false;

  const close = async (): Promise<void> => {
    if (closed) return;
    closed = true;
    await new Promise<void>((resolve) => {
      server.close(() => resolve());
      if ('closeAllConnections' in server && typeof server.closeAllConnections === 'function') {
        server.closeAllConnections();
      }
    });
    db.close();
    if (!options.keepTempDir) {
      fs.rmSync(tempDir, { recursive: true, force: true });
    }
  };

  const seedUserAndToken = (
    username = 'dad',
    password = 'garagesale2026',
    tokenLabel = 'E2E Extension',
  ): SeededCredentials => {
    const existing = db.authenticateUser(username, password);
    const user = existing ?? db.createUser(username, password);
    const createdToken = db.createApiToken(user.id, tokenLabel);
    return {
      userId: user.id,
      username: user.username,
      password,
      token: createdToken.token,
      tokenId: createdToken.id,
    };
  };

  return {
    baseUrl,
    db,
    uploadsDir,
    tempDir,
    close,
    seedUserAndToken,
  };
}

/**
 * Generates a realistic 2000x1200 JPEG buffer with embedded EXIF metadata
 * (`ImageDescription` containing a fake GPS string) so E2E tests can prove
 * Curbside strips EXIF metadata and downscales images end-to-end.
 */
export async function createExifTestJpeg(secretTag = DEFAULT_EXIF_SECRET_TAG): Promise<Buffer> {
  // Subtle deterministic 2000x1200 SVG-rendered photo so previews are visually distinct.
  const svg = Buffer.from(
    `<svg xmlns="http://www.w3.org/2000/svg" width="2000" height="1200">
      <defs>
        <linearGradient id="bg" x1="0%" y1="0%" x2="100%" y2="100%">
          <stop offset="0%" stop-color="#1f6f50"/>
          <stop offset="100%" stop-color="#2c4870"/>
        </linearGradient>
      </defs>
      <rect width="2000" height="1200" fill="url(#bg)"/>
      <circle cx="1000" cy="600" r="320" fill="#f3c64f" fill-opacity="0.9"/>
      <rect x="640" y="540" width="720" height="120" rx="20" fill="#ffffff" fill-opacity="0.92"/>
    </svg>`,
  );

  return sharp(svg)
    .resize(2000, 1200)
    .withExif({
      IFD0: {
        ImageDescription: secretTag,
        Make: 'CurbsideTestCamera',
        Model: 'E2E-Fixture',
      },
    })
    .jpeg({ quality: 88 })
    .toBuffer();
}
