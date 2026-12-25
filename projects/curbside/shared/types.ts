export const PLATFORMS = ['facebook', 'nextdoor', 'craigslist', 'ebay'] as const;
export type Platform = (typeof PLATFORMS)[number];

export const PLATFORM_LABELS: Record<Platform, string> = {
  facebook: 'Facebook',
  nextdoor: 'Nextdoor',
  craigslist: 'Craigslist',
  ebay: 'eBay',
};

export const PLATFORM_CREATE_URLS: Record<Platform, string> = {
  facebook: 'https://www.facebook.com/marketplace/create/item',
  nextdoor: 'https://nextdoor.com/for_sale_and_free/?create=true',
  craigslist: 'https://post.craigslist.org/',
  ebay: 'https://www.ebay.com/sl/sell',
};

export const PLATFORM_MANAGE_URLS: Record<Platform, string> = {
  facebook: 'https://www.facebook.com/marketplace/you/selling',
  nextdoor: 'https://nextdoor.com/for_sale_and_free/?section=your_listings',
  craigslist: 'https://accounts.craigslist.org/login/home',
  ebay: 'https://www.ebay.com/sh/lst/active',
};

export const CONDITIONS = ['like_new', 'good', 'used', 'needs_fix'] as const;
export type ItemCondition = (typeof CONDITIONS)[number];

export const CONDITION_LABELS: Record<ItemCondition, string> = {
  like_new: 'Like New',
  good: 'Good',
  used: 'Used / Works',
  needs_fix: 'Needs Fix',
};

export const CATEGORIES = [
  'tools',
  'furniture',
  'yard',
  'electronics',
  'home',
  'sports',
  'auto',
  'other',
] as const;
export type ItemCategory = (typeof CATEGORIES)[number];

export const CATEGORY_LABELS: Record<ItemCategory, string> = {
  tools: 'Tools',
  furniture: 'Furniture',
  yard: 'Yard & Garage',
  electronics: 'Electronics',
  home: 'Home & Kitchen',
  sports: 'Sports',
  auto: 'Auto',
  other: 'Other',
};

export const QUICK_DETAIL_CHIPS = [
  'Works great.',
  'Barely used.',
  'Smoke-free home.',
  'OBO (or best offer).',
  'Heavy — please bring help to load.',
] as const;

export const ITEM_STATUSES = ['ready', 'active', 'sold', 'donated'] as const;
export type ItemStatus = (typeof ITEM_STATUSES)[number];

export const LISTING_STATUSES = ['pending', 'live', 'delist_pending', 'closed'] as const;
export type ListingStatus = (typeof LISTING_STATUSES)[number];

export interface ItemPhoto {
  id: string;
  itemId: string;
  sortOrder: number;
  width: number;
  height: number;
  url: string;
}

export interface PlatformListing {
  id: string;
  itemId: string;
  platform: Platform;
  status: ListingStatus;
  externalUrl: string | null;
  listedPriceCents: number | null;
  postedAt: string | null;
  closedAt: string | null;
}

export interface ItemRecord {
  id: string;
  status: ItemStatus;
  title: string;
  description: string;
  condition: ItemCondition;
  category: ItemCategory;
  priceCents: number;
  isFree: boolean;
  targetPlatforms: Platform[];
  soldPriceCents: number | null;
  soldPlatform: string | null;
  createdAt: string;
  updatedAt: string;
  listedAt: string | null;
  soldAt: string | null;
  photos: ItemPhoto[];
  listings: PlatformListing[];
}

export interface CurbsideSettings {
  pickupFooter: string;
  crossStreets: string;
  defaultPlatforms: Platform[];
  staleDays: number;
}

export interface ScoreboardStats {
  earnedCents: number;
  clearedCount: number;
  soldCount: number;
  donatedCount: number;
  activeCount: number;
  readyCount: number;
  pendingTakedownCount: number;
}

export const DEFAULT_SETTINGS: CurbsideSettings = {
  pickupFooter: "Cash or Venmo. Easy porch pickup. If this ad is still up, it's still available.",
  crossStreets: '',
  defaultPlatforms: ['facebook', 'nextdoor', 'craigslist'],
  staleDays: 14,
};

export function formatDollars(cents: number, isFree = false): string {
  if (isFree || cents <= 0) return 'Free';
  const dollars = cents / 100;
  return Number.isInteger(dollars) ? `$${dollars.toLocaleString('en-US')}` : `$${dollars.toFixed(2)}`;
}

export function buildFullDescription(item: Pick<ItemRecord, 'description' | 'condition'>, settings: Pick<CurbsideSettings, 'pickupFooter' | 'crossStreets'>): string {
  const parts: string[] = [];
  const trimmedDesc = item.description.trim();
  if (trimmedDesc) parts.push(trimmedDesc);
  parts.push(`Condition: ${CONDITION_LABELS[item.condition]}.`);
  const footer = settings.pickupFooter.trim();
  const streets = settings.crossStreets.trim();
  if (footer && streets) {
    parts.push(`${footer} Pickup near ${streets}.`);
  } else if (footer) {
    parts.push(footer);
  } else if (streets) {
    parts.push(`Local pickup near ${streets}.`);
  }
  return parts.join('\n\n');
}

export function buildEbaySoldCompsUrl(title: string): string {
  const query = title.trim();
  return `https://www.ebay.com/sch/i.html?_nkw=${encodeURIComponent(query)}&LH_Sold=1&LH_Complete=1`;
}

export function daysSince(iso: string | null, nowMs = Date.now()): number {
  if (!iso) return 0;
  const parsed = Date.parse(iso);
  if (Number.isNaN(parsed)) return 0;
  return Math.max(0, Math.floor((nowMs - parsed) / 86_400_000));
}

export interface CraigslistGuardrail {
  recent12hCount: number;
  itemPostedWithin48h: boolean;
  warnings: string[];
}

export function checkCraigslistGuardrail(
  allItems: ItemRecord[],
  currentItemId: string,
  nowMs = Date.now(),
): CraigslistGuardrail {
  const twelveHoursAgo = nowMs - 12 * 3600 * 1000;
  const fortyEightHoursAgo = nowMs - 48 * 3600 * 1000;
  let recent12hCount = 0;
  let itemPostedWithin48h = false;

  for (const item of allItems) {
    for (const listing of item.listings) {
      if (listing.platform !== 'craigslist' || !listing.postedAt) continue;
      const ts = Date.parse(listing.postedAt);
      if (Number.isNaN(ts)) continue;
      if (ts >= twelveHoursAgo) recent12hCount += 1;
      if (item.id === currentItemId && ts >= fortyEightHoursAgo) itemPostedWithin48h = true;
    }
  }

  const warnings: string[] = [];
  if (itemPostedWithin48h) {
    warnings.push('This item was posted on Craigslist less than 48 hours ago. Craigslist asks sellers to wait 48 hours before reposting the same item.');
  }
  if (recent12hCount >= 3) {
    warnings.push(`You already posted ${recent12hCount} Craigslist ads in the last 12 hours. Craigslist may pause SMS phone verification codes if you post too quickly.`);
  }
  return { recent12hCount, itemPostedWithin48h, warnings };
}
