import {
  chmodSync,
  existsSync,
  mkdirSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { createHash, randomBytes, randomUUID, timingSafeEqual } from 'node:crypto';
import { homedir, tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import {
  HOME_DIR_NAME,
  isAllowedExtensionOrigin,
  type BrowserFamily,
} from '@browser-remote/protocol';

export interface HubAuthConfig {
  hubId: string;
  apiToken: string;
  createdAt: string;
}

export interface TrustedProfileRecord {
  profileId: string;
  label: string;
  browserFamily: BrowserFamily;
  extensionOrigin: string;
  pairingTokenHash: string;
  pairedAt: string;
}

export interface HubRuntimeInfo {
  pid: number;
  host: string;
  port: number;
  socketPath: string;
  hubId: string;
  version: string;
  startedAt: string;
}

export function resolveHomeDir(customHome?: string): string {
  if (customHome) return customHome;
  if (process.env.BROWSER_REMOTE_HOME) return process.env.BROWSER_REMOTE_HOME;
  return join(homedir(), HOME_DIR_NAME);
}

/**
 * Resolve Unix Domain Socket / Windows Named Pipe path.
 * Guards against macOS/BSD 104-byte `sun_path` limit when homeDir is deeply nested.
 */
export function resolveSocketPath(homeDir: string): string {
  if (process.platform === 'win32') {
    const hash = createHash('sha256').update(homeDir).digest('hex').slice(0, 12);
    return `\\\\.\\pipe\\browser-remote-${hash}`;
  }
  const candidate = join(homeDir, 'hub.sock');
  if (Buffer.byteLength(candidate, 'utf8') <= 96) {
    return candidate;
  }
  const hash = createHash('sha256').update(homeDir).digest('hex').slice(0, 12);
  return join(tmpdir(), `brem-${hash}.sock`);
}

function ensureSecureDir(dir: string): void {
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  if (process.platform !== 'win32') {
    try {
      chmodSync(dir, 0o700);
    } catch {
      // Ignore chmod errors on special filesystems
    }
  }
}

function writeSecureJson(filePath: string, data: unknown): void {
  ensureSecureDir(dirname(filePath));
  const content = `${JSON.stringify(data, null, 2)}\n`;
  const tempPath = `${filePath}.${randomUUID()}.tmp`;
  writeFileSync(tempPath, content, { encoding: 'utf8', mode: 0o600 });
  if (process.platform !== 'win32') {
    try {
      chmodSync(tempPath, 0o600);
    } catch {
      // Ignore
    }
  }
  try {
    renameSync(tempPath, filePath);
  } catch {
    try {
      writeFileSync(filePath, content, { encoding: 'utf8', mode: 0o600 });
    } finally {
      rmSync(tempPath, { force: true });
    }
  }
  if (process.platform !== 'win32') {
    try {
      chmodSync(filePath, 0o600);
    } catch {
      // Ignore
    }
  }
}

function readJsonSafe<T>(filePath: string, fallback: T): T {
  try {
    if (!existsSync(filePath)) return fallback;
    return JSON.parse(readFileSync(filePath, 'utf8')) as T;
  } catch {
    return fallback;
  }
}

export function hashSecret(secret: string): string {
  return createHash('sha256').update(secret).digest('hex');
}

export function safeCompareStrings(a: string, b: string): boolean {
  const bufA = Buffer.from(a, 'utf8');
  const bufB = Buffer.from(b, 'utf8');
  if (bufA.length !== bufB.length) return false;
  return timingSafeEqual(bufA, bufB);
}

export function loadOrCreateAuth(homeDir: string): HubAuthConfig {
  const authPath = join(homeDir, 'auth.json');
  const existing = readJsonSafe<HubAuthConfig | null>(authPath, null);
  if (existing?.hubId && existing?.apiToken) {
    if (process.platform !== 'win32') {
      try {
        chmodSync(authPath, 0o600);
      } catch {
        // Ignore
      }
    }
    return existing;
  }

  const created: HubAuthConfig = {
    hubId: `hub_${randomBytes(8).toString('hex')}`,
    apiToken: `brem_${randomBytes(24).toString('hex')}`,
    createdAt: new Date().toISOString(),
  };
  writeSecureJson(authPath, created);
  return created;
}

function isChromiumTrustedRecord(record: unknown): record is TrustedProfileRecord {
  if (!record || typeof record !== 'object') return false;
  const r = record as Partial<TrustedProfileRecord> & { browserFamily?: unknown };
  if (typeof r.profileId !== 'string' || !r.profileId) return false;
  if (typeof r.pairingTokenHash !== 'string' || !r.pairingTokenHash) return false;
  if (typeof r.extensionOrigin !== 'string' || !isAllowedExtensionOrigin(r.extensionOrigin)) {
    return false;
  }
  if (r.browserFamily !== undefined && r.browserFamily !== 'chromium') {
    return false;
  }
  return true;
}

export class TrustStore {
  private readonly filePath: string;
  private records: Record<string, TrustedProfileRecord>;

  constructor(homeDir: string) {
    this.filePath = join(homeDir, 'trusted-profiles.json');
    this.records = readJsonSafe<Record<string, TrustedProfileRecord>>(this.filePath, {});
  }

  isTrusted(profileId: string, pairingToken: string | undefined, extensionOrigin: string): boolean {
    if (!pairingToken || !isAllowedExtensionOrigin(extensionOrigin)) return false;
    const record = this.records[profileId];
    if (!isChromiumTrustedRecord(record)) return false;
    if (record.extensionOrigin !== extensionOrigin) return false;
    const candidateHash = hashSecret(pairingToken);
    return safeCompareStrings(record.pairingTokenHash, candidateHash);
  }

  approveProfile(params: {
    profileId: string;
    label: string;
    browserFamily: BrowserFamily;
    extensionOrigin: string;
    pairingToken: string;
  }): TrustedProfileRecord {
    if (!isAllowedExtensionOrigin(params.extensionOrigin)) {
      throw new Error(
        `Unsupported extension origin "${params.extensionOrigin}": only Chrome / Chromium extensions are supported.`,
      );
    }
    const record: TrustedProfileRecord = {
      profileId: params.profileId,
      label: params.label,
      browserFamily: 'chromium',
      extensionOrigin: params.extensionOrigin,
      pairingTokenHash: hashSecret(params.pairingToken),
      pairedAt: new Date().toISOString(),
    };
    this.records[params.profileId] = record;
    this.save();
    return record;
  }

  revokeProfile(profileId: string): boolean {
    if (!this.records[profileId]) return false;
    delete this.records[profileId];
    this.save();
    return true;
  }

  updateProfileLabel(profileId: string, label: string): void {
    const rec = this.records[profileId];
    if (!isChromiumTrustedRecord(rec) || !label || rec.label === label) return;
    rec.label = label;
    this.save();
  }

  listTrusted(): TrustedProfileRecord[] {
    return Object.values(this.records)
      .filter(isChromiumTrustedRecord)
      .map((rec) => ({ ...rec, browserFamily: 'chromium' as const }));
  }

  private save(): void {
    writeSecureJson(this.filePath, this.records);
  }
}

export function writeHubRuntimeInfo(homeDir: string, info: HubRuntimeInfo): void {
  writeSecureJson(join(homeDir, 'hub.json'), info);
}

export function readHubRuntimeInfo(homeDir: string): HubRuntimeInfo | null {
  return readJsonSafe<HubRuntimeInfo | null>(join(homeDir, 'hub.json'), null);
}

export function clearHubRuntimeInfo(homeDir: string, expectedPid?: number): void {
  const filePath = join(homeDir, 'hub.json');
  if (expectedPid != null) {
    const current = readHubRuntimeInfo(homeDir);
    if (current && current.pid !== expectedPid) return;
  }
  rmSync(filePath, { force: true });
}
