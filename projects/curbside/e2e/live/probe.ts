import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import readline from 'node:readline';
import { fileURLToPath } from 'node:url';
import type { AddressInfo } from 'node:net';
import { serve } from '@hono/node-server';
import { chromium, type BrowserContext, type Locator, type Page } from 'playwright';
import sharp from 'sharp';
import {
  PLATFORMS,
  PLATFORM_CREATE_URLS,
  PLATFORM_LABELS,
  type ItemRecord,
  type Platform,
} from '../../shared/types.ts';
import { createApp } from '../../hub/src/app.ts';
import { processAndSavePhoto } from '../../hub/src/images.ts';
import type { ActiveSession, DelistReport, ExtensionConfig, FillReport } from '../../extension/lib/types.ts';
import {
  parseRedactList,
  sanitizeDiagnosticJson,
  sanitizeHtmlSnapshotWithReport,
  sanitizeText,
  type SanitizeReport,
} from './sanitize-snapshot.ts';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, '../..');
const E2E_DIR = path.resolve(__dirname, '..');
const ARTIFACTS_DIR = path.resolve(E2E_DIR, 'artifacts');
const EXTENSION_DIR = path.resolve(REPO_ROOT, 'extension', '.output', 'chrome-mv3');
const DEFAULT_PROFILE_DIR = path.join(os.homedir(), '.local', 'share', 'curbside-e2e-profile');
const LOCKFILE_NAME = '.last-live-run.json';

// On Linux hosts without root `playwright install-deps`, pick up user-space libs if present.
if (process.platform === 'linux') {
  const localChromiumDeps = path.join(os.homedir(), '.local/opt/chromium-deps/usr/lib/x86_64-linux-gnu');
  if (fs.existsSync(localChromiumDeps)) {
    const current = process.env.LD_LIBRARY_PATH ?? '';
    if (!current.split(':').includes(localChromiumDeps)) {
      process.env.LD_LIBRARY_PATH = current ? `${localChromiumDeps}:${current}` : localChromiumDeps;
    }
  }
}

export type ProbeMode = 'fill-only' | 'draft-and-delete';

export const SYNTHETIC_TEST_MARKER = '[TEST DO NOT BUY]';
export const SYNTHETIC_TEST_TITLE = '[TEST DO NOT BUY] Vintage Red Lamp Test';
export const SYNTHETIC_TEST_PRICE_CENTS = 9900;
export const SYNTHETIC_TEST_PRICE_DOLLARS = '99';
export const SYNTHETIC_TEST_DESCRIPTION =
  'Automated Curbside draft test listing — DO NOT BUY. This test draft will be discarded or deleted immediately.';
export const FACEBOOK_COOLDOWN_MS = 15 * 60 * 1000;

/**
 * HARD SAFETY INVARIANT: Never click any button matching Publish / Post / List it / Submit / bulk-delete.
 */
export const FORBIDDEN_PUBLISH_BUTTON_RE =
  /\b(publish|repost|post(\s+(item|now|listing|ad|for\s+sale|to\s+more\s+places))?|list\s+(it|item|now|for\s+free|your\s+item|with\b)|submit(\s+(listing|ad|now|post))?|confirm\s+publish|place\s+ad|go\s+live|complete\s+listing|create\s+listing|activate\s+listing|share\s+now)\b/i;

export const FORBIDDEN_BULK_DELETE_RE = /\bdelete\s+(all|selected|multiple|\d+)\b/i;

export class SafetyViolationError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'SafetyViolationError';
  }
}

export function assertSafeButtonLabel(label: string, context = 'click'): void {
  const normalized = label.replace(/\s+/g, ' ').trim();
  if (
    FORBIDDEN_PUBLISH_BUTTON_RE.test(normalized) ||
    FORBIDDEN_BULK_DELETE_RE.test(normalized) ||
    /^(next|continue|list)$/i.test(normalized)
  ) {
    throw new SafetyViolationError(
      `SAFETY BLOCK (${context}): Refusing to click forbidden button "${normalized}". ` +
        `Live probes NEVER publish, post, list, submit, or bulk-delete listings.`,
    );
  }
}

interface LockfileState {
  runs: Partial<Record<Platform, { lastRunAt: string; mode: ProbeMode }>>;
}

function readLockfile(lockfilePath: string): LockfileState {
  try {
    const raw = fs.readFileSync(lockfilePath, 'utf8');
    const parsed = JSON.parse(raw) as Partial<LockfileState>;
    return { runs: parsed.runs ?? {} };
  } catch {
    return { runs: {} };
  }
}

export function checkPlatformCooldown(
  lockfilePath: string,
  platform: Platform,
  nowMs = Date.now(),
): { blocked: boolean; remainingMs: number; lastRunAt: string | null } {
  const state = readLockfile(lockfilePath);
  const entry = state.runs[platform];
  if (!entry?.lastRunAt) return { blocked: false, remainingMs: 0, lastRunAt: null };
  const lastMs = Date.parse(entry.lastRunAt);
  if (Number.isNaN(lastMs)) return { blocked: false, remainingMs: 0, lastRunAt: null };
  const cooldownMs = platform === 'facebook' ? FACEBOOK_COOLDOWN_MS : 0;
  const elapsed = nowMs - lastMs;
  if (cooldownMs > 0 && elapsed < cooldownMs) {
    return {
      blocked: true,
      remainingMs: cooldownMs - elapsed,
      lastRunAt: entry.lastRunAt,
    };
  }
  return { blocked: false, remainingMs: 0, lastRunAt: entry.lastRunAt };
}

export function recordPlatformRun(
  lockfilePath: string,
  platform: Platform,
  mode: ProbeMode,
  nowMs = Date.now(),
): void {
  const state = readLockfile(lockfilePath);
  state.runs[platform] = {
    lastRunAt: new Date(nowMs).toISOString(),
    mode,
  };
  fs.mkdirSync(path.dirname(lockfilePath), { recursive: true });
  fs.writeFileSync(lockfilePath, JSON.stringify(state, null, 2) + '\n', 'utf8');
}

interface FieldReadback {
  ok: boolean;
  detail: string;
  observed?: string;
}

interface DomVerification {
  photos: FieldReadback;
  title: FieldReadback;
  price: FieldReadback;
  description: FieldReadback;
}

export interface PlatformProbeResult {
  platform: Platform;
  mode: ProbeMode;
  status: 'passed' | 'partial' | 'not_logged_in' | 'security_challenge' | 'cooldown_blocked' | 'skipped' | 'error';
  message: string;
  fillReport: FillReport | null;
  verification: DomVerification | null;
  draftCleanup: string;
  screenshotPath: string | null;
  snapshotPath: string | null;
  extraArtifacts?: string[];
  sanitizeReport: SanitizeReport | null;
  diagnostic: string | null;
  startedAt: string;
  finishedAt: string;
}

interface LiveProbeReport {
  runId: string;
  mode: ProbeMode;
  profileDir: string;
  testItemTitle: string;
  testPriceDollars: string;
  safetyInvariants: {
    headedOnly: true;
    publishButtonsBlocked: true;
    syntheticPhotoUsed: true;
  };
  results: PlatformProbeResult[];
}

interface CliArgs {
  platforms: Platform[];
  mode: ProbeMode;
  redactNames: string[];
  saveSnapshot: boolean;
  force: boolean;
  noPause: boolean;
  profileDir: string;
  help: boolean;
}

function printUsage(): void {
  console.log(`Curbside Safe Live Probe (headed real-account draft verification — NEVER publishes)

Usage:
  node e2e/live/probe.ts --platform facebook|nextdoor|craigslist|ebay|all [options]

Options:
  --platform, -p   Platform(s) to probe: facebook, nextdoor, craigslist, ebay, or all
                   (comma-separated values allowed, e.g. --platform facebook,ebay)
  --mode, -m       fill-only (default) | draft-and-delete
  --redact         Comma-separated personal names/handles to redact in snapshots & reports
                   (merges with CURBSIDE_REDACT env var, e.g. --redact "Rudy,Orre")
  --save-snapshot  Highlight saved sanitized snapshot paths & Layer 3 promotion command
  --force          Override the 15-minute Facebook pacing cooldown lockfile (use sparingly)
  --no-pause       Close browser immediately in fill-only mode without waiting for Enter
  --profile        Override persistent Chromium profile dir
                   (default: $CURBSIDE_E2E_PROFILE or ~/.local/share/curbside-e2e-profile)
  --help, -h       Show this help`);
}

function parsePlatforms(raw: string): Platform[] {
  const normalized = raw.trim().toLowerCase();
  if (!normalized) {
    throw new Error('Missing required --platform flag. Use facebook, nextdoor, craigslist, ebay, or all.');
  }
  if (normalized === 'all') return [...PLATFORMS];
  const parts = normalized
    .split(',')
    .map((p) => p.trim())
    .filter(Boolean);
  const selected: Platform[] = [];
  for (const part of parts) {
    if ((PLATFORMS as readonly string[]).includes(part)) {
      const p = part as Platform;
      if (!selected.includes(p)) selected.push(p);
    } else {
      throw new Error(`Unknown platform "${part}". Choose from: ${PLATFORMS.join(', ')}, all`);
    }
  }
  if (selected.length === 0) {
    throw new Error('No valid platforms specified.');
  }
  return selected;
}

