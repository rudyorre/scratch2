import type {
  CurbsideSettings,
  ItemCategory,
  ItemCondition,
  ItemRecord,
  Platform,
  ScoreboardStats,
} from '../../shared/types.ts';

export interface AuthStatus {
  needsSetup: boolean;
  authenticated: boolean;
  username: string | null;
  authProvider?: 'local' | 'cloudflare' | 'token';
}

export interface BootstrapPayload {
  username: string;
  items: ItemRecord[];
  settings: CurbsideSettings;
  scoreboard: ScoreboardStats;
}

export interface ApiTokenInfo {
  id: string;
  label: string;
  createdAt: string;
  revokedAt: string | null;
}

async function request<T>(url: string, init?: RequestInit): Promise<T> {
  const res = await fetch(url, {
    credentials: 'include',
    ...init,
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) {
    throw new Error((data as { error?: string }).error ?? `Request failed (${res.status})`);
  }
  return data as T;
}

export const api = {
  authStatus: () => request<AuthStatus>('/api/auth/status'),
  setup: (username: string, password: string) =>
    request<{ ok: true; username: string }>('/api/auth/setup', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ username, password }),
    }),
  login: (username: string, password: string) =>
    request<{ ok: true; username: string }>('/api/auth/login', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ username, password }),
    }),
  logout: () => request<{ ok: true }>('/api/auth/logout', { method: 'POST' }),
  bootstrap: () => request<BootstrapPayload>('/api/bootstrap'),
  getItem: (id: string) => request<{ item: ItemRecord }>(`/api/items/${id}`),
  createItem: (body: {
    title?: string;
    description?: string;
    condition?: ItemCondition;
    category?: ItemCategory;
    priceCents?: number;
    isFree?: boolean;
    targetPlatforms?: Platform[];
  }) =>
    request<{ item: ItemRecord; scoreboard: ScoreboardStats }>('/api/items', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    }),
  updateItem: (
    id: string,
    body: {
      title?: string;
      description?: string;
      condition?: ItemCondition;
      category?: ItemCategory;
      priceCents?: number;
      isFree?: boolean;
      targetPlatforms?: Platform[];
    },
  ) =>
    request<{ item: ItemRecord; scoreboard: ScoreboardStats }>(`/api/items/${id}`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    }),
  deleteItem: (id: string) =>
    request<{ ok: true; scoreboard: ScoreboardStats }>(`/api/items/${id}`, { method: 'DELETE' }),
  uploadPhotos: (itemId: string, files: FileList | File[]) => {
    const fd = new FormData();
    for (const file of Array.from(files)) fd.append('photos', file);
    return request<{ item: ItemRecord }>(`/api/items/${itemId}/photos`, {
      method: 'POST',
      body: fd,
    });
  },
  deletePhoto: (photoId: string) => request<{ ok: true }>(`/api/photos/${photoId}`, { method: 'DELETE' }),
  markSold: (
    id: string,
    body: { soldPriceCents?: number; soldPlatform?: string | null; alreadyClosedOnSoldPlatform?: boolean },
  ) =>
    request<{ item: ItemRecord; scoreboard: ScoreboardStats }>(`/api/items/${id}/sold`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    }),
  undoSold: (id: string) =>
    request<{ item: ItemRecord; scoreboard: ScoreboardStats }>(`/api/items/${id}/undo-sold`, {
      method: 'POST',
    }),
  markDonated: (id: string) =>
    request<{ item: ItemRecord; scoreboard: ScoreboardStats }>(`/api/items/${id}/donated`, {
      method: 'POST',
    }),
  dropPrice: (id: string, amountCents?: number) =>
    request<{ item: ItemRecord; scoreboard: ScoreboardStats }>(`/api/items/${id}/drop-price`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ amountCents }),
    }),
  makeFree: (id: string) =>
    request<{ item: ItemRecord; scoreboard: ScoreboardStats }>(`/api/items/${id}/make-free`, {
      method: 'POST',
    }),
  markListingLive: (id: string, platform: Platform, externalUrl?: string) =>
    request<{ item: ItemRecord; scoreboard: ScoreboardStats }>(`/api/items/${id}/listings/${platform}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ status: 'live', externalUrl: externalUrl || null }),
    }),
  closeListing: (id: string, platform: Platform) =>
    request<{ item: ItemRecord; scoreboard: ScoreboardStats }>(
      `/api/items/${id}/listings/${platform}/close`,
      { method: 'POST' },
    ),
  updateSettings: (patch: Partial<CurbsideSettings>) =>
    request<{ settings: CurbsideSettings }>('/api/settings', {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(patch),
    }),
  createMagicLink: (nextPath?: string) =>
    request<{ path: string; expiresAt: string }>('/api/auth/magic-link', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ nextPath }),
    }),
  listTokens: () => request<{ tokens: ApiTokenInfo[] }>('/api/auth/tokens'),
  createToken: (label: string) =>
    request<{ id: string; label: string; token: string; createdAt: string }>('/api/auth/tokens', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ label }),
    }),
  revokeToken: (id: string) => request<{ ok: true }>(`/api/auth/tokens/${id}`, { method: 'DELETE' }),
};
