import type {
  BootstrapResponse,
  EventState,
  LeaderboardEntry,
  Manager,
  ManagerRosterView,
  MatchView,
  RosterSlotInput,
  SyncEventReport,
} from './types';

async function request<T>(path: string, init?: RequestInit): Promise<T> {
  const res = await fetch(path, {
    headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
    ...init,
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) {
    const msg =
      (Array.isArray(data.errors) && data.errors.length > 0 ? data.errors.join(' ') : data.error) ||
      `HTTP ${res.status}`;
    throw new Error(msg);
  }
  return data as T;
}

export const api = {
  bootstrap: () => request<BootstrapResponse>('/api/bootstrap'),

  leaderboard: (gw: number) =>
    request<{ gameweek: number; entries: LeaderboardEntry[] }>(`/api/leaderboard?gw=${gw}`),

  join: (handle: string, teamName: string) =>
    request<{
      manager: Manager;
      roster: ManagerRosterView;
      event: EventState;
      leaderboard: LeaderboardEntry[];
    }>('/api/managers/join', {
      method: 'POST',
      body: JSON.stringify({ handle, teamName }),
    }),

  getRoster: (managerId: string, gw = 0) =>
    request<ManagerRosterView>(`/api/managers/${encodeURIComponent(managerId)}/roster?gw=${gw}`),

  saveRoster: (managerId: string, teamName: string, slots: RosterSlotInput[]) =>
    request<{
      roster: ManagerRosterView;
      event: EventState;
      leaderboard: LeaderboardEntry[];
    }>(`/api/managers/${encodeURIComponent(managerId)}/roster`, {
      method: 'PUT',
      body: JSON.stringify({ teamName, slots }),
    }),

  setLock: (locked: boolean) =>
    request<EventState>('/api/admin/lock', {
      method: 'POST',
      body: JSON.stringify({ locked }),
    }),

  advanceGW: () =>
    request<{ event: EventState; leaderboard: LeaderboardEntry[] }>('/api/admin/advance-gw', {
      method: 'POST',
      body: '{}',
    }),

  syncVLR: (vlrUrl: string, gameweek: number) =>
    request<{ match: MatchView; event: EventState; leaderboard: LeaderboardEntry[] }>('/api/admin/sync-vlr', {
      method: 'POST',
      body: JSON.stringify({ vlrUrl, gameweek }),
    }),

  syncEvent: (eventId = '') =>
    request<{ report: SyncEventReport; event: EventState; leaderboard: LeaderboardEntry[] }>('/api/admin/sync-event', {
      method: 'POST',
      body: JSON.stringify({ eventId }),
    }),

  rescore: () =>
    request<{ event: EventState; leaderboard: LeaderboardEntry[] }>('/api/admin/rescore', {
      method: 'POST',
      body: '{}',
    }),
};
