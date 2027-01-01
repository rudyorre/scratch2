import { defineConfig } from 'wxt';

export default defineConfig({
  modules: ['@wxt-dev/module-react'],
  manifest: {
    name: 'Curbside — Garage Clear-Out Assistant',
    description: 'User-initiated local inventory and form-fill assistant for personal classifieds listings.',
    version: '0.1.0',
    permissions: ['sidePanel', 'storage', 'tabs', 'activeTab'],
    host_permissions: [
      'http://localhost/*',
      'http://127.0.0.1/*',
      'https://www.facebook.com/marketplace/*',
      'https://nextdoor.com/*',
      'https://www.nextdoor.com/*',
      'https://*.craigslist.org/*',
      'https://www.ebay.com/*',
    ],
    optional_host_permissions: ['https://*/*', 'http://*/*'],
    action: {
      default_title: 'Open Curbside Side Panel',
    },
  },
});
