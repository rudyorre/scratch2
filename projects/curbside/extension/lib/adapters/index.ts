import type { Platform } from '../../../shared/types.ts';
import type { SiteAdapter } from '../types.ts';
import { craigslistAdapter } from './craigslist.ts';
import { ebayAdapter } from './ebay.ts';
import { facebookAdapter } from './facebook.ts';
import { nextdoorAdapter } from './nextdoor.ts';

export const ADAPTERS: Record<Platform, SiteAdapter> = {
  facebook: facebookAdapter,
  nextdoor: nextdoorAdapter,
  craigslist: craigslistAdapter,
  ebay: ebayAdapter,
};

export function detectPlatformFromUrl(url: string): Platform | null {
  for (const adapter of Object.values(ADAPTERS)) {
    if (adapter.matchesHost(url)) return adapter.platform;
  }
  return null;
}
