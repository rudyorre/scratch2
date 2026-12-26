import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import readline from 'node:readline';
import { fileURLToPath } from 'node:url';
import { chromium } from 'playwright';
import { PLATFORMS, PLATFORM_LABELS, type Platform } from '../../shared/types.ts';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, '../..');
const DEFAULT_PROFILE_DIR = path.join(os.homedir(), '.local', 'share', 'curbside-e2e-profile');
const EXTENSION_DIR = path.resolve(REPO_ROOT, 'extension', '.output', 'chrome-mv3');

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

const LOGIN_TAB_URLS: Record<Platform, string> = {
  facebook: 'https://www.facebook.com/marketplace/create/item',
  nextdoor: 'https://nextdoor.com/for_sale_and_free/',
  craigslist: 'https://accounts.craigslist.org/login/home',
  ebay: 'https://www.ebay.com/sh/lst/drafts',
};

function printUsage(): void {
  console.log(`Curbside Live Session Login Helper (manual sign-in only)

Usage:
  node e2e/live/login.ts [--platform facebook|nextdoor|craigslist|ebay|all] [--profile <dir>]

Options:
  --platform, -p  Platform(s) to open (default: all; comma-separated allowed)
  --profile       Persistent Chromium profile directory
                  (default: $CURBSIDE_E2E_PROFILE or ~/.local/share/curbside-e2e-profile)
  --help, -h      Show this help`);
}

function parsePlatforms(raw: string): Platform[] {
  const normalized = raw.trim().toLowerCase();
  if (!normalized || normalized === 'all') return [...PLATFORMS];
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
      throw new Error(
        `Unknown platform "${part}". Choose one of: ${PLATFORMS.join(', ')}, all`,
      );
    }
  }
  if (selected.length === 0) return [...PLATFORMS];
  return selected;
}

function parseArgs(argv: string[]): { platforms: Platform[]; profileDir: string; help: boolean } {
  let platformRaw = 'all';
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
    } else if (arg === '--profile') {
      const next = normalized[++i];
      if (!next) throw new Error('Missing value for --profile.');
      profileDir = next;
    } else {
      throw new Error(`Unknown argument: ${arg}`);
    }
  }

  return {
    platforms: help ? [] : parsePlatforms(platformRaw),
    profileDir: path.resolve(profileDir),
    help,
  };
}

async function main(): Promise<void> {
  const { platforms, profileDir, help } = parseArgs(process.argv.slice(2));
  if (help) {
    printUsage();
    return;
  }

  const manifestPath = path.join(EXTENSION_DIR, 'manifest.json');
  if (!fs.existsSync(manifestPath)) {
    throw new Error(
      `Built Curbside extension not found at ${EXTENSION_DIR}.\n` +
        `Run "npm run build:ext" from ${REPO_ROOT} first.`,
    );
  }

  fs.mkdirSync(profileDir, { recursive: true });

  console.log('\n=== Curbside Live Login Helper ===');
  console.log(`Persistent profile : ${profileDir}`);
  console.log(`Loaded extension   : ${EXTENSION_DIR}`);
  console.log(`Opening platforms  : ${platforms.map((p) => PLATFORM_LABELS[p]).join(', ')}\n`);

  let context;
  try {
    context = await chromium.launchPersistentContext(profileDir, {
      channel: 'chromium',
      headless: false,
      viewport: null,
      ignoreDefaultArgs: ['--disable-extensions'],
      args: [
        `--disable-extensions-except=${EXTENSION_DIR}`,
        `--load-extension=${EXTENSION_DIR}`,
        '--no-first-run',
        '--no-default-browser-check',
      ],
    });
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    throw new Error(
      `Could not launch headed Chromium (${msg}).\n` +
        `Make sure Playwright Chromium is installed and you are running inside a graphical desktop session (DISPLAY / WAYLAND_DISPLAY set).`,
    );
  }

  let browserClosed = false;
  let resolveWait!: () => void;
  const waitDone = new Promise<void>((resolve) => {
    resolveWait = resolve;
  });

  context.on('close', () => {
    browserClosed = true;
    resolveWait();
  });

  // Open one tab per requested platform.
  const existingPages = context.pages();
  for (let i = 0; i < platforms.length; i += 1) {
    const platform = platforms[i];
    const page = i === 0 && existingPages[0] ? existingPages[0] : await context.newPage();
    const targetUrl = LOGIN_TAB_URLS[platform];
    page.goto(targetUrl, { waitUntil: 'domcontentloaded', timeout: 30_000 }).catch(() => {
      // User can still refresh or navigate manually in the open browser window.
    });
  }

  console.log('Instructions (one-time manual setup):');
  console.log('  1. Sign into your personal account in each open tab.');
  console.log('  2. Complete any 2FA prompts or security/CAPTCHA checks yourself.');
  console.log('  3. Leave passwords out of scripts — cookies stay only in your local profile folder.');
  console.log('  4. When finished, press ENTER here or simply close the Chromium window.\n');

  let rl: readline.Interface | null = null;
  if (process.stdin.isTTY) {
    rl = readline.createInterface({ input: process.stdin, output: process.stdout });
    rl.once('line', () => resolveWait());
  }

  const onSignal = (): void => {
    resolveWait();
  };
  process.once('SIGINT', onSignal);
  process.once('SIGTERM', onSignal);

  await waitDone;

  process.removeListener('SIGINT', onSignal);
  process.removeListener('SIGTERM', onSignal);
  if (rl) rl.close();

  if (!browserClosed) {
    await context.close().catch(() => {});
  }

  console.log(`\nSaved browser session to ${profileDir}.`);
  console.log('Next step: run a safe fill-only probe, e.g.:');
  console.log('  node e2e/live/probe.ts --platform facebook --mode fill-only --redact "Rudy,Orre"\n');
}

main().catch((err) => {
  console.error(`\n[login] ${err instanceof Error ? err.message : String(err)}\n`);
  process.exitCode = 1;
});
