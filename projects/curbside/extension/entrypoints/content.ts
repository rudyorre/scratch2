import { ADAPTERS, detectPlatformFromUrl } from '../lib/adapters/index.ts';
import { collectSanitizedDomDiagnostic } from '../lib/dom.ts';
import type { FillPayload } from '../lib/types.ts';
import type { Platform } from '../../shared/types.ts';

export default defineContentScript({
  matches: [
    'https://www.facebook.com/marketplace/*',
    'https://nextdoor.com/*',
    'https://www.nextdoor.com/*',
    'https://*.craigslist.org/*',
    'https://www.ebay.com/*',
  ],
  runAt: 'document_idle',
  main() {
    chrome.runtime.onMessage.addListener((msg, _sender, sendResponse) => {
      if (msg?.type === 'CURBSIDE_FILL') {
        const payload = msg.payload as FillPayload;
        const adapter = ADAPTERS[payload.platform];
        if (!adapter) {
          sendResponse({
            filledFields: [],
            missingFields: ['Unsupported site'],
            hint: 'Use the Copy Fields drawer below to paste into this page.',
          });
          return false;
        }
        adapter
          .fill(payload)
          .then((report) => sendResponse(report))
          .catch(() =>
            sendResponse({
              filledFields: [],
              missingFields: ['Page layout changed'],
              hint: 'Could not auto-fill this page. Open Copy Fields below to copy and paste in seconds.',
            }),
          );
        return true;
      }

      if (msg?.type === 'CURBSIDE_HIGHLIGHT_DELIST') {
        const platform = (msg.platform as Platform | undefined) ?? detectPlatformFromUrl(window.location.href);
        const adapter = platform ? ADAPTERS[platform] : null;
        if (!adapter) {
          sendResponse({
            found: false,
            label: null,
            hint: 'Mark the item sold or delete it on this page, then click Taken Down.',
          });
          return false;
        }
        adapter
          .highlightDelist()
          .then((report) => sendResponse(report))
          .catch(() =>
            sendResponse({
              found: false,
              label: null,
              hint: 'Mark the item sold or delete it on this page, then click Taken Down.',
            }),
          );
        return true;
      }

      if (msg?.type === 'CURBSIDE_DIAGNOSTIC') {
        sendResponse(collectSanitizedDomDiagnostic());
        return false;
      }

      return false;
    });
  },
});
