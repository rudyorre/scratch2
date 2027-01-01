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

export const facebookAdapter: SiteAdapter = {
  platform: 'facebook',
  createUrl: PLATFORM_CREATE_URLS.facebook,
  manageUrl: PLATFORM_MANAGE_URLS.facebook,

  matchesHost(url: string): boolean {
    return /^https:\/\/(www\.)?facebook\.com\/marketplace/i.test(url);
  },

  isLiveListingUrl(url: string): boolean {
    return /^https:\/\/(www\.)?facebook\.com\/marketplace\/item\/\d+/i.test(url);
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

    const titleEl = findInputField([/\btitle\b/i]);
    if (titleEl && payload.title) {
      setReactInputValue(titleEl, payload.title);
      filledFields.push('Title');
      await jitterDelay();
    } else if (payload.title) {
      missingFields.push('Title');
    }

    const priceEl = findInputField([/\bprice\b/i]);
    if (priceEl) {
      setReactInputValue(priceEl, payload.isFree ? '0' : payload.priceDollars);
      filledFields.push('Price');
      await jitterDelay();
    } else {
      missingFields.push('Price');
    }

    const descTextarea = findInputField([/\bdescription\b/i], 'textarea');
    if (descTextarea) {
      setReactInputValue(descTextarea, payload.description);
      filledFields.push('Description');
    } else {
      const lexical = findContentEditable([/\bdescription\b/i]);
      if (lexical && setLexicalOrEditableText(lexical, payload.description)) {
        filledFields.push('Description');
      } else {
        missingFields.push('Description');
      }
    }

    // Facebook Category & Condition use nested dynamic menus; ask Dad to pick them manually for reliability.
    missingFields.push('Category & Condition (pick on left)');

    return {
      filledFields,
      missingFields,
      hint: 'Pick Category and Condition on the left, check it over, then click Facebook’s Next / Publish button.',
    };
  },

  async highlightDelist(): Promise<DelistReport> {
    const btn = findActionButton([/mark as sold/i, /\bdelete listing\b/i, /\bdelete\b/i]);
    if (btn) {
      highlightElement(btn, 'Curbside: Click here to close this Facebook ad');
      return {
        found: true,
        label: (btn.textContent ?? '').trim() || btn.getAttribute('aria-label'),
        hint: 'Click the highlighted button on Facebook, confirm it, then click Taken Down below.',
      };
    }
    return {
      found: false,
      label: null,
      hint: 'Find this item under Your Listings on the left, click Mark as sold or Delete, then click Taken Down below.',
    };
  },
};
