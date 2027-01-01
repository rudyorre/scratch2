import { PLATFORM_CREATE_URLS, PLATFORM_MANAGE_URLS } from '../../../shared/types.ts';
import {
  findActionButton,
  findContentEditable,
  findInputField,
  highlightElement,
  injectPhotos,
  jitterDelay,
  setLexicalOrEditableText,
  setReactInputValue,
} from '../dom.ts';
import type { DelistReport, FillPayload, FillReport, SiteAdapter } from '../types.ts';

export const ebayAdapter: SiteAdapter = {
  platform: 'ebay',
  createUrl: PLATFORM_CREATE_URLS.ebay,
  manageUrl: PLATFORM_MANAGE_URLS.ebay,

  matchesHost(url: string): boolean {
    return /^https:\/\/(www\.)?ebay\.com\//i.test(url);
  },

  isLiveListingUrl(url: string): boolean {
    return /^https:\/\/(www\.)?ebay\.com\/itm\/\d+/i.test(url);
  },

  async fill(payload: FillPayload): Promise<FillReport> {
    const filledFields: string[] = [];
    const missingFields: string[] = [];

    if (payload.photos.length > 0) {
      const ok = await injectPhotos(payload.photos);
      if (ok) filledFields.push('Photos');
      else missingFields.push('Photos');
      await jitterDelay(450, 750);
    }

    const titleEl = findInputField([/\btitle\b/i, /tell us what you.?re selling/i]);
    if (titleEl && payload.title) {
      setReactInputValue(titleEl, payload.title);
      filledFields.push('Title');
      await jitterDelay();
    } else if (payload.title) {
      missingFields.push('Title');
    }

    const priceEl = findInputField([/\bprice\b/i, /buy it now/i]);
    if (priceEl) {
      setReactInputValue(priceEl, payload.isFree ? '1' : payload.priceDollars);
      filledFields.push('Price');
      await jitterDelay();
    } else {
      missingFields.push('Price');
    }

    const descEl = findInputField([/\bdescription\b/i], 'textarea');
    if (descEl) {
      setReactInputValue(descEl, payload.description);
      filledFields.push('Description');
    } else {
      const editable = findContentEditable([/\bdescription\b/i]);
      if (editable && setLexicalOrEditableText(editable, payload.description)) {
        filledFields.push('Description');
      } else {
        missingFields.push('Description');
      }
    }

    missingFields.push('Shipping / Local Pickup (check on left)');

    return {
      filledFields,
      missingFields,
      hint: 'Check category and shipping / local pickup on eBay, then click List it.',
    };
  },

  async highlightDelist(): Promise<DelistReport> {
    const btn = findActionButton([/end listing/i, /end item/i]);
    if (btn) {
      highlightElement(btn, 'Curbside: Click here to end this eBay listing');
      return {
        found: true,
        label: (btn.textContent ?? '').trim(),
        hint: 'Click End listing on eBay, confirm it, then click Taken Down below.',
      };
    }
    return {
      found: false,
      label: null,
      hint: 'Find this item under Active Listings on eBay, choose End listing, then click Taken Down below.',
    };
  },
};
