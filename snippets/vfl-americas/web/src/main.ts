import './style.css';
import { api } from './api';
import {
  autoFillSquad,
  emptyDraftSlots,
  simulateMatchScore,
  validateDraft,
  type DraftSlot,
} from './scoring';
import type {
  EventState,
  LeaderboardEntry,
  Manager,
  ManagerRosterView,
  MatchView,
  PlayerView,
  Role,
  Team,
} from './types';

type Tab = 'leaderboard' | 'squad' | 'scouting' | 'fixtures' | 'rules';

const HANDLE_STORAGE_KEY = 'valf_americas_handle';

interface AppState {
  loading: boolean;
  offline: boolean;
  tab: Tab;
  event: EventState | null;
  teams: Team[];
  players: PlayerView[];
  playersById: Map<string, PlayerView>;
  matches: MatchView[];
  managers: Manager[];

  // Leaderboard state
  lbGw: number; // 0 = Overall, 1..N = specific GW
  leaderboard: LeaderboardEntry[];

  // Active manager (handle-only, no SSO)
  activeHandle: string;
  activeRoster: ManagerRosterView | null;
  draftTeamName: string;
  draftSlots: DraftSlot[];
  draftDirty: boolean;

  // Filters & UI modals
  pickerSlotIdx: number | null;
  pickerSearch: string;
  pickerTeam: string;
  pickerSort: 'price' | 'total' | 'rating' | 'acs';

  scoutSearch: string;
  scoutRole: '' | Role;
  scoutTeam: string;
  scoutSort: 'rating' | 'acs' | 'price' | 'total' | 'gw' | 'value';
  selectedPlayerId: string | null;

  fixtureGw: number;
  expandedMatchId: string | null;
  showAdmin: boolean;
  syncingEvent: boolean;

  inspectRoster: ManagerRosterView | null;
  showHandleModal: boolean;

  // Interactive scoring simulator state
  simKills: string;
  simK4: number;
  simK5: number;
  simMaps: string;
  simRating: number;
  simRank: number;
  simIgl: boolean;

  toast: { text: string; kind: 'ok' | 'err' } | null;
}

const state: AppState = {
  loading: true,
  offline: !navigator.onLine,
  tab: 'leaderboard',
  event: null,
  teams: [],
  players: [],
  playersById: new Map(),
  matches: [],
  managers: [],
  lbGw: 0,
  leaderboard: [],
  activeHandle: localStorage.getItem(HANDLE_STORAGE_KEY) || '',
  activeRoster: null,
  draftTeamName: '',
  draftSlots: emptyDraftSlots(),
  draftDirty: false,
  pickerSlotIdx: null,
  pickerSearch: '',
  pickerTeam: '',
  pickerSort: 'rating',
  scoutSearch: '',
  scoutRole: '',
  scoutTeam: '',
  scoutSort: 'rating',
  selectedPlayerId: null,
  fixtureGw: 1,
  expandedMatchId: null,
  showAdmin: false,
  syncingEvent: false,
  inspectRoster: null,
  showHandleModal: false,
  simKills: '19, 16',
  simK4: 1,
  simK5: 1,
  simMaps: '13-1, 13-7',
  simRating: 1.56,
  simRank: 1,
  simIgl: false,
  toast: null,
};

let toastTimer: number | undefined;
function showToast(text: string, kind: 'ok' | 'err' = 'ok') {
  state.toast = { text, kind };
  render();
  clearTimeout(toastTimer);
  toastTimer = window.setTimeout(() => {
    state.toast = null;
    render();
  }, 3600);
}

