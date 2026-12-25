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

export const nextdoorAdapter: SiteAdapter = {
  platform: 'nextdoor',
  createUrl: PLATFORM_CREATE_URLS.nextdoor,
  manageUrl: PLATFORM_MANAGE_URLS.nextdoor,

  matchesHost(url: string): boolean {
    return /^https:\/\/(www\.)?nextdoor\.com\//i.test(url);
  },

  isLiveListingUrl(url: string): boolean {
    return /^https:\/\/(www\.)?nextdoor\.com\/for_sale_and_free\/[a-z0-9-]{8,}/i.test(url);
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

    const titleEl = findInputField([/\btitle\b/i, /what are you selling/i, /item name/i]);
    if (titleEl && payload.title) {
      setReactInputValue(titleEl, payload.title);
      filledFields.push('Title');
      await jitterDelay();
    } else if (payload.title) {
      missingFields.push('Title');
    }

    const priceEl = findInputField([/\bprice\b/i, /\$/]);
    if (priceEl) {
      setReactInputValue(priceEl, payload.isFree ? '0' : payload.priceDollars);
      filledFields.push('Price');
      await jitterDelay();
    } else {
      missingFields.push('Price');
    }

    const descEl = findInputField([/\bdescription\b/i, /details/i, /describe/i], 'textarea');
    if (descEl) {
      setReactInputValue(descEl, payload.description);
      filledFields.push('Description');
    } else {
      const editable = findContentEditable([/\bdescription\b/i, /describe/i]);
      if (editable && setLexicalOrEditableText(editable, payload.description)) {
        filledFields.push('Description');
      } else {
        missingFields.push('Description');
      }
    }

    missingFields.push('Category (pick on left if asked)');

    return {
      filledFields,
      missingFields,
      hint: 'If Nextdoor shows a "+ Post" or "Sell or give away" button first, open it and click Fill Page Again. Otherwise review and click Post.',
    };
  },

  async highlightDelist(): Promise<DelistReport> {
    const btn = findActionButton([/mark (as )?sold/i, /\bdelete\b/i, /\bremove\b/i]);
    if (btn) {
      highlightElement(btn, 'Curbside: Click here to close this Nextdoor ad');
      return {
        found: true,
        label: (btn.textContent ?? '').trim() || btn.getAttribute('aria-label'),
        hint: 'Click the highlighted button on Nextdoor, confirm it, then click Taken Down below.',
      };
    }
    return {
      found: false,
      label: null,
      hint: 'Find this item under Your Listings on Nextdoor, click Mark sold or Delete, then click Taken Down below.',
    };
  },
};
