import {
  PLATFORM_CREATE_URLS,
  PLATFORM_MANAGE_URLS,
  buildFullDescription,
  type ItemRecord,
  type Platform,
} from '../../shared/types.ts';
import { ADAPTERS, detectPlatformFromUrl } from '../lib/adapters/index.ts';
import type {
  ActiveSession,
  DelistReport,
  ExtensionConfig,
  FillPayload,
  FillReport,
  HubBootstrap,
  SerializedPhoto,
} from '../lib/types.ts';

const CONFIG_KEY = 'curbside_config';
const SESSION_KEY = 'curbside_active_session';

async function getConfig(): Promise<ExtensionConfig | null> {
  const res = await chrome.storage.local.get(CONFIG_KEY);
  const cfg = res[CONFIG_KEY] as ExtensionConfig | undefined;
  if (!cfg?.hubUrl) return null;
  return { hubUrl: cfg.hubUrl.replace(/\/+$/, ''), token: (cfg.token ?? '').trim() };
}

async function saveConfig(cfg: ExtensionConfig): Promise<void> {
  await chrome.storage.local.set({
    [CONFIG_KEY]: { hubUrl: cfg.hubUrl.replace(/\/+$/, ''), token: (cfg.token ?? '').trim() },
  });
}

async function getSession(): Promise<ActiveSession> {
  const res = await chrome.storage.session.get(SESSION_KEY);
  return (res[SESSION_KEY] as ActiveSession | undefined) ?? null;
}

async function setSession(session: ActiveSession): Promise<void> {
  if (!session) {
    await chrome.storage.session.remove(SESSION_KEY);
  } else {
    await chrome.storage.session.set({ [SESSION_KEY]: session });
  }
}

function buildAuthHeaders(cfg: ExtensionConfig, extra?: HeadersInit): Headers {
  const headers = new Headers(extra);
  if (cfg.token) headers.set('Authorization', `Bearer ${cfg.token}`);
  return headers;
}

function isCloudflareAccessGate(res: Response): boolean {
  const contentType = (res.headers.get('content-type') ?? '').toLowerCase();
  if (res.url.includes('cloudflareaccess.com')) return true;
  if (res.redirected && contentType.includes('text/html')) return true;
  return false;
}

async function hubFetch<T>(path: string, init?: RequestInit): Promise<T> {
  const cfg = await getConfig();
  if (!cfg) throw new Error('Connect Curbside to your Hub first.');
  const res = await fetch(`${cfg.hubUrl}${path}`, {
    ...init,
    credentials: 'include',
    headers: buildAuthHeaders(cfg, init?.headers),
  });
  if (isCloudflareAccessGate(res)) {
    throw new Error(`Please open ${cfg.hubUrl} in Chrome and sign in with Google first, then click Refresh.`);
  }
  const contentType = (res.headers.get('content-type') ?? '').toLowerCase();
  if (!contentType.includes('application/json')) {
    throw new Error(`Unexpected response from ${cfg.hubUrl} (HTTP ${res.status}). Sign in to Curbside in a tab first if protected by Google Sign-In.`);
  }
  const data = await res.json().catch(() => ({}));
  if (!res.ok) {
    throw new Error((data as { error?: string }).error ?? `Hub error (${res.status})`);
  }
  return data as T;
}

async function arrayBufferToDataUrl(buffer: ArrayBuffer, mimeType: string): Promise<string> {
  const bytes = new Uint8Array(buffer);
  let binary = '';
  const chunk = 0x8000;
  for (let i = 0; i < bytes.length; i += chunk) {
    binary += String.fromCharCode(...bytes.subarray(i, i + chunk));
  }
  return `data:${mimeType};base64,${btoa(binary)}`;
}