function parseArgs(argv: string[]): CliArgs {
  let platformRaw = '';
  let mode: ProbeMode = 'fill-only';
  let redactRaw = '';
  let saveSnapshot = false;
  let force = false;
  let noPause = false;
  let profileDir = process.env.CURBSIDE_E2E_PROFILE || DEFAULT_PROFILE_DIR;
  let help = false;

  const normalized: string[] = [];
  for (const raw of argv) {
    if (raw.startsWith('--') && raw.includes('=')) {
      const eq = raw.indexOf('=');
      normalized.push(raw.slice(0, eq), raw.slice(eq + 1));
    } else {
      normalized.push(raw);
    }
  }

  for (let i = 0; i < normalized.length; i += 1) {
    const arg = normalized[i];
    if (arg === '--help' || arg === '-h') {
      help = true;
    } else if (arg === '--platform' || arg === '-p') {
      platformRaw = normalized[++i] ?? '';
    } else if (arg === '--mode' || arg === '-m') {
      const val = normalized[++i] ?? '';
      if (val !== 'fill-only' && val !== 'draft-and-delete') {
        throw new Error(`Invalid --mode "${val}". Expected "fill-only" or "draft-and-delete".`);
      }
      mode = val;
    } else if (arg === '--redact') {
      redactRaw = normalized[++i] ?? '';
    } else if (arg === '--save-snapshot') {
      saveSnapshot = true;
    } else if (arg === '--force') {
      force = true;
    } else if (arg === '--no-pause') {
      noPause = true;
    } else if (arg === '--profile') {
      const next = normalized[++i];
      if (!next) throw new Error('Missing value for --profile.');
      profileDir = next;
    } else {
      throw new Error(`Unknown argument: ${arg}`);
    }
  }

  if (help) {
    return {
      platforms: [],
      mode,
      redactNames: [],
      saveSnapshot,
      force,
      noPause,
      profileDir: path.resolve(profileDir),
      help: true,
    };
  }

  const redactNames = Array.from(
    new Set([
      ...parseRedactList(process.env.CURBSIDE_REDACT),
      ...parseRedactList(redactRaw),
    ]),
  );

  return {
    platforms: parsePlatforms(platformRaw),
    mode,
    redactNames,
    saveSnapshot,
    force,
    noPause,
    profileDir: path.resolve(profileDir),
    help: false,
  };
}

let activePromptAbort: (() => void) | null = null;

class ProbeInterruptedError extends Error {
  constructor() {
    super('Interrupted by signal — cleaning up extension config and temporary Hub.');
    this.name = 'ProbeInterruptedError';
  }
}

async function promptTerminal(question: string): Promise<string> {
  if (!process.stdin.isTTY) {
    throw new Error(
      `Interactive terminal required for prompt: "${question}". Re-run in an interactive TTY.`,
    );
  }
  const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
  return new Promise((resolve, reject) => {
    let settled = false;
    activePromptAbort = () => {
      if (settled) return;
      settled = true;
      rl.close();
      reject(new ProbeInterruptedError());
    };
    rl.question(question, (answer) => {
      if (settled) return;
      settled = true;
      activePromptAbort = null;
      rl.close();
      resolve(answer.trim());
    });
  });
}

function formatDuration(ms: number): string {
  const totalSec = Math.max(0, Math.ceil(ms / 1000));
  const mins = Math.floor(totalSec / 60);
  const secs = totalSec % 60;
  return mins > 0 ? `${mins}m ${secs}s` : `${secs}s`;
}

async function createSyntheticLampJpeg(): Promise<Buffer> {
  // Completely synthetic vector image — zero personal photos, zero EXIF/GPS metadata.
  const svg = Buffer.from(
    `<svg xmlns="http://www.w3.org/2000/svg" width="1200" height="900" viewBox="0 0 1200 900">
      <rect width="1200" height="900" fill="#f5efe6"/>
      <rect x="0" y="700" width="1200" height="200" fill="#d9cbb8"/>
      <polygon points="440,220 760,220 840,460 360,460" fill="#c62828"/>
      <rect x="575" y="460" width="50" height="220" fill="#4e342e"/>
      <ellipse cx="600" cy="690" rx="140" ry="30" fill="#3e2723"/>
      <rect x="180" y="48" width="840" height="84" rx="16" fill="#1b1b1b" opacity="0.88"/>
      <text x="600" y="102" text-anchor="middle" font-family="sans-serif" font-size="38" font-weight="bold" fill="#ffffff">
        TEST DO NOT BUY — SYNTHETIC PROBE IMAGE
      </text>
    </svg>`,
  );
  return sharp(svg).jpeg({ quality: 86 }).toBuffer();
}

interface ProbeHubHandle {
  baseUrl: string;
  token: string;
  item: ItemRecord;
  close: () => Promise<void>;
}

async function startIsolatedProbeHub(targetPlatforms: Platform[]): Promise<ProbeHubHandle> {
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'curbside-live-probe-'));
  const dbPath = path.join(tempDir, 'probe.db');
  const uploadsDir = path.join(tempDir, 'uploads');

  const { app, db } = createApp({ dbPath, uploadsDir });
  try {
    const user = db.createUser('probe', 'probe-temp-pass-1234');
    const { token } = db.createApiToken(user.id, 'Curbside Live Probe');

    const rawJpeg = await createSyntheticLampJpeg();
    const savedPhoto = await processAndSavePhoto(rawJpeg, uploadsDir);

    const created = db.createItem({
      title: SYNTHETIC_TEST_TITLE,
      description: SYNTHETIC_TEST_DESCRIPTION,
      condition: 'good',
      category: 'home',
      priceCents: SYNTHETIC_TEST_PRICE_CENTS,
      isFree: false,
      targetPlatforms,
    });
    db.addPhoto(created.id, savedPhoto.fileName, savedPhoto.width, savedPhoto.height);
    const item = db.getItem(created.id)!;

    let boundPort = 0;
    const server = await new Promise<ReturnType<typeof serve>>((resolve, reject) => {
      const srv = serve({ fetch: app.fetch, port: 0, hostname: '127.0.0.1' }, (info: AddressInfo) => {
        boundPort = info.port;
        resolve(srv);
      });
      srv.once('error', reject);
    });

    return {
      baseUrl: `http://127.0.0.1:${boundPort}`,
      token,
      item,
      close: async () => {
        await new Promise<void>((resolve) => {
          server.close(() => resolve());
          if ('closeAllConnections' in server && typeof server.closeAllConnections === 'function') {
            server.closeAllConnections();
          }
        });
        db.close();
        fs.rmSync(tempDir, { recursive: true, force: true });
      },
    };
  } catch (err) {
    db.close();
    fs.rmSync(tempDir, { recursive: true, force: true });
    throw err;
  }
}

interface ExtensionBridge {
  extensionId: string;
  saveOriginalAndSetConfig: (cfg: ExtensionConfig) => Promise<void>;
  restoreOriginalConfig: () => Promise<void>;
  findTabIdForPage: (page: Page, platform: Platform) => Promise<number>;
  runRealExtensionFill: (tabId: number, itemId: string, platform: Platform) => Promise<FillReport>;
  runRealHighlightDelist: (
    tabId: number,
    item: ItemRecord,
    platform: Platform,
    externalUrl: string | null,
  ) => Promise<DelistReport>;
  collectExtensionDiagnostic: (tabId: number) => Promise<string | null>;
}

