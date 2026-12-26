import { PLATFORM_CREATE_URLS, PLATFORM_MANAGE_URLS } from '../../../shared/types.ts';
import {
  findActionButton,
  findInputField,
  highlightElement,
  injectPhotos,
  jitterDelay,
  setReactInputValue,
} from '../dom.ts';
import type { DelistReport, FillPayload, FillReport, SiteAdapter } from '../types.ts';

// Isolated Craigslist adapter. User-initiated form fill only — never auto-submits.
export const craigslistAdapter: SiteAdapter = {
  platform: 'craigslist',
  createUrl: PLATFORM_CREATE_URLS.craigslist,
  manageUrl: PLATFORM_MANAGE_URLS.craigslist,

  matchesHost(url: string): boolean {
    return /^https:\/\/[a-z0-9-]+\.craigslist\.org\//i.test(url);
  },

  isLiveListingUrl(url: string): boolean {
    return /^https:\/\/[a-z0-9-]+\.craigslist\.org\/.+\/\d{8,}\.html/i.test(url);
  },

  async fill(payload: FillPayload): Promise<FillReport> {
    const filledFields: string[] = [];
    const missingFields: string[] = [];

    // Craigslist splits the form and photo uploader across separate steps.
    const titleEl =
      document.querySelector<HTMLInputElement>('input[name="PostingTitle"]') ??
      findInputField([/posting title/i, /\btitle\b/i]);
    const priceEl =
      document.querySelector<HTMLInputElement>('input[name="price"]') ??
      findInputField([/\bprice\b/i]);
    const bodyEl =
      document.querySelector<HTMLTextAreaElement>('textarea[name="PostingBody"]') ??
      findInputField([/\bdescription\b/i, /posting body/i], 'textarea');
    const fileInput = document.querySelector<HTMLInputElement>('input[type="file"]');

    if (titleEl && payload.title) {
      setReactInputValue(titleEl, payload.title);
      filledFields.push('Title');
      await jitterDelay();
    }
    if (priceEl) {
      setReactInputValue(priceEl, payload.isFree ? '0' : payload.priceDollars);
      filledFields.push('Price');
      await jitterDelay();
    }
    if (bodyEl) {
      setReactInputValue(bodyEl, payload.description);
      filledFields.push('Description');
      await jitterDelay();
    }
    if (fileInput && payload.photos.length > 0) {
      const ok = await injectPhotos(payload.photos);
      if (ok) filledFields.push('Photos');
    }

    if (filledFields.length === 0) {
      return {
        filledFields,
        missingFields: ['Pick "for sale by owner" and category on the left first'],
        hint: 'Click through Craigslist’s city & category step on the left, then click Fill This Page once the title/price form (and again on the photo step) appears.',
      };
    }

    return {
      filledFields,
      missingFields,
      hint: fileInput
        ? 'Photos added! Click Done with Images and then Publish on Craigslist.'
        : 'Form filled! Check your ZIP code, click Continue on Craigslist, then click Fill This Page on the photo step to attach your photos.',
    };
  },

  async highlightDelist(): Promise<DelistReport> {
    const btn = findActionButton([/delete this posting/i, /\bdelete\b/i]);
    if (btn) {
      highlightElement(btn, 'Curbside: Click here to delete this Craigslist post');
      return {
        found: true,
        label: (btn.textContent ?? '').trim() || (btn as HTMLInputElement).value || null,
        hint: 'Click the highlighted Delete button on Craigslist, then click Taken Down below.',
      };
    }
    return {
      found: false,
      label: null,
      hint: 'Sign into your Craigslist account on the left, click Delete next to this ad, then click Taken Down below.',
    };
  },
};
