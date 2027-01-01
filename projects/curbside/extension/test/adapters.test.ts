import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { ADAPTERS, detectPlatformFromUrl } from '../lib/adapters/index.ts';

describe('Curbside Extension Site Adapters', () => {
  it('detects supported marketplace hosts cleanly', () => {
    assert.equal(detectPlatformFromUrl('https://www.facebook.com/marketplace/create/item'), 'facebook');
    assert.equal(detectPlatformFromUrl('https://nextdoor.com/for_sale_and_free/'), 'nextdoor');
    assert.equal(detectPlatformFromUrl('https://sfbay.craigslist.org/sfc/tls/d/drill/7890123456.html'), 'craigslist');
    assert.equal(detectPlatformFromUrl('https://www.ebay.com/sl/sell'), 'ebay');
    assert.equal(detectPlatformFromUrl('https://example.com/'), null);
  });

  it('recognizes live listing URLs vs create pages for auto-capture', () => {
    assert.equal(ADAPTERS.facebook.isLiveListingUrl('https://www.facebook.com/marketplace/create/item'), false);
    assert.equal(ADAPTERS.facebook.isLiveListingUrl('https://www.facebook.com/marketplace/item/1234567890123/'), true);

    assert.equal(ADAPTERS.nextdoor.isLiveListingUrl('https://nextdoor.com/for_sale_and_free/?create=true'), false);
    assert.equal(ADAPTERS.nextdoor.isLiveListingUrl('https://nextdoor.com/for_sale_and_free/a1b2c3d4-e5f6-7890/'), true);

    assert.equal(ADAPTERS.craigslist.isLiveListingUrl('https://post.craigslist.org/k/abc/def'), false);
    assert.equal(ADAPTERS.craigslist.isLiveListingUrl('https://losangeles.craigslist.org/wst/tls/d/saw/7890123456.html'), true);

    assert.equal(ADAPTERS.ebay.isLiveListingUrl('https://www.ebay.com/sl/sell'), false);
    assert.equal(ADAPTERS.ebay.isLiveListingUrl('https://www.ebay.com/itm/296123456789'), true);
  });
});