async function createExtensionBridge(context: BrowserContext): Promise<ExtensionBridge> {
  let [sw] = context.serviceWorkers();
  if (!sw) {
    sw = await context.waitForEvent('serviceworker', { timeout: 15_000 });
  }
  const extensionId = new URL(sw.url()).host;

  // Keep one internal extension page open to send real chrome.runtime messages to background.ts.
  const extPage = await context.newPage();
  await extPage.goto(`chrome-extension://${extensionId}/sidepanel.html`, {
    waitUntil: 'domcontentloaded',
    timeout: 15_000,
  });

  let savedOriginalConfig: ExtensionConfig | null = null;

  return {
    extensionId,

    async saveOriginalAndSetConfig(cfg: ExtensionConfig): Promise<void> {
      savedOriginalConfig = await extPage.evaluate(async () => {
        const res = await chrome.storage.local.get('curbside_config');
        return (res.curbside_config as ExtensionConfig | undefined) ?? null;
      });
      const response = (await extPage.evaluate(async (nextCfg) => {
        return chrome.runtime.sendMessage({ type: 'SAVE_CONFIG', config: nextCfg });
      }, cfg)) as { ok?: boolean; error?: string };
      if (!response?.ok) {
        throw new Error(`Extension SAVE_CONFIG failed: ${response?.error ?? 'unknown error'}`);
      }
    },

    async restoreOriginalConfig(): Promise<void> {
      try {
        await extPage.evaluate(async (orig) => {
          await chrome.storage.session.remove('curbside_active_session');
          if (orig) {
            await chrome.storage.local.set({ curbside_config: orig });
          } else {
            await chrome.storage.local.remove('curbside_config');
          }
        }, savedOriginalConfig);
      } catch {
        // Context may already be closing.
      }
    },

    async findTabIdForPage(page: Page, platform: Platform): Promise<number> {
      await page.bringToFront();
      const targetUrl = page.url();
      const hostHint: Record<Platform, string> = {
        facebook: 'facebook.com',
        nextdoor: 'nextdoor.com',
        craigslist: 'craigslist.org',
        ebay: 'ebay.com',
      };
      const tabId = await extPage.evaluate(
        async ({ url, hint }) => {
          const matchesHost = (tabUrl?: string): boolean => {
            if (!tabUrl) return false;
            try {
              const host = new URL(tabUrl).hostname.toLowerCase();
              return host === hint || host.endsWith(`.${hint}`);
            } catch {
              return false;
            }
          };
          const allTabs = await chrome.tabs.query({});
          const nonExt = allTabs.filter(
            (t) => typeof t.id === 'number' && t.url && !t.url.startsWith('chrome-extension://'),
          );
          const activeExact = nonExt.find((t) => t.active && t.url === url);
          if (activeExact?.id) return activeExact.id;
          const exact = nonExt.find((t) => t.url === url);
          if (exact?.id) return exact.id;
          const activeMatch = nonExt.find((t) => t.active && matchesHost(t.url));
          if (activeMatch?.id) return activeMatch.id;
          const hostMatch = [...nonExt].reverse().find((t) => matchesHost(t.url));
          return hostMatch?.id ?? null;
        },
        { url: targetUrl, hint: hostHint[platform] },
      );
      if (tabId === null) {
        throw new Error(`Could not locate Chrome tab ID for ${platform} (${targetUrl}).`);
      }
      return tabId;
    },

    async runRealExtensionFill(tabId: number, itemId: string, platform: Platform): Promise<FillReport> {
      const session: ActiveSession = {
        mode: 'post',
        itemId,
        platforms: [platform],
        index: 0,
        tabId,
        autoCapturedUrl: null,
        lastFill: null,
      };

      // Retry up to 4 times while slow live SPAs finish document_idle content script injection.
      let lastError = 'Unknown fill failure';
      for (let attempt = 1; attempt <= 4; attempt += 1) {
        const res = (await extPage.evaluate(
          async ({ sess }) => {
            await chrome.storage.session.set({ curbside_active_session: sess });
            return chrome.runtime.sendMessage({ type: 'FILL_CURRENT_TAB' });
          },
          { sess: session },
        )) as { ok?: boolean; report?: FillReport; error?: string };

        if (res?.ok && res.report) {
          return res.report;
        }
        lastError = res?.error ?? lastError;
        const retryable = /receiving end does not exist|message port closed|could not establish connection/i.test(
          lastError,
        );
        if (attempt < 4 && (retryable || attempt === 1)) {
          await new Promise((r) => setTimeout(r, 1500));
        } else {
          break;
        }
      }
      throw new Error(`Extension FILL_CURRENT_TAB failed: ${lastError}`);
    },

    async runRealHighlightDelist(
      tabId: number,
      item: ItemRecord,
      platform: Platform,
      externalUrl: string | null,
    ): Promise<DelistReport> {
      const session: ActiveSession = {
        mode: 'delist',
        tasks: [{ itemId: item.id, itemTitle: item.title, platform, externalUrl }],
        index: 0,
        tabId,
        lastHint: null,
      };
      const res = (await extPage.evaluate(
        async ({ sess }) => {
          await chrome.storage.session.set({ curbside_active_session: sess });
          return chrome.runtime.sendMessage({ type: 'HIGHLIGHT_DELIST_TAB' });
        },
        { sess: session },
      )) as { ok?: boolean; report?: DelistReport; error?: string };
      if (!res?.ok || !res.report) {
        return {
          found: false,
          label: null,
          hint: res?.error ?? 'Could not run HIGHLIGHT_DELIST_TAB.',
        };
      }
      return res.report;
    },

    async collectExtensionDiagnostic(tabId: number): Promise<string | null> {
      try {
        const raw = (await extPage.evaluate(async (id) => {
          return chrome.tabs.sendMessage(id, { type: 'CURBSIDE_DIAGNOSTIC' });
        }, tabId)) as string | undefined;
        return typeof raw === 'string' ? raw : null;
      } catch {
        return null;
      }
    },
  };
}

async function detectLoginOrChallengeWall(
  page: Page,
  platform: Platform,
): Promise<{ blocked: boolean; reason: 'not_logged_in' | 'security_challenge' | null; detail: string }> {
  const url = page.url();
  const urlLower = url.toLowerCase();

  // Security challenges / CAPTCHAs — ALWAYS stop immediately, never bypass.
  if (
    urlLower.includes('/checkpoint') ||
    urlLower.includes('two_step_verification') ||
    urlLower.includes('splashui/challenge') ||
    urlLower.includes('captcha') ||
    urlLower.includes('/verify')
  ) {
    return {
      blocked: true,
      reason: 'security_challenge',
      detail: `Security/CAPTCHA check detected at ${new URL(url).origin}${new URL(url).pathname}. Handle manually via login.ts.`,
    };
  }

  const domProbe = await page.evaluate(() => {
    const isVis = (el: Element | null): boolean => {
      if (!(el instanceof HTMLElement)) return false;
      const st = window.getComputedStyle(el);
      if (st.display === 'none' || st.visibility === 'hidden' || st.opacity === '0') return false;
      const r = el.getBoundingClientRect();
      return r.width > 0 && r.height > 0;
    };
    const hasCaptchaFrame = Boolean(
      document.querySelector(
        'iframe[src*="recaptcha"], iframe[src*="hcaptcha"], iframe[src*="arkoselabs"], iframe[src*="turnstile"], iframe[title*="captcha" i]',
      ),
    );
    const bodyText = (document.body?.innerText ?? '').slice(0, 4000);
    const hasPasswordInput = Array.from(document.querySelectorAll('input[type="password"]')).some(isVis);
    const hasFbEmailPass =
      Boolean(document.querySelector('input[name="email"]')) &&
      Boolean(document.querySelector('input[name="pass"]'));
    const hasEbayLogin =
      Boolean(document.querySelector('#userid')) || Boolean(document.querySelector('#pass'));
    const hasListingTitleInput = Array.from(
      document.querySelectorAll('input:not([type="hidden"]), textarea'),
    )
      .filter(isVis)
      .some((el) => {
        const label = [
          el.getAttribute('aria-label') ?? '',
          el.getAttribute('placeholder') ?? '',
          el.getAttribute('name') ?? '',
        ].join(' ');
        return /\b(title|price|postingtitle|description)\b/i.test(label);
      });
    return {
      hasCaptchaFrame,
      bodyText,
      hasPasswordInput,
      hasFbEmailPass,
      hasEbayLogin,
      hasListingTitleInput,
    };
  });

  if (
    domProbe.hasCaptchaFrame ||
    /\b(verify you are human|confirm your identity|security check|please verify yourself)\b/i.test(
      domProbe.bodyText,
    )
  ) {
    return {
      blocked: true,
      reason: 'security_challenge',
      detail: 'Anti-bot/CAPTCHA or security verification challenge detected. Complete it manually in login.ts.',
    };
  }

  if (platform === 'facebook') {
    if (
      urlLower.includes('/login') ||
      urlLower.includes('/r.php') ||
      (domProbe.hasFbEmailPass && !domProbe.hasListingTitleInput) ||
      (!domProbe.hasListingTitleInput && /\blog in(to)? facebook\b/i.test(domProbe.bodyText))
    ) {
      return {
        blocked: true,
        reason: 'not_logged_in',
        detail: 'Facebook session is not logged in. Run: node e2e/live/login.ts --platform facebook',
      };
    }
  }

  if (platform === 'nextdoor') {
    if (
      urlLower.includes('/login') ||
      urlLower.includes('/sign_in') ||
      urlLower.includes('/choose_address') ||
      (domProbe.hasPasswordInput && !domProbe.hasListingTitleInput)
    ) {
      return {
        blocked: true,
        reason: 'not_logged_in',
        detail: 'Nextdoor session is not logged in. Run: node e2e/live/login.ts --platform nextdoor',
      };
    }
  }

  if (platform === 'craigslist') {
    if (
      urlLower.includes('accounts.craigslist.org/login') &&
      domProbe.hasPasswordInput &&
      !domProbe.hasListingTitleInput
    ) {
      return {
        blocked: true,
        reason: 'not_logged_in',
        detail: 'Craigslist login prompt detected. Run: node e2e/live/login.ts --platform craigslist',
      };
    }
  }

  if (platform === 'ebay') {
    if (
      urlLower.includes('signin.ebay.com') ||
      urlLower.includes('/signin') ||
      (domProbe.hasEbayLogin && !domProbe.hasListingTitleInput)
    ) {
      return {
        blocked: true,
        reason: 'not_logged_in',
        detail: 'eBay session is not logged in. Run: node e2e/live/login.ts --platform ebay',
      };
    }
  }

  return { blocked: false, reason: null, detail: 'authenticated' };
}

