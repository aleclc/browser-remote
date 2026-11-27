import { defineConfig } from 'wxt';

export default defineConfig({
  outDir: 'dist',
  manifestVersion: 3,
  extensionApi: 'chrome',
  zip: {
    artifactTemplate: 'browser-remote-{{version}}-{{browser}}.zip',
  },
  manifest: {
    name: 'BrowserRemote',
    description:
      'Ultra-fast Chrome / Chromium automation engine (L1 DOM + on-demand L2 CDP) for MCP, CLI, and any LLM.',
    version: '0.1.0',
    // Note: Chromium forbids `"debugger"` in `optional_permissions` (`kFlagCannotBeOptional`);
    // declaring it here enables `chrome.debugger` while L2 CDP still only attaches on demand
    // (and can be toggled on/off at runtime in the BrowserRemote panel).
    permissions: [
      'tabs',
      'scripting',
      'storage',
      'webRequest',
      'activeTab',
      'alarms',
      'tabGroups',
      'sidePanel',
      'debugger',
    ],
    host_permissions: ['<all_urls>'],
    icons: {
      16: 'icon/16.png',
      32: 'icon/32.png',
      48: 'icon/48.png',
      128: 'icon/128.png',
    },
    action: {
      default_title: 'BrowserRemote Console',
      default_popup: 'popup.html',
    },
  },
});
