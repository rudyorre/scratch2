import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { serve } from '@hono/node-server';
import { createApp } from './app.ts';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const projectRoot = path.resolve(__dirname, '../..');

const port = Number(process.env.PORT ?? 8787);
const host = process.env.HOST ?? '127.0.0.1';
const dataDir = path.resolve(process.env.CURBSIDE_DATA_DIR ?? path.join(projectRoot, 'data'));
const webDistDir = path.resolve(process.env.CURBSIDE_WEB_DIST ?? path.join(projectRoot, 'web', 'dist'));

const secureCookieEnv = process.env.CURBSIDE_SECURE_COOKIE;
const secureCookie =
  secureCookieEnv === '1' || secureCookieEnv === 'true'
    ? true
    : secureCookieEnv === '0' || secureCookieEnv === 'false'
      ? false
      : undefined;

const cfTeamDomain = process.env.CURBSIDE_CF_TEAM_DOMAIN?.trim();
const cfAud = process.env.CURBSIDE_CF_AUD?.trim();
if (Boolean(cfTeamDomain) !== Boolean(cfAud)) {
  throw new Error('Set both CURBSIDE_CF_TEAM_DOMAIN and CURBSIDE_CF_AUD together.');
}

const { app, db } = createApp({
  dbPath: path.join(dataDir, 'curbside.db'),
  uploadsDir: path.join(dataDir, 'uploads'),
  webDistDir,
  secureCookie,
  adminUser: process.env.CURBSIDE_ADMIN_USER,
  adminPass: process.env.CURBSIDE_ADMIN_PASS,
  cloudflareAccess: cfTeamDomain && cfAud ? { teamDomain: cfTeamDomain, aud: cfAud } : undefined,
});

const server = serve({ fetch: app.fetch, port, hostname: host }, (info) => {
  console.log(`Curbside Hub listening on http://${info.address}:${info.port}`);
});

const shutdown = () => {
  server.close();
  db.close();
  process.exit(0);
};
process.on('SIGINT', shutdown);
process.on('SIGTERM', shutdown);