async function readBackFilledFields(
  page: Page,
  platform: Platform,
  redactNames: string[],
): Promise<DomVerification> {
  const raw = await page.evaluate(
    ({ plat, expectedMarker, expectedPrice }) => {
      const isVis = (el: Element | null): el is HTMLElement => {
        if (!(el instanceof HTMLElement)) return false;
        const st = window.getComputedStyle(el);
        if (st.display === 'none' || st.visibility === 'hidden' || st.opacity === '0') return false;
        const r = el.getBoundingClientRect();
        return r.width > 0 && r.height > 0;
      };

      const labelOf = (el: HTMLElement): string => {
        const parts: string[] = [];
        for (const attr of ['aria-label', 'placeholder', 'name', 'data-testid']) {
          const v = el.getAttribute(attr);
          if (v) parts.push(v);
        }
        const labelledBy = el.getAttribute('aria-labelledby');
        if (labelledBy) {
          for (const id of labelledBy.split(/\s+/)) {
            const ref = document.getElementById(id);
            if (ref?.textContent) parts.push(ref.textContent);
          }
        }
        if (el.id) {
          const lbl = document.querySelector(`label[for="${CSS.escape(el.id)}"]`);
          if (lbl?.textContent) parts.push(lbl.textContent);
        }
        const wrap = el.closest('label');
        if (wrap?.textContent) parts.push(wrap.textContent);
        return parts.join(' ').replace(/\s+/g, ' ').trim();
      };

      const visibleInputs = Array.from(
        document.querySelectorAll<HTMLInputElement | HTMLTextAreaElement>(
          'input:not([type="hidden"]):not([type="file"]):not([type="checkbox"]):not([type="radio"]):not([type="submit"]), textarea',
        ),
      ).filter(isVis);

      const findByPatterns = (
        patterns: RegExp[],
        list: Array<HTMLInputElement | HTMLTextAreaElement> = visibleInputs,
      ): HTMLInputElement | HTMLTextAreaElement | null => {
        for (const pat of patterns) {
          for (const el of list) {
            if (pat.test(labelOf(el))) return el;
          }
        }
        return null;
      };

      // Photos
      const fileInputs = Array.from(document.querySelectorAll<HTMLInputElement>('input[type="file"]'));
      const fileInputCount = fileInputs.reduce((max, i) => Math.max(max, i.files?.length ?? 0), 0);
      const previewImgs = Array.from(document.querySelectorAll<HTMLImageElement>('img')).filter((img) => {
        if (!isVis(img)) return false;
        const src = img.getAttribute('src') ?? '';
        return src.startsWith('blob:') || src.startsWith('data:image/');
      });

      // Title
      const titleEl =
        (plat === 'craigslist'
          ? document.querySelector<HTMLInputElement>('input[name="PostingTitle"]')
          : null) ??
        findByPatterns([/\btitle\b/i, /posting title/i, /what are you selling/i, /item name/i, /tell us what you.?re selling/i]);
      const titleVal = titleEl?.value ?? '';

      // Price
      const priceEl =
        (plat === 'craigslist'
          ? document.querySelector<HTMLInputElement>('input[name="price"]')
          : null) ??
        findByPatterns([/\bprice\b/i, /\$/, /buy it now/i]);
      const priceVal = priceEl?.value ?? '';
      const numericPrice = priceVal.replace(/[^0-9.]/g, '');

      // Description (textarea or contenteditable/Lexical)
      const textareas = visibleInputs.filter((el) => el.tagName === 'TEXTAREA');
      const descTextarea =
        (plat === 'craigslist'
          ? document.querySelector<HTMLTextAreaElement>('textarea[name="PostingBody"]')
          : null) ??
        findByPatterns([/\bdescription\b/i, /details/i, /describe/i, /posting body/i], textareas);

      let descKind = 'none';
      let descVal = '';
      if (descTextarea) {
        descKind = 'textarea';
        descVal = descTextarea.value;
      } else {
        const editables = Array.from(
          document.querySelectorAll<HTMLElement>('[contenteditable="true"], [role="textbox"]'),
        ).filter(isVis);
        const descEditable =
          editables.find((el) => /\bdescription\b|describe/i.test(labelOf(el))) ?? editables[0] ?? null;
        if (descEditable) {
          descKind = descEditable.hasAttribute('data-lexical-editor') ? 'lexical' : 'contenteditable';
          descVal = (descEditable.textContent ?? '').trim();
        }
      }

      return {
        fileInputCount,
        previewCount: previewImgs.length,
        hasTitleEl: Boolean(titleEl),
        titleVal,
        titleOk: titleVal.toLowerCase().includes(expectedMarker.toLowerCase()),
        hasPriceEl: Boolean(priceEl),
        priceVal,
        priceOk: numericPrice !== '' && Number(numericPrice) === Number(expectedPrice),
        descKind,
        descVal,
        descOk: descVal.toLowerCase().includes('automated curbside draft test listing'),
      };
    },
    {
      plat: platform,
      expectedMarker: SYNTHETIC_TEST_MARKER,
      expectedPrice: SYNTHETIC_TEST_PRICE_DOLLARS,
    },
  );

  const safeSnippet = (s: string): string =>
    sanitizeText(s, { redactNames }).replace(/\s+/g, ' ').trim().slice(0, 90);

  return {
    photos: {
      ok: raw.fileInputCount > 0 || raw.previewCount > 0,
      detail:
        raw.fileInputCount > 0 || raw.previewCount > 0
          ? `files=${raw.fileInputCount}, previews=${raw.previewCount}`
          : 'no file input count or blob preview detected',
    },
    title: {
      ok: raw.titleOk,
      detail: raw.hasTitleEl
        ? raw.titleOk
          ? 'matched synthetic title'
          : `mismatch (observed "${safeSnippet(raw.titleVal)}")`
        : 'title input not found',
      observed: raw.hasTitleEl ? safeSnippet(raw.titleVal) : undefined,
    },
    price: {
      ok: raw.priceOk,
      detail: raw.hasPriceEl
        ? raw.priceOk
          ? `matched ($${SYNTHETIC_TEST_PRICE_DOLLARS})`
          : `mismatch (observed "${safeSnippet(raw.priceVal)}")`
        : 'price input not found',
      observed: raw.hasPriceEl ? safeSnippet(raw.priceVal) : undefined,
    },
    description: {
      ok: raw.descOk,
      detail:
        raw.descKind !== 'none'
          ? raw.descOk
            ? `matched via ${raw.descKind}`
            : `mismatch in ${raw.descKind} (len=${raw.descVal.length})`
          : 'description field not found',
      observed: raw.descKind !== 'none' ? safeSnippet(raw.descVal) : undefined,
    },
  };
}

/**
 * Finds and safely clicks a button matching an explicit allowlist, while enforcing
 * the non-negotiable FORBIDDEN_PUBLISH_BUTTON_RE & FORBIDDEN_BULK_DELETE_RE guards
 * directly on the resolved ElementHandle so live DOM shifts can never click a sibling button.
 */
async function findAndSafeClick(
  scope: Page | Locator,
  allowPatterns: RegExp[],
  actionName: string,
): Promise<{ clicked: boolean; label: string | null }> {
  const candidates = scope.locator(
    'button, [role="button"], [role="menuitem"], a, input[type="submit"], input[type="button"]',
  );
  const count = await candidates.count();

  for (const pattern of allowPatterns) {
    for (let i = 0; i < count; i += 1) {
      const handle = await candidates.nth(i).elementHandle().catch(() => null);
      if (!handle) continue;

      try {
        const visible = await handle.isVisible().catch(() => false);
        if (!visible) continue;

        const meta = await handle
          .evaluate((node) => {
            if (!(node instanceof HTMLElement)) return { disabled: true, label: '' };
            const disabled =
              node.getAttribute('aria-disabled') === 'true' ||
              ((node instanceof HTMLButtonElement || node instanceof HTMLInputElement) && node.disabled);
            const parts: string[] = [];
            const aria = node.getAttribute('aria-label');
            if (aria) parts.push(aria);
            const labelledBy = node.getAttribute('aria-labelledby');
            if (labelledBy) {
              for (const id of labelledBy.split(/\s+/)) {
                const ref = document.getElementById(id);
                if (ref?.textContent) parts.push(ref.textContent);
              }
            }
            const text = (node.textContent ?? '').trim();
            if (text) parts.push(text);
            if (node instanceof HTMLInputElement || node instanceof HTMLButtonElement) {
              if (node.value) parts.push(node.value);
            }
            const title = node.getAttribute('title');
            if (title) parts.push(title);
            return {
              disabled,
              label: parts.join(' ').replace(/\s+/g, ' ').trim(),
            };
          })
          .catch(() => ({ disabled: true, label: '' }));

        if (meta.disabled || !meta.label) continue;
        if (!pattern.test(meta.label)) continue;

        // NON-NEGOTIABLE GUARD: verify the exact DOM node label immediately before clicking!
        assertSafeButtonLabel(meta.label, actionName);
        await handle.scrollIntoViewIfNeeded().catch(() => {});
        await handle.click({ timeout: 5_000 });
        return { clicked: true, label: meta.label };
      } finally {
        await handle.dispose().catch(() => {});
      }
    }
  }

  return { clicked: false, label: null };
}

