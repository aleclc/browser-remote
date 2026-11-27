import {
  DEFAULT_HUB_HOST,
  DEFAULT_HUB_PORT,
  DEFAULT_SENSITIVE_BLOCKLIST,
} from '@browser-remote/protocol';

/**
 * Chrome / Chromium MV3 Extension API proxy.
 * Dynamically resolves `globalThis.chrome` so test harnesses can swap mocks cleanly.
 */
export const chromeApi: typeof chrome = new Proxy({} as typeof chrome, {
  get(_target, prop) {
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const api = (globalThis as any).chrome;
    return api ? api[prop] : undefined;
  },
});

export function getExtensionOrigin(): string {
  try {
    const base = chromeApi?.runtime?.getURL?.('') ?? '';
    return base.replace(/\/+$/, '');
  } catch {
    return '';
  }
}

export interface StoredExtensionSettings {
  profileId: string;
  label: string;
  pairingToken: string;
  paired: boolean;
  hubHost: string;
  hubPort: number;
  blocklist: string[];
  autoMuteBackground: boolean;
  enableTabGrouping: boolean;
  enableL2Cdp: boolean;
}

export interface ActionTelemetryEntry {
  id: string;
  ts: string;
  tool: string;
  detail: string;
  tabId?: number;
  engine?: 'l1' | 'l2';
  elapsedMs: number;
  ok: boolean;
  error?: string;
}

const SETTINGS_KEY = 'brem_settings_v1';

function randomHex(len = 6): string {
  const bytes = new Uint8Array(Math.ceil(len / 2));
  crypto.getRandomValues(bytes);
  return Array.from(bytes, (b) => b.toString(16).padStart(2, '0'))
    .join('')
    .slice(0, len);
}

export function generateFreshPairingToken(): string {
  return `pair_${randomHex(24)}`;
}

let settingsOpChain: Promise<unknown> = Promise.resolve();

function runSerializedSettingsOp<T>(fn: () => Promise<T>): Promise<T> {
  const next = settingsOpChain.then(fn, fn);
  settingsOpChain = next.then(
    () => undefined,
    () => undefined,
  );
  return next;
}

async function readOrInitExtensionSettings(): Promise<StoredExtensionSettings> {
  const raw = await chromeApi.storage.local.get(SETTINGS_KEY);
  const saved = raw?.[SETTINGS_KEY] as Partial<StoredExtensionSettings> | undefined;

  const profileId = saved?.profileId || `Profile-${randomHex(6)}`;
  const pairingToken = saved?.pairingToken || generateFreshPairingToken();

  const merged: StoredExtensionSettings = {
    profileId,
    label: saved?.label || profileId,
    pairingToken,
    paired: saved?.paired ?? false,
    hubHost: saved?.hubHost || DEFAULT_HUB_HOST,
    hubPort: saved?.hubPort || DEFAULT_HUB_PORT,
    blocklist: Array.isArray(saved?.blocklist)
      ? saved.blocklist
      : [...DEFAULT_SENSITIVE_BLOCKLIST],
    autoMuteBackground: saved?.autoMuteBackground ?? true,
    enableTabGrouping: saved?.enableTabGrouping ?? true,
    enableL2Cdp: saved?.enableL2Cdp ?? true,
  };

  if (!saved?.profileId || !saved?.pairingToken) {
    await chromeApi.storage.local.set({ [SETTINGS_KEY]: merged });
  }

  return merged;
}

export function loadExtensionSettings(): Promise<StoredExtensionSettings> {
  return runSerializedSettingsOp(() => readOrInitExtensionSettings());
}

export function updateExtensionSettings(
  patch: Partial<StoredExtensionSettings>,
): Promise<StoredExtensionSettings> {
  return runSerializedSettingsOp(async () => {
    const current = await readOrInitExtensionSettings();
    const updated: StoredExtensionSettings = {
      ...current,
      ...patch,
    };
    await chromeApi.storage.local.set({ [SETTINGS_KEY]: updated });
    return updated;
  });
}

export async function hasDebuggerPermission(): Promise<boolean> {
  if (!chromeApi?.debugger) return false;
  if (!chromeApi?.permissions?.contains) return true;
  try {
    return await chromeApi.permissions.contains({ permissions: ['debugger'] });
  } catch {
    return Boolean(chromeApi?.debugger);
  }
}

export async function isL2CdpAvailable(
  settings?: Partial<Pick<StoredExtensionSettings, 'enableL2Cdp'>>,
): Promise<boolean> {
  const resolved = settings ?? (await loadExtensionSettings().catch(() => undefined));
  if (resolved?.enableL2Cdp === false) return false;
  return hasDebuggerPermission();
}