function esc(s: string | number | null | undefined): string {
  return String(s ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function roleLabel(role: string): string {
  return role.charAt(0).toUpperCase() + role.slice(1);
}

function fmtDate(ts: number): string {
  if (!ts) return 'TBA';
  const d = new Date(ts * 1000);
  return d.toLocaleDateString(undefined, { month: 'short', day: 'numeric' });
}

function fmtSynced(ts: number): string {
  if (!ts) return 'never';
  const mins = Math.max(0, Math.round((Date.now() / 1000 - ts) / 60));
  if (mins < 1) return 'just now';
  if (mins < 60) return `${mins}m ago`;
  const hrs = Math.round(mins / 60);
  return `${hrs}h ago`;
}

async function runSyncEvent(eventId = '') {
  if (state.syncingEvent) return;
  state.syncingEvent = true;
  render();
  showToast('Syncing teams, rosters & matches live from vlr.gg...', 'ok');
  try {
    const res = await api.syncEvent(eventId);
    const r = res.report;
    showToast(
      `Synced ${r.eventName}: ${r.teamsSynced} teams, ${r.playersSynced} players, ${r.matchesSynced} matches (${r.matchesScored} newly scored).`,
      'ok'
    );
    await loadBootstrap();
  } catch (err) {
    showToast(`VLR sync failed: ${(err as Error).message}`, 'err');
  } finally {
    state.syncingEvent = false;
    render();
  }
}

function syncDraftFromRoster(rv: ManagerRosterView | null) {
  const slots = emptyDraftSlots();
  if (rv) {
    state.draftTeamName = rv.manager.teamName;
    const wildcards = rv.slots.filter((s) => s.slotType === 'wildcard');
    let wcIdx = 0;
    for (const s of rv.slots) {
      if (s.slotType === 'wildcard') {
        const target = slots[4 + wcIdx];
        if (target) {
          target.playerId = s.playerId;
          target.isIgl = s.isIgl;
        }
        wcIdx++;
      } else {
        const target = slots.find((x) => x.slotType === s.slotType && !x.playerId);
        if (target) {
          target.playerId = s.playerId;
          target.isIgl = s.isIgl;
        }
      }
    }
    void wildcards;
  } else {
    state.draftTeamName = state.activeHandle ? `${state.activeHandle}'s Squad` : '';
  }
  state.draftSlots = slots;
  state.draftDirty = false;
}

async function loadBootstrap() {
  try {
    const boot = await api.bootstrap();
    state.event = boot.event;
    state.teams = boot.teams;
    state.players = boot.players;
    state.playersById = new Map(boot.players.map((p) => [p.id, p]));
    state.matches = boot.matches;
    state.managers = boot.managers;
    state.leaderboard = boot.leaderboard;
    state.fixtureGw = boot.event.currentGameweek;
    state.loading = false;

    if (state.activeHandle) {
      try {
        const rv = await api.getRoster(state.activeHandle, 0);
        state.activeRoster = rv;
        state.activeHandle = rv.manager.handle;
        syncDraftFromRoster(rv);
      } catch {
        // Saved handle no longer in DB (e.g. fresh DB): clear silently
        state.activeRoster = null;
      }
    }
    render();
  } catch (err) {
    state.loading = false;
    showToast(`Failed to load league: ${(err as Error).message}`, 'err');
    render();
  }
}

async function joinOrSwitch(handle: string, teamName: string) {
  const clean = handle.trim();
  if (!clean) {
    showToast('Enter a handle to join.', 'err');
    return;
  }
  try {
    const res = await api.join(clean, teamName.trim());
    state.activeHandle = res.manager.handle;
    localStorage.setItem(HANDLE_STORAGE_KEY, res.manager.handle);
    state.activeRoster = res.roster;
    state.event = res.event;
    state.leaderboard = res.leaderboard;
    if (!state.managers.some((m) => m.id === res.manager.id)) {
      state.managers = [...state.managers, res.manager];
    } else {
      state.managers = state.managers.map((m) => (m.id === res.manager.id ? res.manager : m));
    }
    syncDraftFromRoster(res.roster);
    state.showHandleModal = false;
    showToast(`Signed in as ${res.manager.handle}`, 'ok');
    render();
  } catch (err) {
    showToast((err as Error).message, 'err');
  }
}

async function saveDraftSquad() {
  if (!state.activeRoster || !state.event) return;
  const filled = state.draftSlots.filter((s) => s.playerId !== null);
  try {
    const res = await api.saveRoster(
      state.activeRoster.manager.id,
      state.draftTeamName.trim() || state.activeRoster.manager.teamName,
      filled.map((s) => ({
        playerId: s.playerId!,
        slotType: s.slotType,
        isIgl: s.isIgl,
      }))
    );
    state.activeRoster = res.roster;
    state.event = res.event;
    if (state.lbGw === 0) {
      state.leaderboard = res.leaderboard;
    } else {
      const lb = await api.leaderboard(state.lbGw);
      state.leaderboard = lb.entries;
    }
    syncDraftFromRoster(res.roster);
    showToast(`Squad saved for GW${res.roster.gameweek}! Leaderboard updated.`, 'ok');
    render();
  } catch (err) {
    showToast((err as Error).message, 'err');
  }
}

async function switchLeaderboardGW(gw: number) {
  state.lbGw = gw;
  render();
  try {
    const res = await api.leaderboard(gw);
    state.leaderboard = res.entries;
    render();
  } catch (err) {
    showToast((err as Error).message, 'err');
  }
}

async function inspectManager(managerId: string) {
  try {
    const gw = state.lbGw > 0 ? state.lbGw : state.event?.currentGameweek ?? 1;
    state.inspectRoster = await api.getRoster(managerId, gw);
    render();
  } catch (err) {
    showToast((err as Error).message, 'err');
  }
}

// ---------- Views ----------

function renderTopbar(): string {
  const ev = state.event;
  const tabs: Array<[Tab, string]> = [
    ['leaderboard', 'Leaderboard'],
    ['squad', 'My Squad'],
    ['scouting', 'Scouting'],
    ['fixtures', 'Fixtures'],
    ['rules', 'Rules'],
  ];
  return `
    <header class="topbar">
      <div class="topbar-inner">
        <div class="brand">
          <div class="brand-mark">VF</div>
          <div>
            <div class="brand-title">VALF // AMERICAS</div>
            <div class="brand-sub">${
              ev
                ? `${esc(ev.eventName)} · GW${ev.currentGameweek} ${ev.isLocked ? '🔒 LOCKED' : '● OPEN'}`
                : 'VCT Americas Fantasy'
            }${state.offline ? ' · OFFLINE' : ''}</div>
          </div>
        </div>
        <nav class="desktop-nav" aria-label="Primary">
          ${tabs
            .map(
              ([id, label]) =>
                `<button class="nav-btn ${state.tab === id ? 'active' : ''}" data-tab="${id}">${label}</button>`
            )
            .join('')}
        </nav>
        <button class="handle-pill" data-action="open-handle">
          <span class="handle-dot ${state.activeRoster ? '' : 'guest'}"></span>
          <span>${state.activeRoster ? esc(state.activeRoster.manager.handle) : 'Join / Handle'}</span>
        </button>
      </div>
    </header>
  `;
}

function renderMobileNav(): string {
  const items: Array<[Tab, string, string]> = [
    ['leaderboard', '🏆', 'Ranks'],
    ['squad', '⚡', 'Squad'],
    ['scouting', '📊', 'Stats'],
    ['fixtures', '🗓', 'Matches'],
    ['rules', '📐', 'Rules'],
  ];
  return `
    <nav class="mobile-nav" aria-label="Mobile navigation">
      ${items
        .map(
          ([id, ico, label]) => `
        <button class="${state.tab === id ? 'active' : ''}" data-tab="${id}">
          <span class="ico">${ico}</span>
          <span>${label}</span>
        </button>`
        )
        .join('')}
    </nav>
  `;
}

function renderReadinessBanner(): string {
  const ev = state.event;
  if (!ev) return '';
  const minM = ev.rules.minLeagueManagers;
  const count = ev.validSquadCount;
  const pips = Array.from({ length: minM }, (_, i) => {
    const cls = i < count ? (ev.leagueReady ? 'pip ready' : 'pip filled') : 'pip';
    return `<span class="${cls}"></span>`;
  }).join('');

  return `
    <div class="readiness-bar">
      <div class="row">
        <span class="badge ${ev.leagueReady ? 'badge-green' : 'badge-amber'}">
          ${ev.leagueReady ? 'LEAGUE LIVE' : `NEED ${Math.max(0, minM - count)} MORE`}
        </span>
        <span class="small">
          <strong class="num">${count}</strong> / ${minM} min managers with valid 6-player squads
          ${count > minM ? `<span class="muted">(+${count - minM} extra joined)</span>` : ''}
        </span>
      </div>
      <div class="row">
        <div class="pips" title="${count}/${minM} minimum managers">${pips}</div>
        ${
          !state.activeRoster
            ? `<button class="btn btn-primary btn-sm" data-action="go-join">Join League</button>`
            : ''
        }
      </div>
    </div>
  `;
}

function renderLeaderboardView(): string {
  const ev = state.event;
  if (!ev) return '';
  const gwTabs = [
    `<button class="tab ${state.lbGw === 0 ? 'active' : ''}" data-lbgw="0">Overall</button>`,
    ...Array.from({ length: ev.currentGameweek }, (_, i) => {
      const gw = i + 1;
      return `<button class="tab ${state.lbGw === gw ? 'active' : ''}" data-lbgw="${gw}">GW ${gw}</button>`;
    }),
  ].join('');

  const rows =
    state.leaderboard.length === 0
      ? `<tr><td colspan="6" style="text-align:center;padding:32px" class="muted">
           No managers yet — tap <strong>Join League</strong> above to draft your 6-player Americas squad!
         </td></tr>`
      : state.leaderboard
          .map((e) => {
            const rankCls = e.rank <= 3 ? `rank-${e.rank}` : '';
            const deltaHtml =
              e.prevRank === 0
                ? `<span class="delta-flat">—</span>`
                : e.rankDelta > 0
                  ? `<span class="delta-up">▲${e.rankDelta}</span>`
                  : e.rankDelta < 0
                    ? `<span class="delta-down">▼${Math.abs(e.rankDelta)}</span>`
                    : `<span class="delta-flat">•</span>`;
            const isMe = state.activeRoster?.manager.id === e.managerId;
            return `
              <tr class="clickable ${isMe ? 'me-row' : ''}" data-inspect="${esc(e.managerId)}">
                <td><span class="rank-num ${rankCls}">${e.rank}</span></td>
                <td>${deltaHtml}</td>
                <td>
                  <div style="font-weight:700">${esc(e.handle)}${isMe ? ' <span class="badge badge-red">YOU</span>' : ''}</div>
                  <div class="small muted">${esc(e.teamName)}${!e.hasSquad ? ' · <em>drafting</em>' : ''}</div>
                </td>
                <td class="hide-sm">
                  ${e.iglPlayerName ? `<span class="badge badge-amber">★ ${esc(e.iglPlayerName)} 2×</span>` : '<span class="muted small">—</span>'}
                </td>
                <td class="num" style="font-weight:700">${e.gwPoints}</td>
                <td class="num" style="font-weight:800;font-size:16px;color:${state.lbGw === 0 ? '#fff' : 'var(--text-muted)'}">${e.totalPoints}</td>
              </tr>
            `;
          })
          .join('');

  return `
    ${renderReadinessBanner()}
    <div class="section-head">
      <div>
        <h1>Americas Standings</h1>
        <div class="small muted">Persisted rankings · click any manager to inspect their 6-player squad</div>
      </div>
      <div class="tabs">${gwTabs}</div>
    </div>
    <div class="table-wrap">
      <table>
        <thead>
          <tr>
            <th style="width:52px">#</th>
            <th style="width:46px">Δ</th>
            <th>Manager / Squad</th>
            <th class="hide-sm">IGL (2×)</th>
            <th>GW${state.lbGw > 0 ? state.lbGw : ev.currentGameweek}</th>
            <th>Total</th>
          </tr>
        </thead>
        <tbody>${rows}</tbody>
      </table>
    </div>
  `;
}

function renderSquadView(): string {
  const ev = state.event;
  if (!ev) return '';

  if (!state.activeRoster) {
    const quickChips =
      state.managers.length > 0
        ? `<div style="margin-top:14px">
             <div class="small muted" style="margin-bottom:6px">Or jump back into an existing handle:</div>
             <div class="row">
               ${state.managers
                 .map(
                   (m) =>
                     `<button class="btn btn-sm" data-quick-handle="${esc(m.handle)}">${esc(m.handle)}</button>`
                 )
                 .join('')}
             </div>
           </div>`
        : '';

    return `
      ${renderReadinessBanner()}
      <div class="card card-accent" style="max-width:520px;margin:24px auto">
        <h1 style="margin-bottom:6px">Pick a Handle & Draft</h1>
        <p class="muted small" style="margin:0 0 16px">
          No SSO, no passwords, no email. Just enter your handle to join the VCT Americas league and persist your squad & rankings.
        </p>
        <form id="inline-join-form" class="stack">
          <label class="stack" style="gap:5px">
            <span class="small muted">Handle</span>
            <input class="input" name="handle" placeholder="e.g. rudy" maxlength="24" required autocomplete="nickname" />
          </label>
          <label class="stack" style="gap:5px">
            <span class="small muted">Squad Name (optional)</span>
            <input class="input" name="teamName" placeholder="e.g. SEN Diff" maxlength="32" />
          </label>
          <button class="btn btn-primary" type="submit">Enter League →</button>
        </form>
        ${quickChips}
      </div>
    `;
  }

  const rv = state.activeRoster;
  const check = validateDraft(
    state.draftSlots,
    state.playersById,
    ev.rules,
    rv.baselineIds,
    rv.unlimitedTransfers
  );
  const rem = Math.round((ev.rules.maxBudget - check.totalCost) * 10) / 10;
  const pct = Math.min(100, (check.totalCost / ev.rules.maxBudget) * 100);
  const meterCls = rem < 0 ? 'over' : rem < 4 ? 'warn' : '';

  const iglSlot = state.draftSlots.find((s) => s.isIgl && s.playerId);
  const iglPlayer = iglSlot?.playerId ? state.playersById.get(iglSlot.playerId) : null;

  const estGW = state.draftSlots.reduce((acc, sl) => {
    if (!sl.playerId) return acc;
    const p = state.playersById.get(sl.playerId);
    if (!p) return acc;
    return acc + (sl.isIgl ? p.currentGwPoints * 2 : p.currentGwPoints);
  }, 0);

  const slotsHtml = state.draftSlots
    .map((sl, idx) => {
      const p = sl.playerId ? state.playersById.get(sl.playerId) : null;
      if (!p) {
        return `
          <div class="slot-card empty">
            <div class="slot-head">
              <span class="badge role-${sl.slotType}">${esc(sl.label)}</span>
              <span class="small muted">Empty</span>
            </div>
            <div class="muted small" style="padding:14px 0">
              ${sl.slotType === 'wildcard' ? 'Any Americas role' : `Pick 1 VCT Americas ${roleLabel(sl.slotType)}`}
            </div>
            <div class="slot-actions">
              <button class="btn btn-primary btn-sm" style="flex:1" data-pick-slot="${idx}" ${ev.isLocked ? 'disabled' : ''}>+ Select Player</button>
            </div>
          </div>
        `;
      }
      const gwPts = sl.isIgl ? p.currentGwPoints * 2 : p.currentGwPoints;
      return `
        <div class="slot-card ${sl.isIgl ? 'is-igl' : ''}">
          <div class="slot-head">
            <span class="badge role-${sl.slotType}">${esc(sl.label)}</span>
            <span class="num badge badge-neutral">${p.price.toFixed(1)} VP</span>
          </div>
          <div>
            <div class="row" style="justify-content:space-between">
              <div class="slot-player-name">${esc(p.name)}</div>
              <span class="badge badge-neutral">${esc(p.teamShort)}</span>
            </div>
            <div class="row small muted" style="margin-top:4px;justify-content:space-between">
              <span>${roleLabel(p.role)} · Rtg <strong class="num">${p.recentRating.toFixed(2)}</strong></span>
              <span>GW${ev.currentGameweek}: <strong class="num" style="color:${sl.isIgl ? 'var(--amber)' : 'var(--text)'}">${gwPts}${sl.isIgl ? ' (2×)' : ''}</strong></span>
            </div>
          </div>
          <div class="slot-actions">
            <button class="btn btn-sm ${sl.isIgl ? 'btn-primary' : ''}" data-set-igl="${idx}" ${ev.isLocked ? 'disabled' : ''} title="IGL scores 2× points (positive and negative)">
              ${sl.isIgl ? '★ IGL 2×' : '☆ Set IGL'}
            </button>
            <button class="btn btn-sm" style="flex:1" data-pick-slot="${idx}" ${ev.isLocked ? 'disabled' : ''}>Swap</button>
            <button class="btn btn-sm btn-ghost" data-clear-slot="${idx}" ${ev.isLocked ? 'disabled' : ''} title="Remove">✕</button>
          </div>
        </div>
      `;
    })
    .join('');

  return `
    ${renderReadinessBanner()}
    <div class="section-head">
      <div class="row">
        <h1>${esc(rv.manager.handle)}'s Squad</h1>
        <span class="badge ${ev.isLocked ? 'badge-red' : 'badge-green'}">GW${ev.currentGameweek} ${ev.isLocked ? 'LOCKED' : 'OPEN'}</span>
      </div>
      <div class="row">
        <input class="input" id="squad-name-input" value="${esc(state.draftTeamName)}" placeholder="Squad name" maxlength="32" style="width:170px" ${ev.isLocked ? 'disabled' : ''} />
        <button class="btn btn-sm" data-action="autofill" ${ev.isLocked ? 'disabled' : ''}>Auto-Fill</button>
        <button class="btn btn-primary btn-sm" data-action="save-squad" ${ev.isLocked || check.errors.length > 0 ? 'disabled' : ''}>
          Save Squad
        </button>
      </div>
    </div>

    <div class="hud-grid">
      <div class="hud-box">
        <div class="hud-label">Budget (${ev.rules.maxBudget} VP Cap)</div>
        <div class="hud-value" style="color:${rem < 0 ? 'var(--red)' : 'var(--text)'}">
          ${check.totalCost.toFixed(1)} <span class="small muted">/ ${ev.rules.maxBudget}</span>
        </div>
        <div class="meter"><div class="meter-fill ${meterCls}" style="width:${pct}%"></div></div>
      </div>
      <div class="hud-box">
        <div class="hud-label">Transfers (GW${ev.currentGameweek})</div>
        <div class="hud-value">${rv.unlimitedTransfers ? '∞' : `${check.transfersUsed}/${rv.transfersAllowed}`}</div>
        <div class="small muted">${rv.unlimitedTransfers ? 'Free initial draft' : 'Max 3 free / GW'}</div>
      </div>
      <div class="hud-box">
        <div class="hud-label">IGL Captain (2×)</div>
        <div class="hud-value" style="font-size:17px;color:${iglPlayer ? 'var(--amber)' : 'var(--text-dim)'}">
          ${iglPlayer ? `★ ${esc(iglPlayer.name)}` : 'Unassigned'}
        </div>
        <div class="small muted">Doubles + and − pts</div>
      </div>
      <div class="hud-box">
        <div class="hud-label">GW${ev.currentGameweek} Points</div>
        <div class="hud-value" style="color:var(--green)">${estGW}</div>
        <div class="small muted">Season total: <span class="num">${rv.totalPoints}</span></div>
      </div>
    </div>

    ${
      check.errors.length > 0
        ? `<div class="alert-list">${check.errors.map((e) => `<div>• ${esc(e)}</div>`).join('')}</div>`
        : ''
    }

    <div class="slots-grid">${slotsHtml}</div>
  `;
}

function renderScoutingView(): string {
  const teamsWithPlayers = new Set(state.players.map((p) => p.teamId));
  const tbaTeams = state.teams.filter((t) => !teamsWithPlayers.has(t.id));

  const filtered = state.players
    .filter((p) => {
      if (state.scoutRole && p.role !== state.scoutRole) return false;
      if (state.scoutTeam && p.teamId !== state.scoutTeam) return false;
      if (state.scoutSearch) {
        const q = state.scoutSearch.toLowerCase();
        if (
          !p.name.toLowerCase().includes(q) &&
          !p.teamShort.toLowerCase().includes(q) &&
          !p.teamName.toLowerCase().includes(q) &&
          !p.topAgents.some((a) => a.toLowerCase().includes(q))
        ) {
          return false;
        }
      }
      return true;
    })
    .sort((a, b) => {
      switch (state.scoutSort) {
        case 'gw': return b.currentGwPoints - a.currentGwPoints || b.recentRating - a.recentRating;
        case 'total': return b.totalPoints - a.totalPoints || b.recentRating - a.recentRating;
        case 'price': return b.price - a.price || b.recentRating - a.recentRating;
        case 'acs': return b.recentAcs - a.recentAcs;
        case 'value': return b.analytics.valueRating - a.analytics.valueRating || b.recentRating / b.price - a.recentRating / a.price;
        default: return b.recentRating - a.recentRating || b.recentAcs - a.recentAcs;
      }
    });

  return `
    <div class="section-head">
      <div>
        <h1>VCT Americas Scouting</h1>
        <div class="small muted">
          ${filtered.length} of ${state.players.length} active pros · synced from VLR.gg (${fmtSynced(state.event?.lastSyncedAt || 0)})
        </div>
      </div>
      <div class="row">
        <input class="input" id="scout-search" value="${esc(state.scoutSearch)}" placeholder="Search pro, team, agent..." style="width:180px" />
        <select class="select" id="scout-role">
          <option value="">All Roles</option>
          ${(['duelist', 'initiator', 'controller', 'sentinel'] as Role[])
            .map((r) => `<option value="${r}" ${state.scoutRole === r ? 'selected' : ''}>${roleLabel(r)}</option>`)
            .join('')}
        </select>
        <select class="select" id="scout-team">
          <option value="">All ${state.teams.length} Teams</option>
          ${state.teams
            .map((t) => `<option value="${esc(t.id)}" ${state.scoutTeam === t.id ? 'selected' : ''}>${esc(t.shortName)} — ${esc(t.name)}</option>`)
            .join('')}
        </select>
        <select class="select" id="scout-sort">
          <option value="rating" ${state.scoutSort === 'rating' ? 'selected' : ''}>Sort: VLR Rating</option>
          <option value="acs" ${state.scoutSort === 'acs' ? 'selected' : ''}>Sort: Recent ACS</option>
          <option value="price" ${state.scoutSort === 'price' ? 'selected' : ''}>Sort: Price (VP)</option>
          <option value="total" ${state.scoutSort === 'total' ? 'selected' : ''}>Sort: Event Pts</option>
          <option value="gw" ${state.scoutSort === 'gw' ? 'selected' : ''}>Sort: GW Pts</option>
          <option value="value" ${state.scoutSort === 'value' ? 'selected' : ''}>Sort: Value</option>
        </select>
      </div>
    </div>

    ${
      tbaTeams.length > 0
        ? `<div class="readiness-bar" style="margin-bottom:14px">
             <span class="small muted">
               Roster TBA on VLR.gg for: <strong>${tbaTeams.map((t) => esc(t.name)).join(', ')}</strong>
             </span>
             <button class="btn btn-sm" data-action="sync-event" ${state.syncingEvent ? 'disabled' : ''}>
               ${state.syncingEvent ? 'Syncing VLR.gg...' : '↻ Sync Rosters from VLR.gg'}
             </button>
           </div>`
        : ''
    }

    <div class="table-wrap">
      <table>
        <thead>
          <tr>
            <th>Player</th>
            <th>Role</th>
            <th>VP</th>
            <th>VLR Rtg</th>
            <th class="hide-sm">ACS</th>
            <th class="hide-sm">KPR</th>
            <th class="hide-sm">Agents</th>
            <th>GW</th>
            <th>Tot</th>
          </tr>
        </thead>
        <tbody>
          ${filtered
            .map(
              (p) => `
            <tr class="clickable" data-player-card="${esc(p.id)}">
              <td>
                <div style="font-weight:700">${esc(p.name)}</div>
                <div class="small muted">${esc(p.teamShort)}</div>
              </td>
              <td><span class="badge role-${p.role}">${roleLabel(p.role).slice(0, 4)}</span></td>
              <td class="num">${p.price.toFixed(1)}</td>
              <td class="num" style="font-weight:700;color:${p.recentRating >= 1.1 ? 'var(--green)' : 'var(--text)'}">${p.recentRating.toFixed(2)}</td>
              <td class="num hide-sm">${Math.round(p.recentAcs)}</td>
              <td class="num hide-sm muted">${p.recentKpr.toFixed(2)}</td>
              <td class="hide-sm small muted">${esc(p.topAgents.slice(0, 2).join(', ') || '—')}</td>
              <td class="num">${p.currentGwPoints}</td>
              <td class="num" style="font-weight:800">${p.totalPoints}</td>
            </tr>`
            )
            .join('')}
        </tbody>
      </table>
    </div>
  `;
}

function renderFixturesView(): string {
  const ev = state.event;
  if (!ev) return '';
  const gws = Array.from({ length: ev.totalGameweeks }, (_, i) => i + 1);
  const shown = state.matches.filter((m) => m.gameweek === state.fixtureGw);

  return `
    <div class="section-head">
      <div>
        <h1>${esc(ev.eventName)}</h1>
        <div class="small muted">
          Live-synced from <a href="https://www.vlr.gg/event/${esc(ev.vlrEventId)}" target="_blank" rel="noreferrer">vlr.gg/event/${esc(ev.vlrEventId)} ↗</a> · updated ${fmtSynced(ev.lastSyncedAt)}
        </div>
      </div>
      <div class="row">
        <button class="btn btn-primary btn-sm" data-action="sync-event" ${state.syncingEvent ? 'disabled' : ''}>
          ${state.syncingEvent ? 'Syncing VLR.gg...' : '↻ Sync VLR.gg Now'}
        </button>
        <div class="tabs">
          ${gws
            .map(
              (gw) =>
                `<button class="tab ${state.fixtureGw === gw ? 'active' : ''}" data-fixgw="${gw}">GW ${gw}</button>`
            )
            .join('')}
        </div>
      </div>
    </div>

    <div class="match-grid">
      ${
        shown.length === 0
          ? `<div class="card muted">No matches in Gameweek ${state.fixtureGw} yet. Hit Sync VLR.gg Now above!</div>`
          : shown
              .map((m) => {
                const expanded = state.expandedMatchId === m.id;
                const statusBadge = m.isComplete
                  ? '<span class="badge badge-green">FINAL</span>'
                  : `<span class="badge badge-neutral">${fmtDate(m.scheduledAt)}</span>`;
                return `
                  <div class="match-card">
                    <div class="between small muted">
                      <div class="row">
                        ${statusBadge}
                        ${m.seriesLabel ? `<span class="num">${esc(m.seriesLabel)}</span>` : `<span class="num">GW${m.gameweek}</span>`}
                      </div>
                      <a href="${esc(m.vlrUrl)}" target="_blank" rel="noreferrer">VLR.gg ↗</a>
                    </div>
                    <div class="match-vs">
                      <div class="match-team">
                        ${esc(m.team1.shortName)}
                        ${m.team1.name !== m.team1.shortName ? `<div class="small muted" style="font-weight:500">${esc(m.team1.name)}</div>` : ''}
                      </div>
                      <div class="match-score">${m.isComplete ? `${m.team1Score} : ${m.team2Score}` : 'vs'}</div>
                      <div class="match-team right">
                        ${esc(m.team2.shortName)}
                        ${m.team2.name !== m.team2.shortName ? `<div class="small muted" style="font-weight:500">${esc(m.team2.name)}</div>` : ''}
                      </div>
                    </div>
                    ${
                      m.maps.length > 0
                        ? `<div class="map-chips">
                             ${m.maps
                               .map((mp) => `<span class="map-chip">${esc(mp.name)} ${mp.team1Score}-${mp.team2Score}</span>`)
                               .join('')}
                           </div>`
                        : ''
                    }
                    ${
                      m.scores.length > 0
                        ? `<button class="btn btn-sm" style="width:100%" data-toggle-match="${esc(m.id)}">
                             ${expanded ? 'Hide Fantasy Box Score ▲' : `View Fantasy Box Score (${m.scores.length}) ▼`}
                           </button>`
                        : `<div class="small muted" style="text-align:center;padding-top:4px">Auto-scores from VLR.gg once match finishes</div>`
                    }
                    ${
                      expanded
                        ? `<div class="table-wrap" style="margin-top:10px">
                             <table>
                               <thead><tr><th>Player</th><th>K</th><th>M</th><th>B</th><th>Tot</th><th>Rtg</th></tr></thead>
                               <tbody>
                                 ${m.scores
                                   .map(
                                     (s) => `
                                   <tr>
                                     <td>
                                       <strong>${esc(s.playerName)}</strong> <span class="small muted">${esc(s.teamShort)}</span>
                                       ${s.standInName ? `<span class="badge badge-purple">Sub: ${esc(s.standInName)}</span>` : ''}
                                     </td>
                                     <td class="num">${s.killPoints}</td>
                                     <td class="num">${s.mapPoints}</td>
                                     <td class="num" style="color:${s.bonusPoints > 0 ? 'var(--amber)' : 'var(--text-muted)'}">${s.bonusPoints}</td>
                                     <td class="num" style="font-weight:800">${s.totalPoints}</td>
                                     <td class="num small muted">${s.rating.toFixed(2)}${s.ratingRank <= 3 ? ` (#${s.ratingRank})` : ''}</td>
                                   </tr>`
                                   )
                                   .join('')}
                               </tbody>
                             </table>
                           </div>`
                        : ''
                    }
                  </div>
                `;
              })
              .join('')
      }
    </div>

    <div class="card" style="margin-top:20px">
      <div class="between">
        <div>
          <h2>League & Live VLR.gg Sync Controls</h2>
          <div class="small muted">Switch VLR event ID, lock/advance gameweeks, or force-score a specific VCT Americas match URL</div>
        </div>
        <button class="btn btn-sm" data-action="toggle-admin">${state.showAdmin ? 'Hide' : 'Open Controls'}</button>
      </div>
      ${
        state.showAdmin
          ? `<div class="stack" style="margin-top:14px;padding-top:14px;border-top:1px solid var(--border)">
               <div class="row">
                 <button class="btn btn-sm ${ev.isLocked ? 'btn-green' : 'btn-primary'}" data-action="toggle-lock">
                   ${ev.isLocked ? `Unlock GW${ev.currentGameweek}` : `Lock GW${ev.currentGameweek}`}
                 </button>
                 <button class="btn btn-sm" data-action="advance-gw">
                   Advance to GW${ev.currentGameweek + 1} (Carry Rosters + 3 Free Transfers)
                 </button>
                 <button class="btn btn-sm" data-action="rescore">Recompute All Scores</button>
               </div>
               <form id="sync-event-form" class="row">
                 <input class="input num" name="eventId" value="${esc(ev.vlrEventId)}" placeholder="VLR Event ID (e.g. 3178)" style="width:200px" required />
                 <button class="btn btn-primary btn-sm" type="submit" ${state.syncingEvent ? 'disabled' : ''}>Sync Full Event from VLR.gg</button>
               </form>
               <form id="sync-vlr-form" class="row">
                 <input class="input" name="vlrUrl" style="flex:1;min-width:240px" placeholder="https://www.vlr.gg/801942/..." required />
                 <input class="input num" name="gameweek" type="number" min="1" max="20" value="${ev.currentGameweek}" style="width:82px" />
                 <button class="btn btn-sm" type="submit">Sync Single Match URL</button>
               </form>
             </div>`
          : ''
      }
    </div>
  `;
}

function renderRulesView(): string {
  const parsedKills = state.simKills
    .split(',')
    .map((s) => parseInt(s.trim(), 10))
    .filter((n) => !Number.isNaN(n));
  const parsedMaps: Array<[number, number]> = state.simMaps
    .split(',')
    .map((s) => {
      const [a, b] = s.trim().split('-').map((x) => parseInt(x.trim(), 10));
      return !Number.isNaN(a) && !Number.isNaN(b) ? ([a, b] as [number, number]) : null;
    })
    .filter((x): x is [number, number] => x !== null);

  const sim = simulateMatchScore({
    mapKills: parsedKills,
    k4: state.simK4,
    k5: state.simK5,
    mapScores: parsedMaps,
    rating: state.simRating,
    ratingRank: state.simRank,
    isIgl: state.simIgl,
  });

  return `
    <div class="section-head">
      <div>
        <h1>Reverse-Engineered VFL Algorithm</h1>
        <div class="small muted">Extracted with REA (morluto/rea) & verified 100% against VCT Americas VLR.gg matches</div>
      </div>
    </div>

    <div class="grid-2">
      <div class="card stack">
        <h2>Squad Rules (Americas 6-Player)</h2>
        <div class="small muted stack" style="gap:6px">
          <div>• <strong>6 Starters:</strong> 1 Duelist, 1 Initiator, 1 Controller, 1 Sentinel, 2 Wildcards</div>
          <div>• <strong>50 VP Budget Cap</strong> (unspent VP stays banked for future transfers)</div>
          <div>• <strong>Max 2 Players</strong> from the same VCT Americas team</div>
          <div>• <strong>1 IGL (Captain):</strong> scores <strong>2× points</strong> (both positive and negative!)</div>
          <div>• <strong>Transfers:</strong> unlimited for your initial draft; <strong>3 free/GW</strong> after (no rollover)</div>
          <div>• <strong>Gameweek Cap:</strong> only a player's <strong>top 2 match scores</strong> count per GW</div>
          <div>• <strong>League Size:</strong> minimum <strong>6 managers</strong> to go live, unlimited beyond 6</div>
        </div>
      </div>

      <div class="card stack">
        <h2>Scoring Matrix (Exact Formula)</h2>
        <div class="small muted stack" style="gap:6px">
          <div>• <strong>Kills / Map:</strong> 0 kills = <span class="num">-3</span>, 1–4 = <span class="num">-1</span>, 5–9 = <span class="num">0</span>, 10+ = <span class="num">⌊(K-5)/5⌋</span></div>
          <div>• <strong>Multi-Kills:</strong> 4K = <span class="num">+1</span>, 5K = <span class="num">+3</span>, 6K = <span class="num">+5</span>, 7K = <span class="num">+10</span></div>
          <div>• <strong>Map Win:</strong> <span class="num">+1</span> + exclusive margin bonus (<span class="num">13-0: +5</span>, <span class="num">10+: +2</span>, <span class="num">5–9: +1</span>)</div>
          <div>• <strong>Map Loss:</strong> exclusive penalty (<span class="num">0-13: -5</span>, <span class="num">10+ loss: -1</span>)</div>
          <div>• <strong>Series Bonus:</strong> 2–0 = <span class="num">+2</span>, 3–0 = <span class="num">+4</span>, 3–1 = <span class="num">+1</span> (applied once)</div>
          <div>• <strong>VLR Rating Bonus:</strong> #1 = <span class="num">+3</span>, #2 = <span class="num">+2</span>, #3 = <span class="num">+1</span> (ACS tiebreak) + exclusive tier (<span class="num">1.5+: +1</span>, <span class="num">1.75+: +2</span>, <span class="num">2.0+: +3</span>)</div>
        </div>
      </div>
    </div>

    <div class="card card-accent" style="margin-top:14px">
      <h2 style="margin-bottom:10px">Live VFL Point Calculator</h2>
      <div class="grid-2">
        <div class="stack" style="gap:10px">
          <label class="stack" style="gap:4px">
            <span class="small muted">Kills per map (comma-separated)</span>
            <input class="input num" id="sim-kills" value="${esc(state.simKills)}" />
          </label>
          <label class="stack" style="gap:4px">
            <span class="small muted">Map scores from player's team POV (e.g. 13-1, 13-7)</span>
            <input class="input num" id="sim-maps" value="${esc(state.simMaps)}" />
          </label>
          <div class="row">
            <label class="stack" style="gap:4px;flex:1">
              <span class="small muted">4Ks</span>
              <input class="input num" id="sim-k4" type="number" min="0" max="10" value="${state.simK4}" />
            </label>
            <label class="stack" style="gap:4px;flex:1">
              <span class="small muted">5Ks</span>
              <input class="input num" id="sim-k5" type="number" min="0" max="10" value="${state.simK5}" />
            </label>
            <label class="stack" style="gap:4px;flex:1">
              <span class="small muted">VLR Rating</span>
              <input class="input num" id="sim-rating" type="number" step="0.01" min="0" max="3" value="${state.simRating}" />
            </label>
          </div>
          <div class="row">
            <label class="stack" style="gap:4px;flex:1">
              <span class="small muted">Match Rating Rank</span>
              <select class="select" id="sim-rank">
                <option value="1" ${state.simRank === 1 ? 'selected' : ''}>#1 Highest (+3)</option>
                <option value="2" ${state.simRank === 2 ? 'selected' : ''}>#2 Second (+2)</option>
                <option value="3" ${state.simRank === 3 ? 'selected' : ''}>#3 Third (+1)</option>
                <option value="0" ${state.simRank === 0 ? 'selected' : ''}>#4–#10 (+0)</option>
              </select>
            </label>
            <label class="row" style="margin-top:18px;cursor:pointer">
              <input type="checkbox" id="sim-igl" ${state.simIgl ? 'checked' : ''} />
              <span class="small">IGL (2×)</span>
            </label>
          </div>
        </div>

        <div class="card" style="background:var(--bg);display:flex;flex-direction:column;justify-content:center;gap:12px">
          <div class="between"><span class="muted">Kill Points</span><strong class="num" style="font-size:18px">${sim.killPoints}</strong></div>
          <div class="between"><span class="muted">Map & Series Points</span><strong class="num" style="font-size:18px">${sim.mapPoints}</strong></div>
          <div class="between"><span class="muted">VLR Rating Bonus</span><strong class="num" style="font-size:18px;color:var(--amber)">${sim.bonusPoints}</strong></div>
          <div style="border-top:1px solid var(--border);padding-top:10px" class="between">
            <strong>Match Total ${state.simIgl ? '(with IGL 2×)' : ''}</strong>
            <strong class="num" style="font-size:28px;color:var(--green)">${sim.finalWithIgl}</strong>
          </div>
        </div>
      </div>
    </div>
  `;
}

// ---------- Modals ----------

function renderHandleModal(): string {
  if (!state.showHandleModal) return '';
  return `
    <div class="modal-backdrop" data-close-modal="handle">
      <div class="modal-panel" style="max-width:440px" onclick="event.stopPropagation()">
        <div class="modal-header">
          <h3>Join or Switch Handle</h3>
          <button class="btn btn-sm btn-ghost" data-close-modal="handle">✕</button>
        </div>
        <div class="modal-body stack">
          <p class="small muted" style="margin:0">No SSO or password — enter your handle to join or pull up your saved squad.</p>
          <form id="modal-join-form" class="stack">
            <input class="input" name="handle" value="${esc(state.activeHandle)}" placeholder="Handle (2-24 chars)" maxlength="24" required />
            <input class="input" name="teamName" value="${esc(state.draftTeamName)}" placeholder="Squad name (optional)" maxlength="32" />
            <button class="btn btn-primary" type="submit">Continue</button>
          </form>
          ${
            state.managers.length > 0
              ? `<div>
                   <div class="small muted" style="margin-bottom:6px">Active League Managers (${state.managers.length}):</div>
                   <div class="row">
                     ${state.managers
                       .map(
                         (m) =>
                           `<button class="btn btn-sm" data-quick-handle="${esc(m.handle)}">${esc(m.handle)}</button>`
                       )
                       .join('')}
                   </div>
                 </div>`
              : ''
          }
        </div>
      </div>
    </div>
  `;
}

function renderPickerModal(): string {
  if (state.pickerSlotIdx === null || !state.event) return '';
  const slot = state.draftSlots[state.pickerSlotIdx];
  const currentPid = slot.playerId;

  const selectedOthers = new Set(
    state.draftSlots
      .map((s, idx) => (idx === state.pickerSlotIdx ? null : s.playerId))
      .filter((x): x is string => x !== null)
  );
  const teamCounts = new Map<string, number>();
  let spentOthers = 0;
  for (const pid of selectedOthers) {
    const p = state.playersById.get(pid);
    if (p) {
      spentOthers += p.price;
      teamCounts.set(p.teamId, (teamCounts.get(p.teamId) ?? 0) + 1);
    }
  }
  const budgetLeft = Math.round((state.event.rules.maxBudget - spentOthers) * 10) / 10;

  const candidates = state.players
    .filter((p) => {
      if (slot.slotType !== 'wildcard' && p.role !== slot.slotType) return false;
      if (state.pickerTeam && p.teamId !== state.pickerTeam) return false;
      if (state.pickerSearch) {
        const q = state.pickerSearch.toLowerCase();
        if (!p.name.toLowerCase().includes(q) && !p.teamShort.toLowerCase().includes(q)) return false;
      }
      return true;
    })
    .sort((a, b) => {
      switch (state.pickerSort) {
        case 'price': return b.price - a.price;
        case 'total': return b.totalPoints - a.totalPoints || b.recentRating - a.recentRating;
        case 'acs': return b.recentAcs - a.recentAcs;
        default: return b.recentRating - a.recentRating || b.recentAcs - a.recentAcs;
      }
    });

  return `
    <div class="modal-backdrop" data-close-modal="picker">
      <div class="modal-panel" onclick="event.stopPropagation()">
        <div class="modal-header">
          <div>
            <h3>Pick ${esc(slot.label)}</h3>
            <div class="small muted">Budget available for this slot: <strong class="num">${budgetLeft.toFixed(1)} VP</strong></div>
          </div>
          <button class="btn btn-sm btn-ghost" data-close-modal="picker">✕</button>
        </div>
        <div class="modal-body stack">
          <div class="row">
            <input class="input" id="picker-search" value="${esc(state.pickerSearch)}" placeholder="Search player..." style="flex:1;min-width:140px" />
            <select class="select" id="picker-team">
              <option value="">All Teams</option>
              ${state.teams.map((t) => `<option value="${esc(t.id)}" ${state.pickerTeam === t.id ? 'selected' : ''}>${esc(t.shortName)}</option>`).join('')}
            </select>
            <select class="select" id="picker-sort">
              <option value="rating" ${state.pickerSort === 'rating' ? 'selected' : ''}>VLR Rating</option>
              <option value="acs" ${state.pickerSort === 'acs' ? 'selected' : ''}>Recent ACS</option>
              <option value="price" ${state.pickerSort === 'price' ? 'selected' : ''}>Price</option>
              <option value="total" ${state.pickerSort === 'total' ? 'selected' : ''}>Event Pts</option>
            </select>
          </div>
          <div class="table-wrap">
            <table>
              <thead><tr><th>Player</th><th>Role</th><th>VP</th><th>Rtg</th><th>ACS</th><th></th></tr></thead>
              <tbody>
                ${candidates
                  .map((p) => {
                    const dup = selectedOthers.has(p.id);
                    const maxTeam = (teamCounts.get(p.teamId) ?? 0) >= state.event!.rules.maxPlayersPerVctTeam;
                    const tooExpensive = p.price > budgetLeft + 1e-9;
                    const disabled = dup || maxTeam;
                    const note = dup ? 'In squad' : maxTeam ? 'Max 2/team' : tooExpensive ? 'Over cap' : '';
                    return `
                      <tr>
                        <td>
                          <strong>${esc(p.name)}</strong> <span class="small muted">${esc(p.teamShort)}</span>
                          ${note ? `<div><span class="small" style="color:var(--red)">${note}</span></div>` : ''}
                        </td>
                        <td><span class="badge role-${p.role}">${roleLabel(p.role).slice(0, 4)}</span></td>
                        <td class="num" style="color:${tooExpensive ? 'var(--red)' : 'inherit'}">${p.price.toFixed(1)}</td>
                        <td class="num">${p.recentRating.toFixed(2)}</td>
                        <td class="num">${Math.round(p.recentAcs)}</td>
                        <td>
                          <button class="btn btn-sm ${currentPid === p.id ? 'btn-green' : 'btn-primary'}"
                            data-choose-player="${esc(p.id)}" ${disabled ? 'disabled' : ''}>
                            ${currentPid === p.id ? 'Picked' : 'Pick'}
                          </button>
                        </td>
                      </tr>`;
                  })
                  .join('')}
              </tbody>
            </table>
          </div>
        </div>
      </div>
    </div>
  `;
}

function renderInspectModal(): string {
  const rv = state.inspectRoster;
  if (!rv) return '';
  return `
    <div class="modal-backdrop" data-close-modal="inspect">
      <div class="modal-panel" onclick="event.stopPropagation()">
        <div class="modal-header">
          <div>
            <h3>${esc(rv.manager.handle)} — ${esc(rv.manager.teamName)}</h3>
            <div class="small muted">GW${rv.gameweek} Score: <strong class="num">${rv.gwPoints}</strong> · Total: <strong class="num">${rv.totalPoints}</strong> · Cost: <strong class="num">${rv.totalCost.toFixed(1)} VP</strong></div>
          </div>
          <button class="btn btn-sm btn-ghost" data-close-modal="inspect">✕</button>
        </div>
        <div class="modal-body">
          ${
            rv.slots.length === 0
              ? '<p class="muted">This manager has not saved a 6-player squad for this Gameweek yet.</p>'
              : `<div class="table-wrap">
                   <table>
                     <thead><tr><th>Slot</th><th>Player</th><th>VP</th><th>GW${rv.gameweek} Pts</th></tr></thead>
                     <tbody>
                       ${rv.slots
                         .map(
                           (s) => `
                         <tr>
                           <td><span class="badge role-${s.slotType}">${roleLabel(s.slotType)}</span></td>
                           <td>
                             <strong>${esc(s.playerName)}</strong> <span class="small muted">${esc(s.teamShort)}</span>
                             ${s.isIgl ? '<span class="badge badge-amber">★ IGL 2×</span>' : ''}
                           </td>
                           <td class="num">${s.price.toFixed(1)}</td>
                           <td class="num" style="font-weight:800;color:${s.isIgl ? 'var(--amber)' : 'var(--text)'}">
                             ${s.points}${s.isIgl ? ` <span class="small muted">(${s.basePoints}×2)</span>` : ''}
                           </td>
                         </tr>`
                         )
                         .join('')}
                     </tbody>
                   </table>
                 </div>`
          }
        </div>
      </div>
    </div>
  `;
}

function renderPlayerCardModal(): string {
  if (!state.selectedPlayerId) return '';
  const p = state.playersById.get(state.selectedPlayerId);
  if (!p) return '';
  return `
    <div class="modal-backdrop" data-close-modal="player">
      <div class="modal-panel" onclick="event.stopPropagation()">
        <div class="modal-header">
          <div>
            <h3>${esc(p.name)} <span class="badge badge-neutral">${esc(p.teamShort)}</span> <span class="badge role-${p.role}">${roleLabel(p.role)}</span></h3>
            <div class="small muted">${esc(p.teamName)} · <strong class="num">${p.price.toFixed(1)} VP</strong> · VLR #${esc(p.id)}</div>
          </div>
          <button class="btn btn-sm btn-ghost" data-close-modal="player">✕</button>
        </div>
        <div class="modal-body stack">
          <div class="hud-grid" style="margin-bottom:0">
            <div class="hud-box"><div class="hud-label">Recent VLR Rtg</div><div class="hud-value" style="color:var(--green)">${p.recentRating.toFixed(2)}</div></div>
            <div class="hud-box"><div class="hud-label">Recent ACS</div><div class="hud-value">${Math.round(p.recentAcs)}</div></div>
            <div class="hud-box"><div class="hud-label">Recent KPR</div><div class="hud-value">${p.recentKpr.toFixed(2)}</div></div>
            <div class="hud-box"><div class="hud-label">Event Pts</div><div class="hud-value" style="color:var(--amber)">${p.totalPoints}</div></div>
          </div>
          ${p.topAgents.length > 0 ? `<div class="row small muted"><span>Top Agents:</span>${p.topAgents.map((a) => `<span class="badge badge-neutral">${esc(a)}</span>`).join('')}</div>` : ''}
          <div class="table-wrap">
            <table>
              <thead><tr><th>GW</th><th>vs</th><th>Kills</th><th>Map</th><th>Bonus</th><th>Total</th><th>Rating</th></tr></thead>
              <tbody>
                ${
                  p.history.length === 0
                    ? '<tr><td colspan="7" class="muted" style="text-align:center">No completed matches yet</td></tr>'
                    : p.history
                        .map(
                          (h) => `
                      <tr>
                        <td class="num">GW${h.gameweek}</td>
                        <td>${esc(h.opponent)}${h.standInName ? ` <span class="badge badge-purple">Sub: ${esc(h.standInName)}</span>` : ''}</td>
                        <td class="num">${h.killPoints}</td>
                        <td class="num">${h.mapPoints}</td>
                        <td class="num" style="color:${h.bonusPoints > 0 ? 'var(--amber)' : 'inherit'}">${h.bonusPoints}</td>
                        <td class="num" style="font-weight:800">${h.totalPoints}</td>
                        <td class="num small muted">${h.rating.toFixed(2)} (#${h.ratingRank})</td>
                      </tr>`
                        )
                        .join('')
                }
              </tbody>
            </table>
          </div>
        </div>
      </div>
    </div>
  `;
}

function render() {
  const root = document.getElementById('app');
  if (!root) return;

  let content = '';
  if (state.loading) {
    content = `<div class="card" style="text-align:center;padding:48px"><div class="num muted">LOADING VCT AMERICAS...</div></div>`;
  } else {
    switch (state.tab) {
      case 'leaderboard': content = renderLeaderboardView(); break;
      case 'squad': content = renderSquadView(); break;
      case 'scouting': content = renderScoutingView(); break;
      case 'fixtures': content = renderFixturesView(); break;
      case 'rules': content = renderRulesView(); break;
    }
  }

  root.innerHTML = `
    <div class="shell">
      ${renderTopbar()}
      <main>${content}</main>
    </div>
    ${renderMobileNav()}
    ${renderHandleModal()}
    ${renderPickerModal()}
    ${renderInspectModal()}
    ${renderPlayerCardModal()}
    ${state.toast ? `<div class="toast ${state.toast.kind}">${esc(state.toast.text)}</div>` : ''}
  `;

  bindEvents(root);
}

function bindEvents(root: HTMLElement) {
  // Tab navigation
  root.querySelectorAll<HTMLElement>('[data-tab]').forEach((el) => {
    el.onclick = () => {
      state.tab = el.dataset.tab as Tab;
      render();
    };
  });

  // Leaderboard GW tabs & manager inspect
  root.querySelectorAll<HTMLElement>('[data-lbgw]').forEach((el) => {
    el.onclick = () => switchLeaderboardGW(Number(el.dataset.lbgw));
  });
  root.querySelectorAll<HTMLElement>('[data-inspect]').forEach((el) => {
    el.onclick = () => inspectManager(el.dataset.inspect!);
  });

  // Handle modal & quick switch
  root.querySelectorAll<HTMLElement>('[data-action="open-handle"]').forEach((el) => {
    el.onclick = () => { state.showHandleModal = true; render(); };
  });
  root.querySelectorAll<HTMLElement>('[data-action="go-join"]').forEach((el) => {
    el.onclick = () => { state.tab = 'squad'; render(); };
  });
  root.querySelectorAll<HTMLElement>('[data-quick-handle]').forEach((el) => {
    el.onclick = () => joinOrSwitch(el.dataset.quickHandle!, '');
  });

  const handleJoinForm = (form: HTMLFormElement | null) => {
    if (!form) return;
    form.onsubmit = (e) => {
      e.preventDefault();
      const fd = new FormData(form);
      joinOrSwitch(String(fd.get('handle') || ''), String(fd.get('teamName') || ''));
    };
  };
  handleJoinForm(root.querySelector<HTMLFormElement>('#inline-join-form'));
  handleJoinForm(root.querySelector<HTMLFormElement>('#modal-join-form'));

  // Squad builder actions
  const sqInput = root.querySelector<HTMLInputElement>('#squad-name-input');
  if (sqInput) {
    sqInput.oninput = () => { state.draftTeamName = sqInput.value; state.draftDirty = true; };
  }
  root.querySelectorAll<HTMLElement>('[data-pick-slot]').forEach((el) => {
    el.onclick = () => {
      state.pickerSlotIdx = Number(el.dataset.pickSlot);
      state.pickerSearch = '';
      render();
    };
  });
  root.querySelectorAll<HTMLElement>('[data-set-igl]').forEach((el) => {
    el.onclick = () => {
      const idx = Number(el.dataset.setIgl);
      state.draftSlots.forEach((s, i) => { s.isIgl = i === idx; });
      state.draftDirty = true;
      render();
    };
  });
  root.querySelectorAll<HTMLElement>('[data-clear-slot]').forEach((el) => {
    el.onclick = () => {
      const idx = Number(el.dataset.clearSlot);
      state.draftSlots[idx].playerId = null;
      state.draftSlots[idx].isIgl = false;
      state.draftDirty = true;
      render();
    };
  });
  root.querySelector<HTMLElement>('[data-action="autofill"]')?.addEventListener('click', () => {
    if (!state.event) return;
    state.draftSlots = autoFillSquad(state.players, state.event.rules);
    state.draftDirty = true;
    showToast('Auto-filled a legal ≤50 VP Americas squad — tweak or hit Save!', 'ok');
    render();
  });
  root.querySelector<HTMLElement>('[data-action="save-squad"]')?.addEventListener('click', saveDraftSquad);

  // Picker modal
  root.querySelectorAll<HTMLElement>('[data-choose-player]').forEach((el) => {
    el.onclick = () => {
      if (state.pickerSlotIdx === null) return;
      const pid = el.dataset.choosePlayer!;
      state.draftSlots[state.pickerSlotIdx].playerId = pid;
      if (!state.draftSlots.some((s) => s.isIgl)) {
        state.draftSlots[state.pickerSlotIdx].isIgl = true;
      }
      state.pickerSlotIdx = null;
      state.draftDirty = true;
      render();
    };
  });
  const bindInput = (id: string, cb: (v: string) => void) => {
    const el = root.querySelector<HTMLInputElement | HTMLSelectElement>(`#${id}`);
    if (!el) return;
    const evName = el.tagName === 'SELECT' ? 'change' : 'input';
    el.addEventListener(evName, () => {
      const selStart = el instanceof HTMLInputElement ? el.selectionStart : null;
      cb(el.value);
      render();
      const refocused = document.getElementById(id);
      if (refocused instanceof HTMLInputElement) {
        refocused.focus();
        if (selStart !== null) refocused.setSelectionRange(selStart, selStart);
      }
    });
  };
  bindInput('picker-search', (v) => { state.pickerSearch = v; });
  bindInput('picker-team', (v) => { state.pickerTeam = v; });
  bindInput('picker-sort', (v) => { state.pickerSort = v as AppState['pickerSort']; });

  // Scouting filters & card
  bindInput('scout-search', (v) => { state.scoutSearch = v; });
  bindInput('scout-role', (v) => { state.scoutRole = v as '' | Role; });
  bindInput('scout-team', (v) => { state.scoutTeam = v; });
  bindInput('scout-sort', (v) => { state.scoutSort = v as AppState['scoutSort']; });
  root.querySelectorAll<HTMLElement>('[data-player-card]').forEach((el) => {
    el.onclick = () => { state.selectedPlayerId = el.dataset.playerCard!; render(); };
  });

  // Fixtures & Admin controls
  root.querySelectorAll<HTMLElement>('[data-fixgw]').forEach((el) => {
    el.onclick = () => { state.fixtureGw = Number(el.dataset.fixgw); render(); };
  });
  root.querySelectorAll<HTMLElement>('[data-toggle-match]').forEach((el) => {
    el.onclick = () => {
      const id = el.dataset.toggleMatch!;
      state.expandedMatchId = state.expandedMatchId === id ? null : id;
      render();
    };
  });
  root.querySelectorAll<HTMLElement>('[data-action="sync-event"]').forEach((el) => {
    el.onclick = () => runSyncEvent();
  });
  root.querySelector<HTMLFormElement>('#sync-event-form')?.addEventListener('submit', (e) => {
    e.preventDefault();
    const fd = new FormData(e.currentTarget as HTMLFormElement);
    runSyncEvent(String(fd.get('eventId') || '').trim());
  });
  root.querySelector<HTMLElement>('[data-action="toggle-admin"]')?.addEventListener('click', () => {
    state.showAdmin = !state.showAdmin;
    render();
  });
  root.querySelector<HTMLElement>('[data-action="toggle-lock"]')?.addEventListener('click', async () => {
    if (!state.event) return;
    try {
      state.event = await api.setLock(!state.event.isLocked);
      showToast(`GW${state.event.currentGameweek} is now ${state.event.isLocked ? 'LOCKED' : 'OPEN'}.`);
      render();
    } catch (err) { showToast((err as Error).message, 'err'); }
  });
  root.querySelector<HTMLElement>('[data-action="advance-gw"]')?.addEventListener('click', async () => {
    try {
      const res = await api.advanceGW();
      state.event = res.event;
      state.leaderboard = res.leaderboard;
      state.lbGw = 0;
      state.fixtureGw = res.event.currentGameweek;
      if (state.activeHandle) {
        state.activeRoster = await api.getRoster(state.activeHandle, 0);
        syncDraftFromRoster(state.activeRoster);
      }
      showToast(`Advanced to GW${res.event.currentGameweek}! All rosters carried forward with 3 free transfers.`);
      render();
    } catch (err) { showToast((err as Error).message, 'err'); }
  });
  root.querySelector<HTMLElement>('[data-action="rescore"]')?.addEventListener('click', async () => {
    try {
      const res = await api.rescore();
      state.event = res.event;
      state.leaderboard = res.leaderboard;
      showToast('Recomputed all VCT Americas match scores and leaderboard snapshots.');
      await loadBootstrap();
    } catch (err) { showToast((err as Error).message, 'err'); }
  });
  root.querySelector<HTMLFormElement>('#sync-vlr-form')?.addEventListener('submit', async (e) => {
    e.preventDefault();
    const fd = new FormData(e.currentTarget as HTMLFormElement);
    const vlrUrl = String(fd.get('vlrUrl') || '').trim();
    const gw = Number(fd.get('gameweek') || state.event?.currentGameweek || 1);
    showToast('Scraping & scoring VLR.gg match...', 'ok');
    try {
      const res = await api.syncVLR(vlrUrl, gw);
      showToast(`Synced ${res.match.team1.shortName} ${res.match.team1Score}-${res.match.team2Score} ${res.match.team2.shortName}!`, 'ok');
      await loadBootstrap();
    } catch (err) { showToast((err as Error).message, 'err'); }
  });

  // Rules live calculator
  bindInput('sim-kills', (v) => { state.simKills = v; });
  bindInput('sim-maps', (v) => { state.simMaps = v; });
  bindInput('sim-k4', (v) => { state.simK4 = Math.max(0, Number(v) || 0); });
  bindInput('sim-k5', (v) => { state.simK5 = Math.max(0, Number(v) || 0); });
  bindInput('sim-rating', (v) => { state.simRating = Math.max(0, Number(v) || 0); });
  bindInput('sim-rank', (v) => { state.simRank = Number(v) || 0; });
  const simIgl = root.querySelector<HTMLInputElement>('#sim-igl');
  if (simIgl) simIgl.onchange = () => { state.simIgl = simIgl.checked; render(); };

  // Close modals
  root.querySelectorAll<HTMLElement>('[data-close-modal]').forEach((el) => {
    el.onclick = () => {
      const which = el.dataset.closeModal;
      if (which === 'handle') state.showHandleModal = false;
      if (which === 'picker') state.pickerSlotIdx = null;
      if (which === 'inspect') state.inspectRoster = null;
      if (which === 'player') state.selectedPlayerId = null;
      render();
    };
  });
}

// Register PWA service worker and online/offline listeners
if ('serviceWorker' in navigator) {
  window.addEventListener('load', () => {
    navigator.serviceWorker.register('/sw.js').catch(() => {});
  });
}
window.addEventListener('online', () => { state.offline = false; render(); loadBootstrap(); });
window.addEventListener('offline', () => { state.offline = true; render(); });

render();
loadBootstrap();