const SCOPED_DRAFT_ATTR = 'data-curbside-scoped-draft';

export interface ScopedDraftMatch {
  locator: Locator;
  cleanup: () => Promise<void>;
}

/**
 * Strictly isolates a SINGLE listing/draft card or table row explicitly containing `[TEST DO NOT BUY]`.
 * Rejects any container that wraps multiple items (sibling cards, multiple rows, multiple delete/menu
 * triggers, multiple listing URLs, or bulk-action controls) so personal listings can NEVER be touched.
 */
export async function findScopedTestDraftContainer(
  page: Page,
  marker = SYNTHETIC_TEST_MARKER,
): Promise<{ match: ScopedDraftMatch | null; reason: string }> {
  const token = `curbside-draft-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;

  const res = await page.evaluate(
    ({ markerText, attrName, attrVal }) => {
      document.querySelectorAll(`[${attrName}]`).forEach((el) => el.removeAttribute(attrName));

      const isVis = (el: Element | null): el is HTMLElement => {
        if (!(el instanceof HTMLElement)) return false;
        const st = window.getComputedStyle(el);
        if (st.display === 'none' || st.visibility === 'hidden' || st.opacity === '0') return false;
        const r = el.getBoundingClientRect();
        return r.width > 0 && r.height > 0;
      };

      const labelOf = (el: HTMLElement): string => {
        const parts: string[] = [];
        for (const attr of ['aria-label', 'title']) {
          const v = el.getAttribute(attr);
          if (v) parts.push(v);
        }
        const text = (el.textContent ?? '').trim();
        if (text) parts.push(text);
        if (el instanceof HTMLInputElement || el instanceof HTMLButtonElement) {
          if (el.value) parts.push(el.value);
        }
        return parts.join(' ').replace(/\s+/g, ' ').trim();
      };

      const INTERACTIVE_SEL =
        'button, [role="button"], a[href], input[type="button"], input[type="submit"]';
      const DISALLOWED_CONTAINER_TAGS = new Set(['BODY', 'HTML', 'MAIN', 'TABLE', 'TBODY', 'THEAD', 'UL', 'OL']);
      const DISALLOWED_ROLES = new Set(['main', 'list', 'table', 'grid', 'treegrid', 'tablist', 'navigation']);
      const MENU_BTN_RE = /^(more|more\s+options|actions?)$/i;
      const DELETE_BTN_RE = /\bdelete(\s+(draft|listing|item|posting))?\b/i;
      const BULK_RE = /\b(select\s+all|delete\s+all|delete\s+selected)\b/i;

      // Find the innermost visible element(s) containing the exact synthetic marker.
      const markerEls = Array.from(document.querySelectorAll<HTMLElement>('*')).filter((el) => {
        if (!isVis(el)) return false;
        if (!(el.textContent ?? '').includes(markerText)) return false;
        return !Array.from(el.children).some(
          (child) => isVis(child) && (child.textContent ?? '').includes(markerText),
        );
      });

      if (markerEls.length === 0) {
        return { found: false, reason: `marker "${markerText}" not visible on page` };
      }

      const getNonButtonText = (root: HTMLElement): string => {
        const clone = root.cloneNode(true) as HTMLElement;
        clone
          .querySelectorAll('button, [role="button"], [role="menuitem"], input[type="button"], input[type="submit"]')
          .forEach((n) => n.remove());
        return (clone.textContent ?? '')
          .replace(/\b(draft|actions?|options?|more|edit|manage)\b/gi, '')
          .replace(/\$\d+(?:\.\d{2})?/g, '')
          .replace(/[\s·•|,-]+/g, ' ')
          .trim();
      };

      for (const markerEl of markerEls) {
        let prevBranch: HTMLElement = markerEl;
        let cur: HTMLElement | null = markerEl.parentElement;

        // Walk up to the smallest valid card/row container that holds an interactive control.
        for (let depth = 0; cur && depth < 12; depth += 1) {
          const tag = cur.tagName.toUpperCase();
          const role = (cur.getAttribute('role') ?? '').toLowerCase();
          if (DISALLOWED_CONTAINER_TAGS.has(tag) || DISALLOWED_ROLES.has(role)) {
            break;
          }

          const isCardTag =
            tag === 'TR' ||
            tag === 'LI' ||
            tag === 'ARTICLE' ||
            tag === 'DIV' ||
            role === 'row' ||
            role === 'listitem';

          const controls = Array.from(cur.querySelectorAll<HTMLElement>(INTERACTIVE_SEL)).filter(isVis);
          if (isCardTag && controls.length > 0) {
            const text = (cur.innerText ?? cur.textContent ?? '').replace(/\s+/g, ' ').trim();
            if (!text.includes(markerText)) {
              return { found: false, reason: 'candidate container missing synthetic marker' };
            }
            if (text.length > 1200) {
              return { found: false, reason: `candidate container too large (${text.length} chars)` };
            }
            if (BULK_RE.test(text)) {
              return { found: false, reason: 'candidate container contains bulk-action controls' };
            }

            // Must NOT contain multiple nested row/article/listitem containers.
            const nestedRows = Array.from(
              cur.querySelectorAll('tr, article, [role="row"], [role="listitem"]'),
            ).filter(isVis);
            if (nestedRows.length > 1) {
              return { found: false, reason: `candidate wraps ${nestedRows.length} rows/cards` };
            }

            // Must NOT contain multiple menu or delete triggers (indicates a list of multiple items).
            const menuBtns = controls.filter((c) => MENU_BTN_RE.test(labelOf(c)));
            const deleteBtns = controls.filter((c) => DELETE_BTN_RE.test(labelOf(c)));
            if (menuBtns.length > 1 || deleteBtns.length > 1) {
              return {
                found: false,
                reason: `candidate has multiple item controls (menus=${menuBtns.length}, deletes=${deleteBtns.length})`,
              };
            }

            // Must NOT contain links to multiple distinct listings/drafts.
            const itemLinks = new Set(
              Array.from(cur.querySelectorAll<HTMLAnchorElement>('a[href]'))
                .map((a) => a.getAttribute('href') ?? '')
                .filter((href) => /\/marketplace\/item\/|\/marketplace\/create|\/itm\/|draft/i.test(href)),
            );
            if (itemLinks.size > 1) {
              return { found: false, reason: `candidate links to ${itemLinks.size} distinct items` };
            }

            // Guard against container bleed where a sibling card (without our marker) owns the Delete/More button.
            const directChildren = Array.from(cur.children).filter(isVis);
            for (const sib of directChildren) {
              if (sib === prevBranch || sib.contains(markerEl)) continue;
              const sibControls = Array.from(sib.querySelectorAll<HTMLElement>(INTERACTIVE_SEL)).filter(isVis);
              const sibHasTargetAction = sibControls.some((c) => {
                const lbl = labelOf(c);
                return MENU_BTN_RE.test(lbl) || DELETE_BTN_RE.test(lbl);
              });
              if (!sibHasTargetAction) continue;
              const sibHasOtherCardContent =
                Boolean(sib.querySelector('img, h1, h2, h3, h4, h5, h6')) ||
                getNonButtonText(sib).length > 0;
              if (sibHasOtherCardContent) {
                return {
                  found: false,
                  reason: 'rejected container bleed: delete/menu button lives inside a sibling item card',
                };
              }
            }

            cur.setAttribute(attrName, attrVal);
            return { found: true, reason: 'ok' };
          }

          prevBranch = cur;
          cur = cur.parentElement;
        }
      }

      return { found: false, reason: 'no single-item interactive container found for synthetic marker' };
    },
    { markerText: marker, attrName: SCOPED_DRAFT_ATTR, attrVal: token },
  );

  if (!res.found) {
    return { match: null, reason: res.reason };
  }

  return {
    match: {
      locator: page.locator(`[${SCOPED_DRAFT_ATTR}="${token}"]`),
      cleanup: async () => {
        await page
          .evaluate(
            ({ attrName, attrVal }) => {
              document.querySelectorAll(`[${attrName}="${attrVal}"]`).forEach((el) => {
                el.removeAttribute(attrName);
              });
            },
            { attrName: SCOPED_DRAFT_ATTR, attrVal: token },
          )
          .catch(() => {});
      },
    },
    reason: 'ok',
  };
}

/**
 * Deletes ONLY a verified single-item `[TEST DO NOT BUY]` draft card/row.
 * Menu-item clicks are strictly confined to visible popup menus (`[role="menu"]`, `[role="listbox"]`, etc.)
 * and NEVER fall back to scanning the full page.
 */
export async function deleteScopedTestDraft(
  page: Page,
  opts: {
    platformTag: string;
    deletePatterns: RegExp[];
    menuPatterns: RegExp[];
    confirmPatterns: RegExp[];
    marker?: string;
    onContainerFound?: () => Promise<void>;
  },
): Promise<{ deleted: boolean; found: boolean; detail: string }> {
  const marker = opts.marker ?? SYNTHETIC_TEST_MARKER;
  const scoped = await findScopedTestDraftContainer(page, marker);
  if (!scoped.match) {
    return {
      deleted: false,
      found: false,
      detail: `refused/skipped unsafe or missing draft container (${scoped.reason})`,
    };
  }

  try {
    if (opts.onContainerFound) {
      await opts.onContainerFound().catch(() => {});
    }

    // 1. Direct Delete button strictly inside the verified single-item [TEST DO NOT BUY] container.
    let delClicked = await findAndSafeClick(
      scoped.match.locator,
      opts.deletePatterns,
      `${opts.platformTag}:delete-test-draft`,
    );

    // 2. Otherwise open the item's More/Actions menu and click Delete ONLY inside an open popup menu.
    if (!delClicked.clicked) {
      const menuClicked = await findAndSafeClick(
        scoped.match.locator,
        opts.menuPatterns,
        `${opts.platformTag}:open-test-draft-menu`,
      );
      if (menuClicked.clicked) {
        await page.waitForTimeout(800);
        const menuPopups = page.locator(
          '[role="menu"], [role="listbox"], .menu-button__menu, [data-testid*="menu" i]',
        );
        const menuCount = await menuPopups.count();
        for (let m = menuCount - 1; m >= 0; m -= 1) {
          const menu = menuPopups.nth(m);
          if (!(await menu.isVisible().catch(() => false))) continue;
          const menuText = (await menu.innerText().catch(() => '')) || '';
          if (FORBIDDEN_BULK_DELETE_RE.test(menuText)) continue;
          delClicked = await findAndSafeClick(
            menu,
            opts.deletePatterns,
            `${opts.platformTag}:delete-test-draft-menuitem`,
          );
          if (delClicked.clicked) break;
        }
      }
    }

    if (!delClicked.clicked) {
      return {
        deleted: false,
        found: true,
        detail: 'verified [TEST DO NOT BUY] draft found — delete control not auto-clickable inside card/menu',
      };
    }

    await page.waitForTimeout(1_000);
    const dialog = page.locator('[role="dialog"], [aria-modal="true"], .lightbox-dialog').last();
    if (await dialog.isVisible().catch(() => false)) {
      const dialogText = (await dialog.innerText().catch(() => '')) || '';
      const isBulkDialog = /\b(all|selected|multiple|\d+\s+(drafts?|listings?|items?))\b/i.test(dialogText);
      if (/\bdelete\b/i.test(dialogText) && !isBulkDialog) {
        await findAndSafeClick(
          dialog,
          opts.confirmPatterns,
          `${opts.platformTag}:confirm-delete-draft`,
        );
        await page.waitForTimeout(1_500);
      }
    }

    const stillThere = await page
      .getByText(marker, { exact: false })
      .first()
      .isVisible()
      .catch(() => false);

    return {
      deleted: !stillThere,
      found: true,
      detail: stillThere
        ? 'draft delete clicked, but [TEST DO NOT BUY] still visible (verify manually)'
        : 'saved draft -> verified -> deleted [TEST DO NOT BUY] draft',
    };
  } finally {
    await scoped.match.cleanup();
  }
}

async function captureEvidenceAndSanitizedSnapshot(
  page: Page,
  platform: Platform,
  suffix: string,
  redactNames: string[],
): Promise<{ screenshotPath: string; snapshotPath: string; sanitizeReport: SanitizeReport }> {
  fs.mkdirSync(ARTIFACTS_DIR, { recursive: true });
  const screenshotPath = path.join(ARTIFACTS_DIR, `live-${platform}${suffix}-filled.png`);
  const snapshotPath = path.join(ARTIFACTS_DIR, `live-${platform}${suffix}-snapshot.html`);

  await page.screenshot({ path: screenshotPath, fullPage: false });

  // Sanitize in memory BEFORE touching disk — never write unsanitized live HTML to disk.
  const rawHtml = await page.content();
  const { html: sanitizedHtml, report: sanitizeReport } = sanitizeHtmlSnapshotWithReport(
    rawHtml,
    page.url(),
    { redactNames },
  );
  fs.writeFileSync(snapshotPath, sanitizedHtml, 'utf8');

  return { screenshotPath, snapshotPath, sanitizeReport };
}

async function handleFacebookDraftAndDelete(
  page: Page,
  bridge: ExtensionBridge,
  item: ItemRecord,
): Promise<string> {
  // ONLY click Facebook's explicit "Save draft" button — NEVER "Next" or "Publish"!
  const saveRes = await findAndSafeClick(page, [/^save\s+draft$/i, /\bsave\s+draft\b/i], 'facebook:save-draft');
  if (!saveRes.clicked) {
    return 'skipped (Save draft button not found on create page — left unpublished)';
  }
  console.log(`  [facebook] Clicked "${saveRes.label}". Waiting for draft to persist...`);
  await page.waitForTimeout(3_500);

  await page.goto('https://www.facebook.com/marketplace/you/selling', {
    waitUntil: 'domcontentloaded',
    timeout: 30_000,
  });
  await page.waitForTimeout(3_000);

  const curUrl = new URL(page.url());
  if (!curUrl.hostname.endsWith('facebook.com') || !curUrl.pathname.startsWith('/marketplace/you')) {
    return 'draft saved, but unexpected redirect away from /marketplace/you/selling (delete manually)';
  }

  let preCheck = await findScopedTestDraftContainer(page, SYNTHETIC_TEST_MARKER);
  if (preCheck.match) {
    await preCheck.match.cleanup();
  } else {
    // Some FB layouts place drafts under a "Drafts" filter tab.
    const draftsTab = await findAndSafeClick(page, [/^drafts$/i], 'facebook:drafts-tab');
    if (draftsTab.clicked) {
      await page.waitForTimeout(2_000);
      preCheck = await findScopedTestDraftContainer(page, SYNTHETIC_TEST_MARKER);
      if (preCheck.match) await preCheck.match.cleanup();
    }
  }

  const outcome = await deleteScopedTestDraft(page, {
    platformTag: 'facebook',
    deletePatterns: [/\bdelete\s+draft\b/i, /\bdelete\s+listing\b/i, /^delete$/i],
    menuPatterns: [/^more$/i, /\bmore\s+options\b/i, /^actions?$/i],
    confirmPatterns: [/^delete(\s+draft|\s+listing)?$/i, /^confirm$/i],
    onContainerFound: async () => {
      // Exercise real extension highlightDelist on the selling page as well (highlights only, never clicks).
      const tabId = await bridge.findTabIdForPage(page, 'facebook');
      await bridge.runRealHighlightDelist(tabId, item, 'facebook', page.url());
    },
  });

  if (!outcome.found) {
    return `draft saved, but [TEST DO NOT BUY] could not be safely isolated on /marketplace/you/selling (${outcome.detail}; delete manually)`;
  }
  return outcome.detail;
}

async function handleEbayDraftAndDelete(page: Page): Promise<string> {
  // ONLY click eBay's explicit "Save for later" button — NEVER "List it"!
  const saveRes = await findAndSafeClick(
    page,
    [/^save\s+for\s+later$/i, /\bsave\s+for\s+later\b/i, /\bsave\s+draft\b/i],
    'ebay:save-for-later',
  );
  if (!saveRes.clicked) {
    return 'skipped (Save for later button not found — left unlisted)';
  }
  console.log(`  [ebay] Clicked "${saveRes.label}". Waiting for draft to save...`);
  await page.waitForTimeout(3_500);

  await page.goto('https://www.ebay.com/sh/lst/drafts', {
    waitUntil: 'domcontentloaded',
    timeout: 30_000,
  });
  await page.waitForTimeout(3_000);

  const curUrl = new URL(page.url());
  if (!curUrl.hostname.endsWith('ebay.com') || !curUrl.pathname.startsWith('/sh/lst/drafts')) {
    return 'Save for later clicked, but redirected away from /sh/lst/drafts (delete manually)';
  }

  const outcome = await deleteScopedTestDraft(page, {
    platformTag: 'ebay',
    deletePatterns: [/\bdelete\s+draft\b/i, /^delete$/i],
    menuPatterns: [/^actions?$/i, /^more$/i, /\bmore\s+options\b/i],
    confirmPatterns: [/^delete(\s+draft)?$/i, /^yes$/i, /^confirm$/i],
  });

  if (!outcome.found) {
    return `Save for later clicked, but [TEST DO NOT BUY] could not be safely isolated in /sh/lst/drafts (${outcome.detail}; delete manually)`;
  }
  return outcome.deleted
    ? 'saved draft -> verified in /sh/lst/drafts -> deleted [TEST DO NOT BUY] draft'
    : outcome.detail;
}

async function probePlatform(
  context: BrowserContext,
  bridge: ExtensionBridge,
  item: ItemRecord,
  platform: Platform,
  opts: {
    mode: ProbeMode;
    redactNames: string[];
    lockfilePath: string;
    force: boolean;
    noPause: boolean;
  },
): Promise<{ result: PlatformProbeResult; page: Page | null }> {
  const startedAt = new Date().toISOString();
  const baseResult: PlatformProbeResult = {
    platform,
    mode: opts.mode,
    status: 'error',
    message: '',
    fillReport: null,
    verification: null,
    draftCleanup: 'n/a',
    screenshotPath: null,
    snapshotPath: null,
    sanitizeReport: null,
    diagnostic: null,
    startedAt,
    finishedAt: startedAt,
  };

  // Enforce 15-minute pacing lockfile for Facebook to prevent Meta velocity flags.
  if (platform === 'facebook') {
    const cooldown = checkPlatformCooldown(opts.lockfilePath, 'facebook');
    if (cooldown.blocked && !opts.force) {
      const rem = formatDuration(cooldown.remainingMs);
      console.warn(
        `\n[SAFETY COOLDOWN] Skipping Facebook: last live run was at ${cooldown.lastRunAt} ` +
          `(${rem} remaining in 15-minute anti-velocity window). Pass --force to override.\n`,
      );
      return {
        page: null,
        result: {
          ...baseResult,
          status: 'cooldown_blocked',
          message: `Facebook 15-minute cooldown active (${rem} remaining). Pass --force to override.`,
          finishedAt: new Date().toISOString(),
        },
      };
    }
    if (cooldown.blocked && opts.force) {
      console.warn(
        `[WARNING] --force supplied: overriding Facebook 15-minute cooldown (${formatDuration(cooldown.remainingMs)} remaining).`,
      );
    }
  }

  console.log(`\n--- Probing ${PLATFORM_LABELS[platform]} (${opts.mode}) ---`);
  const page = await context.newPage();
  await page.setViewportSize({ width: 1440, height: 900 });

  // Automatically accept "Leave site?" unload prompts only when closing without publishing.
  let allowUnloadLeave = false;
  page.on('dialog', (dialog) => {
    if (allowUnloadLeave && dialog.type() === 'beforeunload') {
      dialog.accept().catch(() => {});
    } else {
      dialog.dismiss().catch(() => {});
    }
  });

  try {
    const createUrl = PLATFORM_CREATE_URLS[platform];
    console.log(`  Navigating to ${createUrl} ...`);
    await page.goto(createUrl, { waitUntil: 'domcontentloaded', timeout: 30_000 });
    await page.waitForTimeout(2_500);

    // Craigslist: human-driven wizard (zero automated wizard clicking / zero SMS triggers).
    if (platform === 'craigslist') {
      if (!process.stdin.isTTY) {
        return {
          page,
          result: {
            ...baseResult,
            status: 'skipped',
            message: 'Craigslist requires an interactive terminal to manually select city & category.',
            finishedAt: new Date().toISOString(),
          },
        };
      }
      await promptTerminal(
        '\n  [Craigslist Step 1] In the browser window, manually select your city/area, ' +
          '"for sale by owner", and category until the Title/Price/Description form appears.\n' +
          '  Then press ENTER here (NEVER click Publish): ',
      );
      await page.waitForTimeout(800);
    }

    const wall = await detectLoginOrChallengeWall(page, platform);
    if (wall.blocked) {
      console.error(`  [${platform}] BLOCKED (${wall.reason}): ${wall.detail}`);
      return {
        page,
        result: {
          ...baseResult,
          status: wall.reason ?? 'not_logged_in',
          message: wall.detail,
          finishedAt: new Date().toISOString(),
        },
      };
    }

    // eBay's /sl/sell may open a starter search screen before the full listing form.
    if (platform === 'ebay' && process.stdin.isTTY) {
      const hasPriceOrDesc = await page.evaluate(() => {
        const els = Array.from(document.querySelectorAll('input, textarea'));
        return els.some((el) =>
          /\b(price|description)\b/i.test(
            `${el.getAttribute('aria-label') ?? ''} ${el.getAttribute('placeholder') ?? ''} ${el.getAttribute('name') ?? ''}`,
          ),
        );
      });
      if (!hasPriceOrDesc) {
        await promptTerminal(
          '\n  [eBay] If eBay is showing its pre-listing category search screen, advance to the ' +
            'listing editor form manually, then press ENTER (NEVER click List it): ',
        );
      }
    }

    // Record run timestamp once authenticated (so failed not-logged-in checks don't burn cooldown).
    recordPlatformRun(opts.lockfilePath, platform, opts.mode);

    // Wait for `load` (bounded) so `runAt: document_idle` content script is registered before fill.
    await page.waitForLoadState('load', { timeout: 10_000 }).catch(() => {});

    // Trigger the REAL Curbside MV3 extension fill via background.ts -> content.ts -> adapter.fill()!
    const tabId = await bridge.findTabIdForPage(page, platform);
    console.log(`  Triggering REAL Curbside extension CURBSIDE_FILL on tab ${tabId}...`);
    const fillReport = await bridge.runRealExtensionFill(tabId, item.id, platform);
    await page.waitForTimeout(1_500);

    // Read back actual DOM values independently of FillReport.
    let verification = await readBackFilledFields(page, platform, opts.redactNames);
    const evidence = await captureEvidenceAndSanitizedSnapshot(page, platform, '', opts.redactNames);
    const rawDiag = await bridge.collectExtensionDiagnostic(tabId);
    const sanitizedDiag = rawDiag
      ? sanitizeDiagnosticJson(rawDiag, { redactNames: opts.redactNames })
      : null;
    const extraArtifacts: string[] = [];

    // Craigslist Step 2 (optional human-driven photo step).
    let draftCleanup = 'none (fill-only — not published)';
    if (platform === 'craigslist') {
      const answer = await promptTerminal(
        '\n  [Craigslist Step 2 (optional)] To also verify photo injection, click Continue in the browser ' +
          'until the "Add Images" page appears and press ENTER — or type "skip" + ENTER to finish here: ',
      );
      if (answer.toLowerCase() !== 'skip') {
        await page.waitForTimeout(800);
        const step2TabId = await bridge.findTabIdForPage(page, 'craigslist');
        console.log(`  Triggering REAL Curbside extension CURBSIDE_FILL (photos) on tab ${step2TabId}...`);
        const step2Fill = await bridge.runRealExtensionFill(step2TabId, item.id, 'craigslist');
        await page.waitForTimeout(1_500);
        const step2Check = await readBackFilledFields(page, 'craigslist', opts.redactNames);
        verification = {
          ...verification,
          photos: step2Check.photos,
        };
        if (step2Fill.filledFields.includes('Photos') && !fillReport.filledFields.includes('Photos')) {
          fillReport.filledFields.push('Photos');
        }
        const photoEvidence = await captureEvidenceAndSanitizedSnapshot(
          page,
          'craigslist',
          '-photos',
          opts.redactNames,
        );
        extraArtifacts.push(photoEvidence.screenshotPath, photoEvidence.snapshotPath);
      }

      // Safely discard draft ONLY on post.craigslist.org draft pages (NEVER on accounts.craigslist.org or live ads!).
      const clUrl = new URL(page.url());
      const isClDraftPage =
        clUrl.hostname.toLowerCase() === 'post.craigslist.org' &&
        !/\/\d{8,}\.html$/i.test(clUrl.pathname);
      if (isClDraftPage) {
        const hasTestMarkerOnPage = await page
          .evaluate((marker) => {
            const text = document.body?.innerText ?? '';
            if (text.includes(marker)) return true;
            return Array.from(document.querySelectorAll<HTMLInputElement | HTMLTextAreaElement>('input, textarea')).some(
              (el) => el.value.includes(marker),
            );
          }, SYNTHETIC_TEST_MARKER)
          .catch(() => false);

        const clDiscardPatterns = hasTestMarkerOnPage
          ? [/\bdiscard\b/i, /\bdelete\s+draft\b/i, /\bdelete\s+this\s+posting\b/i]
          : [/\bdiscard\b/i, /\bdelete\s+draft\b/i];

        const discardRes = await findAndSafeClick(page, clDiscardPatterns, 'craigslist:discard-draft');
        draftCleanup = discardRes.clicked
          ? `clicked "${discardRes.label}" on post.craigslist.org (never published)`
          : 'closed without publishing (no discard button shown)';
      } else {
        draftCleanup = 'skipped discard (not on post.craigslist.org draft page — closed without publishing)';
      }
    } else if (platform === 'facebook') {
      if (opts.mode === 'draft-and-delete') {
        draftCleanup = await handleFacebookDraftAndDelete(page, bridge, item);
      } else {
        draftCleanup = 'fill-only (unpublished)';
      }
    } else if (platform === 'nextdoor') {
      if (opts.mode === 'draft-and-delete') {
        const ndDialog = page.locator('[role="dialog"]').last();
        const scope = (await ndDialog.isVisible().catch(() => false)) ? ndDialog : page;
        const discardRes = await findAndSafeClick(
          scope,
          [
            /^discard(\s+(draft|changes|listing|post))?$/i,
            /^cancel$/i,
            /^close(\s+(dialog|modal|window|composer))?$/i,
          ],
          'nextdoor:discard',
        );
        draftCleanup = discardRes.clicked
          ? `discarded via "${discardRes.label}" (never clicked Post)`
          : 'closed without clicking Post';
      } else {
        draftCleanup = 'fill-only (unpublished — never clicked Post)';
      }
    } else if (platform === 'ebay') {
      if (opts.mode === 'draft-and-delete') {
        draftCleanup = await handleEbayDraftAndDelete(page);
      } else {
        draftCleanup = 'fill-only (unlisted — never clicked List it)';
      }
    }

    const coreChecks =
      platform === 'craigslist' && extraArtifacts.length === 0
        ? [verification.title.ok, verification.price.ok, verification.description.ok]
        : [
            verification.photos.ok,
            verification.title.ok,
            verification.price.ok,
            verification.description.ok,
          ];
    const allOk = coreChecks.every(Boolean);
    const someOk = coreChecks.some(Boolean);

    allowUnloadLeave = true;

    return {
      page,
      result: {
        ...baseResult,
        status: allOk ? 'passed' : someOk ? 'partial' : 'error',
        message: allOk
          ? 'All verified fields stuck in live DOM (never published).'
          : 'Some fields did not verify in live DOM — inspect screenshot & sanitized snapshot.',
        fillReport,
        verification,
        draftCleanup,
        screenshotPath: evidence.screenshotPath,
        snapshotPath: evidence.snapshotPath,
        extraArtifacts: extraArtifacts.length > 0 ? extraArtifacts : undefined,
        sanitizeReport: evidence.sanitizeReport,
        diagnostic: sanitizedDiag,
        finishedAt: new Date().toISOString(),
      },
    };
  } catch (err) {
    allowUnloadLeave = true;
    const msg = err instanceof Error ? err.message : String(err);
    console.error(`  [${platform}] Error: ${msg}`);
    return {
      page,
      result: {
        ...baseResult,
        status: 'error',
        message: sanitizeText(msg, { redactNames: opts.redactNames }),
        finishedAt: new Date().toISOString(),
      },
    };
  }
}

function formatCell(check: FieldReadback | undefined): string {
  if (!check) return '—';
  return check.ok ? `PASS (${check.detail})` : `FAIL (${check.detail})`;
}

function printScorecard(results: PlatformProbeResult[], saveSnapshot: boolean): void {
  console.log('\n======================================================================');
  console.log('                 CURBSIDE LIVE PROBE SCORECARD');
  console.log('======================================================================');
  for (const r of results) {
    console.log(`\nPlatform      : ${PLATFORM_LABELS[r.platform]} [${r.status.toUpperCase()}] (${r.mode})`);
    console.log(`Summary       : ${r.message}`);
    if (r.verification) {
      console.log(`  Photos      : ${formatCell(r.verification.photos)}`);
      console.log(`  Title       : ${formatCell(r.verification.title)}`);
      console.log(`  Price       : ${formatCell(r.verification.price)}`);
      console.log(`  Description : ${formatCell(r.verification.description)}`);
    }
    console.log(`  Draft Clean : ${r.draftCleanup}`);
    console.log(`  Screenshot  : ${r.screenshotPath ?? '—'}`);
    console.log(`  Snapshot    : ${r.snapshotPath ?? '—'}`);
    if (r.extraArtifacts && r.extraArtifacts.length > 0) {
      console.log(`  Extra Files : ${r.extraArtifacts.join(', ')}`);
    }
    if (saveSnapshot && r.snapshotPath) {
      const targetFixture = path.join(E2E_DIR, 'fixtures', 'snapshots', `${r.platform}-create.html`);
      console.log(
        `  Layer 3 Tip : Inspect for PII, then promote with:\n` +
          `                cp "${r.snapshotPath}" "${targetFixture}"`,
      );
    }
  }
  console.log('\n======================================================================\n');
}

async function main(): Promise<void> {
  const args = parseArgs(process.argv.slice(2));
  if (args.help) {
    printUsage();
    return;
  }

  const manifestPath = path.join(EXTENSION_DIR, 'manifest.json');
  if (!fs.existsSync(manifestPath)) {
    throw new Error(
      `Built Curbside extension not found at ${EXTENSION_DIR}.\nRun "npm run build:ext" first.`,
    );
  }

  fs.mkdirSync(args.profileDir, { recursive: true });
  fs.mkdirSync(ARTIFACTS_DIR, { recursive: true });
  const lockfilePath = path.join(args.profileDir, LOCKFILE_NAME);

  console.log('\n=== Curbside Live Draft Probe ===');
  console.log(`Platforms    : ${args.platforms.map((p) => PLATFORM_LABELS[p]).join(', ')}`);
  console.log(`Mode         : ${args.mode} (HARD GUARD: NEVER clicks Publish/Post/List it)`);
  console.log(`Profile dir  : ${args.profileDir}`);
  console.log(`Extension    : ${EXTENSION_DIR}`);
  console.log(
    `Redact names : ${args.redactNames.length > 0 ? `${args.redactNames.length} custom term(s)` : 'none (tip: pass --redact "First,Last")'}`,
  );

  // If ONLY Facebook is requested and cooldown blocks it, fail fast without even launching Chromium.
  if (args.platforms.length === 1 && args.platforms[0] === 'facebook' && !args.force) {
    const cd = checkPlatformCooldown(lockfilePath, 'facebook');
    if (cd.blocked) {
      const rem = formatDuration(cd.remainingMs);
      console.error(
        `\n[SAFETY COOLDOWN] Facebook live probe blocked: last run was ${cd.lastRunAt} ` +
          `(${rem} remaining in 15-minute cooldown to protect your account from Meta velocity flags).\n` +
          `Wait ${rem} or pass --force to override.\n`,
      );
      process.exitCode = 2;
      return;
    }
  }

  const hub = await startIsolatedProbeHub(args.platforms);
  console.log(`Isolated Hub : ${hub.baseUrl} (item: "${hub.item.title}", $${SYNTHETIC_TEST_PRICE_DOLLARS}, 1 synthetic photo)`);

  let context: BrowserContext | null = null;
  let bridge: ExtensionBridge | null = null;
  const openPages: Page[] = [];
  const results: PlatformProbeResult[] = [];
  let interrupted = false;

  const onSignal = (): void => {
    interrupted = true;
    if (activePromptAbort) {
      activePromptAbort();
    }
  };
  process.once('SIGINT', onSignal);
  process.once('SIGTERM', onSignal);

  try {
    // HARD INVARIANT: ALWAYS headed (`headless: false`).
    context = await chromium.launchPersistentContext(args.profileDir, {
      channel: 'chromium',
      headless: false,
      viewport: { width: 1440, height: 900 },
      ignoreDefaultArgs: ['--disable-extensions'],
      args: [
        `--disable-extensions-except=${EXTENSION_DIR}`,
        `--load-extension=${EXTENSION_DIR}`,
        '--no-first-run',
        '--no-default-browser-check',
      ],
    });

    bridge = await createExtensionBridge(context);
    await bridge.saveOriginalAndSetConfig({ hubUrl: hub.baseUrl, token: hub.token });

    for (const platform of args.platforms) {
      if (interrupted) break;
      const { result, page } = await probePlatform(context, bridge, hub.item, platform, {
        mode: args.mode,
        redactNames: args.redactNames,
        lockfilePath,
        force: args.force,
        noPause: args.noPause,
      });
      results.push(result);
      if (page) {
        if (args.mode === 'draft-and-delete') {
          await page.close().catch(() => {});
        } else {
          openPages.push(page);
        }
      }
    }

    const report: LiveProbeReport = {
      runId: new Date().toISOString(),
      mode: args.mode,
      profileDir: args.profileDir,
      testItemTitle: SYNTHETIC_TEST_TITLE,
      testPriceDollars: SYNTHETIC_TEST_PRICE_DOLLARS,
      safetyInvariants: {
        headedOnly: true,
        publishButtonsBlocked: true,
        syntheticPhotoUsed: true,
      },
      results,
    };

    const reportPath = path.join(ARTIFACTS_DIR, 'live-report.json');
    fs.writeFileSync(reportPath, JSON.stringify(report, null, 2) + '\n', 'utf8');

    printScorecard(results, args.saveSnapshot);
    console.log(`Report saved to: ${reportPath}`);

    if (!interrupted && args.mode === 'fill-only' && openPages.length > 0 && process.stdin.isTTY && !args.noPause) {
      try {
        await promptTerminal(
          'Browser left open for visual inspection (nothing was published). Press ENTER to close cleanly... ',
        );
      } catch (err) {
        if (!(err instanceof ProbeInterruptedError)) throw err;
      }
    }

    const anyFailed = results.some(
      (r) =>
        r.status === 'error' ||
        r.status === 'not_logged_in' ||
        r.status === 'security_challenge' ||
        r.status === 'cooldown_blocked',
    );
    if (anyFailed || interrupted) process.exitCode = 1;
  } finally {
    process.removeListener('SIGINT', onSignal);
    process.removeListener('SIGTERM', onSignal);
    if (bridge) {
      await bridge.restoreOriginalConfig();
    }
    if (context) {
      await context.close().catch(() => {});
    }
    await hub.close();
  }
}

const isMain =
  process.argv[1] !== undefined &&
  path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);

if (isMain) {
  main().catch((err) => {
    console.error(`\n[probe] ${err instanceof Error ? err.message : String(err)}\n`);
    process.exitCode = 1;
  });
}