async function fetchPhotosForItem(item: ItemRecord): Promise<SerializedPhoto[]> {
  const cfg = await getConfig();
  if (!cfg) return [];
  const results: SerializedPhoto[] = [];
  // Fetch sequentially in the background worker (bypasses Chrome LNA + page CSP).
  for (let i = 0; i < item.photos.length; i += 1) {
    const photo = item.photos[i];
    const res = await fetch(`${cfg.hubUrl}${photo.url}`, {
      credentials: 'include',
      headers: buildAuthHeaders(cfg),
    });
    if (!res.ok || isCloudflareAccessGate(res)) continue;
    const buf = await res.arrayBuffer();
    const dataUrl = await arrayBufferToDataUrl(buf, 'image/jpeg');
    results.push({ name: `photo-${i + 1}.jpg`, dataUrl });
  }
  return results;
}

function isNavigableWebUrl(url?: string | null): url is string {
  if (!url) return false;
  const lower = url.toLowerCase();
  if (
    lower.startsWith('chrome://') ||
    lower.startsWith('chrome-extension://') ||
    lower.startsWith('devtools://') ||
    lower.startsWith('edge://') ||
    lower.startsWith('about:srcdoc')
  ) {
    return false;
  }
  return lower === 'about:blank' || lower.startsWith('http://') || lower.startsWith('https://');
}

async function openOrNavigateTab(tabId: number | null, url: string): Promise<number> {
  if (tabId !== null) {
    try {
      const updated = await chrome.tabs.update(tabId, { url, active: true });
      if (updated?.id) return updated.id;
    } catch {
      // Tab was closed; fall through to an existing navigable tab or new tab.
    }
  }

  let hubOrigin: string | null = null;
  try {
    const cfg = await getConfig();
    if (cfg?.hubUrl) hubOrigin = new URL(cfg.hubUrl).origin;
  } catch {
    hubOrigin = null;
  }
  const isHubTab = (tabUrl?: string | null): boolean => {
    if (!hubOrigin || !tabUrl) return false;
    try {
      return new URL(tabUrl).origin === hubOrigin;
    } catch {
      return false;
    }
  };

  const [active] = await chrome.tabs.query({ active: true, currentWindow: true });
  if (active?.id && isNavigableWebUrl(active.url) && !isHubTab(active.url)) {
    const updated = await chrome.tabs.update(active.id, { url, active: true });
    if (updated?.id) return updated.id;
  }

  const windowTabs = await chrome.tabs.query({ currentWindow: true });
  const reusable =
    windowTabs.find((t) => t.id && t.url === 'about:blank') ??
    windowTabs.find((t) => t.id && t.url && detectPlatformFromUrl(t.url) !== null);
  if (reusable?.id) {
    const updated = await chrome.tabs.update(reusable.id, { url, active: true });
    if (updated?.id) return updated.id;
  }

  const created = await chrome.tabs.create({ url, active: true });
  if (!created.id) throw new Error('Could not open browser tab.');
  return created.id;
}

