export const APP_NAME = 'BrowserRemote';
export const CLI_NAME = 'brem';
export const APP_VERSION = '0.1.0';
export const PROTOCOL_VERSION = 1;
export const MCP_PROTOCOL_VERSION = '2024-11-05';

export const DEFAULT_HUB_HOST = '127.0.0.1';
export const DEFAULT_HUB_PORT = 19820;
export const HOME_DIR_NAME = '.browser-remote';

/** 20s heartbeat keeps Chrome MV3 Service Worker alive continuously */
export const HEARTBEAT_INTERVAL_MS = 20_000;
export const DEFAULT_COMMAND_TIMEOUT_MS = 30_000;

export const ALLOWED_EXTENSION_ORIGIN_PREFIXES = [
  'chrome-extension://',
] as const;

export const RESTRICTED_URL_PREFIXES = [
  'chrome://',
  'chrome-extension://',
  'chrome-error://',
  'chrome-search://',
  'chrome-untrusted://',
  'devtools://',
  'edge://',
  'brave://',
  'arc://',
  'vivaldi://',
  'opera://',
  'view-source:',
] as const;

export const DEFAULT_SENSITIVE_BLOCKLIST = [
  '*.1password.com',
  'vault.bitwarden.com',
  '*.lastpass.com',
  '*.dashlane.com',
] as const;

export const CORE_TOOL_NAMES = [
  'browsers',
  'tab',
  'navigate',
  'snapshot',
  'act',
  'flow',
  'eval',
  'inspect',
] as const;

export type CoreToolName = (typeof CORE_TOOL_NAMES)[number];
