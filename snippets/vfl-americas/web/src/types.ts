export type Role = 'duelist' | 'initiator' | 'controller' | 'sentinel';
export type SlotType = Role | 'wildcard';

export interface EventRules {
  maxPlayersInTeam: number;
  maxBudget: number;
  duelistCount: number;
  initiatorCount: number;
  controllerCount: number;
  sentinelCount: number;
  wildcardCount: number;
  maxPlayersPerVctTeam: number;
  iglPlayers: number;
  transfersPerGameweek: number;
  maxGamesCountedPerGameweek: number;
  minLeagueManagers: number;
}

export interface EventState {
  vlrEventId: string;
  eventName: string;
  region: string;
  currentGameweek: number;
  totalGameweeks: number;
  isLocked: boolean;
  rules: EventRules;
  managerCount: number;
  validSquadCount: number;
  leagueReady: boolean;
  lastSyncedAt: number;
  updatedAt: number;
}

export interface SyncEventReport {
  vlrEventId: string;
  eventName: string;
  teamsSynced: number;
  playersSynced: number;
  matchesSynced: number;
  matchesScored: number;
  syncedAt: number;
}

export interface Team {
  id: string;
  name: string;
  shortName: string;
}

export interface PlayerMatchScore {
  matchId: string;
  gameweek: number;
  opponent: string;
  killPoints: number;
  mapPoints: number;
  bonusPoints: number;
  totalPoints: number;
  rating: number;
  ratingRank: number;
  standInName?: string;
}

export interface PlayerAnalytics {
  avgPoints: number;
  consistency: number;
  valueRating: number;
  overallRating: number;
}

export interface PlayerView {
  id: string;
  name: string;
  teamId: string;
  teamName: string;
  teamShort: string;
  role: Role;
  price: number;
  recentRating: number;
  recentAcs: number;
  recentKpr: number;
  topAgents: string[];
  currentGwPoints: number;
  totalPoints: number;
  killPoints: number;
  mapPoints: number;
  bonusPoints: number;
  analytics: PlayerAnalytics;
  history: PlayerMatchScore[];
}

export interface MapScore {
  name: string;
  team1Score: number;
  team2Score: number;
}

export interface MatchPlayerScoreDetail {
  playerId: string;
  playerName: string;
  teamShort: string;
  role: Role;
  killPoints: number;
  mapPoints: number;
  bonusPoints: number;
  totalPoints: number;
  rating: number;
  ratingRank: number;
  standInName?: string;
}

export interface MatchView {
  id: string;
  vlrUrl: string;
  gameweek: number;
  scheduledAt: number;
  seriesLabel: string;
  team1: Team;
  team2: Team;
  team1Score: number;
  team2Score: number;
  isComplete: boolean;
  maps: MapScore[];
  scores: MatchPlayerScoreDetail[];
}

export interface Manager {
  id: string;
  handle: string;
  teamName: string;
  firstGameweek: number;
  createdAt: number;
}

export interface RosterSlotInput {
  playerId: string;
  slotType: SlotType;
  isIgl: boolean;
}

export interface RosterSlotView extends RosterSlotInput {
  playerName: string;
  teamId: string;
  teamShort: string;
  role: Role;
  price: number;
  basePoints: number;
  points: number;
}

export interface ManagerRosterView {
  manager: Manager;
  gameweek: number;
  slots: RosterSlotView[];
  baselineIds: string[];
  totalCost: number;
  remainingBudget: number;
  transfersUsed: number;
  transfersAllowed: number;
  unlimitedTransfers: boolean;
  gwPoints: number;
  totalPoints: number;
}

export interface LeaderboardEntry {
  rank: number;
  prevRank: number;
  rankDelta: number;
  managerId: string;
  handle: string;
  teamName: string;
  iglPlayerId: string;
  iglPlayerName: string;
  gwPoints: number;
  totalPoints: number;
  hasSquad: boolean;
}

export interface BootstrapResponse {
  event: EventState;
  teams: Team[];
  players: PlayerView[];
  leaderboard: LeaderboardEntry[];
  leaderboardGameweek: number;
  matches: MatchView[];
  managers: Manager[];
}