export default defineBackground(() => {
  chrome.sidePanel?.setPanelBehavior?.({ openPanelOnActionClick: true }).catch(() => {});

  // Watch the active session tab to auto-capture live listing URLs after Dad clicks Post.
  chrome.tabs.onUpdated.addListener(async (tabId, changeInfo, tab) => {
    const url = changeInfo.url ?? tab.url;
    if (!url) return;
    const session = await getSession();
    if (!session || session.mode !== 'post' || session.tabId !== tabId) return;
    const platform = session.platforms[session.index];
    if (!platform) return;
    const adapter = ADAPTERS[platform];
    if (!adapter.isLiveListingUrl(url) || session.autoCapturedUrl === url) return;

    try {
      await hubFetch(`/api/items/${session.itemId}/listings/${platform}`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ status: 'live', externalUrl: url }),
      });
      await setSession({ ...session, autoCapturedUrl: url });
      chrome.runtime.sendMessage({ type: 'CURBSIDE_SESSION_UPDATED' }).catch(() => {});
    } catch {
      // Side panel still has manual "I Posted It" fallback.
    }
  });

  chrome.runtime.onMessage.addListener((msg, _sender, sendResponse) => {
    const handle = async (): Promise<unknown> => {
      switch (msg?.type) {
        case 'GET_STATE': {
          const [config, session] = await Promise.all([getConfig(), getSession()]);
          return { ok: true, config, session };
        }
        case 'SAVE_CONFIG': {
          await saveConfig(msg.config as ExtensionConfig);
          const bootstrap = await hubFetch<HubBootstrap>('/api/bootstrap');
          return { ok: true, bootstrap };
        }
        case 'CLEAR_CONFIG': {
          await chrome.storage.local.remove(CONFIG_KEY);
          await setSession(null);
          return { ok: true };
        }
        case 'FETCH_BOOTSTRAP': {
          const bootstrap = await hubFetch<HubBootstrap>('/api/bootstrap');
          return { ok: true, bootstrap };
        }
        case 'START_POST_SESSION': {
          const item = msg.item as ItemRecord;
          const platforms = (msg.platforms as Platform[]).filter((p) => p in ADAPTERS);
          if (platforms.length === 0) throw new Error('No platforms selected.');
          const firstPlatform = platforms[0];
          const tabId = await openOrNavigateTab(null, PLATFORM_CREATE_URLS[firstPlatform]);
          const session: ActiveSession = {
            mode: 'post',
            itemId: item.id,
            platforms,
            index: 0,
            tabId,
            autoCapturedUrl: null,
            lastFill: null,
          };
          await setSession(session);
          return { ok: true, session };
        }
        case 'FILL_CURRENT_TAB': {
          const session = await getSession();
          if (!session || session.mode !== 'post') throw new Error('No active posting session.');
          const platform = session.platforms[session.index];
          const bootstrap = await hubFetch<HubBootstrap>('/api/bootstrap');
          const item = bootstrap.items.find((i) => i.id === session.itemId);
          if (!item) throw new Error('Item no longer exists.');
          const photos = await fetchPhotosForItem(item);
          const payload: FillPayload = {
            platform,
            title: item.title,
            priceDollars: item.isFree ? '0' : String(Math.round(item.priceCents / 100)),
            isFree: item.isFree,
            description: buildFullDescription(item, bootstrap.settings),
            condition: item.condition,
            category: item.category,
            photos,
          };
          const [active] = await chrome.tabs.query({ active: true, currentWindow: true });
          const targetTabId = session.tabId ?? active?.id;
          if (!targetTabId) throw new Error('No active browser tab found.');
          const report = (await chrome.tabs.sendMessage(targetTabId, {
            type: 'CURBSIDE_FILL',
            payload,
          })) as FillReport;
          const updated: ActiveSession = { ...session, tabId: targetTabId, lastFill: report };
          await setSession(updated);
          return { ok: true, report, session: updated };
        }
        case 'COMPLETE_POST_STEP': {
          const session = await getSession();
          if (!session || session.mode !== 'post') return { ok: true, session: null };
          const platform = session.platforms[session.index];
          if (!msg.skip) {
            let capturedUrl = session.autoCapturedUrl;
            if (!capturedUrl && session.tabId) {
              const tab = await chrome.tabs.get(session.tabId).catch(() => null);
              if (tab?.url && ADAPTERS[platform].isLiveListingUrl(tab.url)) {
                capturedUrl = tab.url;
              }
            }
            await hubFetch(`/api/items/${session.itemId}/listings/${platform}`, {
              method: 'POST',
              headers: { 'Content-Type': 'application/json' },
              body: JSON.stringify({ status: 'live', externalUrl: capturedUrl }),
            });
          }
          const nextIndex = session.index + 1;
          if (nextIndex >= session.platforms.length) {
            await setSession(null);
            return { ok: true, done: true, session: null };
          }
          const nextPlatform = session.platforms[nextIndex];
          const tabId = await openOrNavigateTab(session.tabId, PLATFORM_CREATE_URLS[nextPlatform]);
          const nextSession: ActiveSession = {
            ...session,
            index: nextIndex,
            tabId,
            autoCapturedUrl: null,
            lastFill: null,
          };
          await setSession(nextSession);
          return { ok: true, done: false, session: nextSession };
        }
        case 'START_DELIST_SESSION': {
          const bootstrap = await hubFetch<HubBootstrap>('/api/bootstrap');
          const tasks = bootstrap.items.flatMap((item) =>
            item.listings
              .filter((l) => l.status === 'delist_pending')
              .map((l) => ({
                itemId: item.id,
                itemTitle: item.title || 'Sold Item',
                platform: l.platform,
                externalUrl: l.externalUrl,
              })),
          );
          if (tasks.length === 0) throw new Error('No sold ads waiting to be taken down.');
          const first = tasks[0];
          const targetUrl = first.externalUrl || PLATFORM_MANAGE_URLS[first.platform];
          const tabId = await openOrNavigateTab(null, targetUrl);
          const session: ActiveSession = {
            mode: 'delist',
            tasks,
            index: 0,
            tabId,
            lastHint: null,
          };
          await setSession(session);
          return { ok: true, session };
        }
        case 'HIGHLIGHT_DELIST_TAB': {
          const session = await getSession();
          if (!session || session.mode !== 'delist') throw new Error('No active take-down session.');
          const task = session.tasks[session.index];
          const [active] = await chrome.tabs.query({ active: true, currentWindow: true });
          const targetTabId = session.tabId ?? active?.id;
          if (!targetTabId) throw new Error('No active browser tab found.');
          const report = (await chrome.tabs.sendMessage(targetTabId, {
            type: 'CURBSIDE_HIGHLIGHT_DELIST',
            platform: task.platform,
          })) as DelistReport;
          const updated: ActiveSession = { ...session, tabId: targetTabId, lastHint: report.hint };
          await setSession(updated);
          return { ok: true, report, session: updated };
        }
        case 'COMPLETE_DELIST_STEP': {
          const session = await getSession();
          if (!session || session.mode !== 'delist') return { ok: true, session: null };
          const task = session.tasks[session.index];
          if (!msg.skip) {
            await hubFetch(`/api/items/${task.itemId}/listings/${task.platform}/close`, {
              method: 'POST',
            });
          }
          const nextIndex = session.index + 1;
          if (nextIndex >= session.tasks.length) {
            await setSession(null);
            return { ok: true, done: true, session: null };
          }
          const nextTask = session.tasks[nextIndex];
          const targetUrl = nextTask.externalUrl || PLATFORM_MANAGE_URLS[nextTask.platform];
          const tabId = await openOrNavigateTab(session.tabId, targetUrl);
          const nextSession: ActiveSession = {
            ...session,
            index: nextIndex,
            tabId,
            lastHint: null,
          };
          await setSession(nextSession);
          return { ok: true, done: false, session: nextSession };
        }
        case 'CANCEL_SESSION': {
          await setSession(null);
          return { ok: true };
        }
        case 'COLLECT_DIAGNOSTIC': {
          const session = await getSession();
          const [active] = await chrome.tabs.query({ active: true, currentWindow: true });
          const targetTabId =
            session?.tabId ??
            (active?.id && isNavigableWebUrl(active.url) ? active.id : undefined);
          if (!targetTabId) throw new Error('No active tab found.');
          const diagnostic = (await chrome.tabs.sendMessage(targetTabId, {
            type: 'CURBSIDE_DIAGNOSTIC',
          })) as string;
          return { ok: true, diagnostic };
        }
        default:
          return { ok: false, error: 'Unknown action.' };
      }
    };

    handle()
      .then((res) => sendResponse(res))
      .catch((err) =>
        sendResponse({ ok: false, error: err instanceof Error ? err.message : String(err) }),
      );
    return true;
  });
});
