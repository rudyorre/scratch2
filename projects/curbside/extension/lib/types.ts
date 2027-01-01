import type { ItemCategory, ItemCondition, ItemRecord, Platform, CurbsideSettings, ScoreboardStats } from '../../shared/types.ts';

export interface ExtensionConfig {
  hubUrl: string;
  token: string;
}

export interface SerializedPhoto {
  name: string;
  dataUrl: string;
}

export interface FillPayload {
  platform: Platform;
  title: string;
  priceDollars: string;
  isFree: boolean;
  description: string;
  condition: ItemCondition;
  category: ItemCategory;
  photos: SerializedPhoto[];
}

export interface FillReport {
  filledFields: string[];
  missingFields: string[];
  hint: string;
}

export interface DelistReport {
  found: boolean;
  label: string | null;
  hint: string;
}

export interface PostSessionState {
  mode: 'post';
  itemId: string;
  platforms: Platform[];
  index: number;
  tabId: number | null;
  autoCapturedUrl: string | null;
  lastFill: FillReport | null;
}

export interface DelistTask {
  itemId: string;
  itemTitle: string;
  platform: Platform;
  externalUrl: string | null;
}

export interface DelistSessionState {
  mode: 'delist';
  tasks: DelistTask[];
  index: number;
  tabId: number | null;
  lastHint: string | null;
}

export type ActiveSession = PostSessionState | DelistSessionState | null;

export interface HubBootstrap {
  username: string;
  items: ItemRecord[];
  settings: CurbsideSettings;
  scoreboard: ScoreboardStats;
}

export interface SiteAdapter {
  readonly platform: Platform;
  readonly createUrl: string;
  readonly manageUrl: string;
  matchesHost(url: string): boolean;
  isLiveListingUrl(url: string): boolean;
  fill(payload: FillPayload): Promise<FillReport>;
  highlightDelist(): Promise<DelistReport>;
}
