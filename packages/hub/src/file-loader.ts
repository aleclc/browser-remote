import { execFileSync } from 'node:child_process';
import {
  closeSync,
  constants,
  fstatSync,
  lstatSync,
  openSync,
  readSync,
  readlinkSync,
  realpathSync,
} from 'node:fs';
import { homedir } from 'node:os';
import { basename, delimiter, dirname, extname, posix, resolve, win32 } from 'node:path';
import type { UploadedFilePayload } from '@browser-remote/protocol';

export const MAX_INLINE_UPLOAD_BYTES = 30 * 1024 * 1024; // 30 MB per file for L1 DataTransfer
export const MAX_TOTAL_INLINE_UPLOAD_BYTES = 45 * 1024 * 1024; // 45 MB raw (~60 MB base64, safely under 64 MB WS maxPayload)
export const MAX_UPLOAD_FILES_PER_CALL = 20;
export const UPLOAD_PATH_BLOCKED_CODE = 'UPLOAD_PATH_BLOCKED';

const MAX_SYMLINK_HOPS = 40;
const DARWIN_UF_HIDDEN = 0x8000;
const DARWIN_UF_HIDDEN_EXEMPT_ANCESTORS = new Set([
  '/',
  '/private',
  '/tmp',
  '/var',
  '/volumes',
  '/opt',
  '/usr',
]);

const MIME_BY_EXT: Record<string, string> = {
  '.txt': 'text/plain',
  '.md': 'text/markdown',
  '.html': 'text/html',
  '.htm': 'text/html',
  '.css': 'text/css',
  '.js': 'text/javascript',
  '.json': 'application/json',
  '.csv': 'text/csv',
  '.xml': 'application/xml',
  '.pdf': 'application/pdf',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.gif': 'image/gif',
  '.webp': 'image/webp',
  '.svg': 'image/svg+xml',
  '.mp4': 'video/mp4',
  '.mov': 'video/quicktime',
  '.webm': 'video/webm',
  '.m4v': 'video/x-m4v',
  '.avi': 'video/x-msvideo',
  '.mp3': 'audio/mpeg',
  '.wav': 'audio/wav',
  '.m4a': 'audio/mp4',
  '.zip': 'application/zip',
  '.doc': 'application/msword',
  '.docx': 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  '.xls': 'application/vnd.ms-excel',
  '.xlsx': 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
};

const HUB_PROTECTED_STATE_FILES = new Set([
  'auth.json',
  'trusted-profiles.json',
  'hub.json',
  'hub.sock',
]);

const SENSITIVE_FILE_BASENAMES = new Set([
  'id_rsa',
  'id_ed25519',
  'id_ed25519_sk',
  'id_ecdsa',
  'id_ecdsa_sk',
  'id_dsa',
  'id_xmss',
  'authorized_keys',
  'known_hosts',
  '_netrc',
  'htpasswd',
  'master.passwd',
  'ntuser.dat',
  'key4.db',
  'cookies.sqlite',
]);

const SENSITIVE_FILE_EXTENSIONS = new Set([
  '.pem',
  '.key',
  '.p12',
  '.pfx',
  '.pkcs12',
  '.jks',
  '.keystore',
  '.kdbx',
  '.kdb',
  '.keychain',
  '.keychain-db',
  '.ppk',
  '.ovpn',
  '.p8',
  '.env',
]);

const SENSITIVE_BUNDLE_DIR_SUFFIXES = ['.opvault', '.agilekeychain'];

const SENSITIVE_DOTENV_VARIANT_RE =
  /\.env\.(local|prod|production|dev|development|staging|test|secret|secrets|private)$/i;

const DARWIN_BLOCKED_SYSTEM_DIRS = [
  '/etc',
  '/System',
  '/Library',
  '/bin',
  '/sbin',
  '/usr/bin',
  '/usr/sbin',
  '/usr/libexec',
  '/usr/lib',
  '/usr/local/etc',
  '/opt/homebrew/etc',
  '/dev',
  '/cores',
  '/proc',
  '/sys',
  '/boot',
  '/root',
];

const DARWIN_PRIVATE_ALLOWED_SUBDIRS = [
  '/private/tmp',
  '/private/var/tmp',
  '/private/var/folders',
];

const DARWIN_VAR_ALLOWED_SUBDIRS = ['/var/tmp', '/var/folders'];

const LINUX_BLOCKED_SYSTEM_DIRS = [
  '/etc',
  '/bin',
  '/sbin',
  '/usr/bin',
  '/usr/sbin',
  '/usr/libexec',
  '/usr/lib',
  '/usr/local/etc',
  '/dev',
  '/proc',
  '/sys',
  '/boot',
  '/root',
  '/run',
  '/var/log',
  '/var/run',
  '/var/lib',
  '/var/backups',
  '/var/mail',
  '/var/spool',
  '/var/db',
  '/var/root',
  '/var/audit',
  '/var/cache',
  '/var/crash',
];

export interface UploadFileLoaderOptions {
  /** Hub state directory (protects auth.json / trusted-profiles.json even outside ~/.browser-remote). */
  hubHomeDir?: string;
  /** Override user home directory (defaults to os.homedir()). */
  homeDir?: string;
  /** Override platform for policy evaluation (defaults to process.platform). */
  platform?: NodeJS.Platform;
  /** Optional allowlist of root directories. Also configurable via BROWSER_REMOTE_UPLOAD_ALLOWED_ROOTS. */
  allowedRoots?: readonly string[];
  /** Maximum number of files allowed in a single upload call. */
  maxFiles?: number;
  /** Maximum per-file size in bytes for L1 inline base64 hydration. */
  maxInlineBytesPerFile?: number;
  /** Maximum combined inline base64 size in bytes across all files in one call. */
  maxTotalInlineBytes?: number;
  /** Whether to hydrate inline base64 bytes (set false for L2 CDP uploads that use resolvedPaths directly). */
  includeInlineBytes?: boolean;
  /**
   * When true (used for `engine: "auto"` when L2 CDP is available), skip inline base64 hydration
   * cleanly (returning `uploadedFiles: []` instead of partial payloads or throwing) if any file
   * exceeds `maxInlineBytesPerFile` or the combined batch exceeds `maxTotalInlineBytes`.
   * Security path/symlink/UF_HIDDEN/regular-file checks still run unconditionally on every file.
   */
  allowSkipInlineOnLimit?: boolean;
}

interface InternalValidationOptions extends UploadFileLoaderOptions {
  checkAllowedRoots?: boolean;
}

function createUploadBlockedError(message: string): Error & { code: string } {
  const err = new Error(message) as Error & { code: string };
  err.code = UPLOAD_PATH_BLOCKED_CODE;
  return err;
}

function tryRealpath(p: string): string | null {
  try {
    return realpathSync(p);
  } catch {
    return null;
  }
}

function tryLstat(p: string) {
  try {
    return lstatSync(p);
  } catch {
    return null;
  }
}

function expandTilde(rawPath: string, userHome: string, platform: NodeJS.Platform): string {
  if (rawPath === '~') return userHome;
  if (rawPath.startsWith('~/')) {
    return (platform === 'win32' ? win32 : posix).join(userHome, rawPath.slice(2));
  }
  if (platform === 'win32' && rawPath.startsWith('~\\')) {
    return win32.join(userHome, rawPath.slice(2));
  }
  return rawPath;
}

function resolveCandidatePath(
  rawPath: string,
  userHome: string,
  platform: NodeJS.Platform,
): string {
  const expanded = expandTilde(rawPath, userHome, platform);
  if (platform === process.platform) {
    return resolve(expanded);
  }
  if (platform === 'win32') {
    const driveMatch = /^([a-zA-Z]:)/.exec(userHome);
    const defaultRoot = driveMatch ? `${driveMatch[1]}\\` : 'C:\\';
    // `win32.isAbsolute('\\Windows\\System32')` is true even without a drive letter;
    // resolve root-relative / drive-relative paths so they always carry a concrete drive prefix.
    if (/^[a-zA-Z]:[/\\]/.test(expanded)) {
      return win32.normalize(expanded);
    }
    return win32.resolve(defaultRoot, expanded);
  }
  if (posix.isAbsolute(expanded)) {
    return posix.normalize(expanded);
  }
  return posix.resolve('/', expanded);
}

function normalizeForCompare(filePath: string, platform: NodeJS.Platform): string {
  const caseInsensitive = platform === 'darwin' || platform === 'win32';
  let norm = filePath.normalize('NFC');
  if (platform === 'win32') {
    norm = norm.replace(/\\/g, '/');
  }
  if (caseInsensitive) {
    norm = norm.toLowerCase();
  }
  while (norm.length > 1 && norm.endsWith('/')) {
    if (platform === 'win32' && /^[a-z]:\/$/i.test(norm)) break;
    norm = norm.slice(0, -1);
  }
  return norm;
}

function isPathEqualOrInside(
  targetPath: string,
  parentDir: string,
  platform: NodeJS.Platform,
): boolean {
  const normTarget = normalizeForCompare(targetPath, platform);
  const normParent = normalizeForCompare(parentDir, platform);
  if (normTarget === normParent) return true;
  const prefix = normParent.endsWith('/') ? normParent : `${normParent}/`;
  return normTarget.startsWith(prefix);
}

function expandPathVariants(
  rawDir: string,
  userHome: string,
  platform: NodeJS.Platform,
): string[] {
  const resolved = resolveCandidatePath(rawDir, userHome, platform);
  const variants = [resolved];
  if (platform === process.platform) {
    const real = tryRealpath(resolved);
    if (real && real !== resolved) {
      variants.push(real);
    }
  }
  return variants;
}

function parseConfiguredAllowedRoots(
  options: UploadFileLoaderOptions | undefined,
  userHome: string,
  platform: NodeJS.Platform,
): string[] {
  const rawRoots =
    options?.allowedRoots !== undefined
      ? options.allowedRoots
      : process.env.BROWSER_REMOTE_UPLOAD_ALLOWED_ROOTS
        ? process.env.BROWSER_REMOTE_UPLOAD_ALLOWED_ROOTS.split(
            platform === process.platform ? delimiter : platform === 'win32' ? ';' : ':',
          )
        : [];

  const expanded: string[] = [];
  for (const raw of rawRoots) {
    const trimmed = raw.trim();
    if (!trimmed) continue;
    for (const v of expandPathVariants(trimmed, userHome, platform)) {
      if (!expanded.includes(v)) {
        expanded.push(v);
      }
    }
  }
  return expanded;
}

function assertAllowedRoots(
  candidatePath: string,
  allowedRoots: readonly string[],
  platform: NodeJS.Platform,
): void {
  if (allowedRoots.length === 0) return;
  const matched = allowedRoots.some((root) => isPathEqualOrInside(candidatePath, root, platform));
  if (!matched) {
    throw createUploadBlockedError(
      `Upload blocked: path is outside configured allowed upload directories: ${candidatePath}`,
    );
  }
}

function isDarwinUserLibraryRoot(
  candidatePath: string,
  homeVariants: readonly string[],
): boolean {
  const norm = normalizeForCompare(candidatePath, 'darwin');
  if (/^\/users\/[^/]+\/library$/.test(norm)) {
    return true;
  }
  return homeVariants.some(
    (home) => normalizeForCompare(posix.join(home, 'Library'), 'darwin') === norm,
  );
}

function isDarwinAllowedCloudLibraryPath(
  candidatePath: string,
  homeVariants: readonly string[],
): boolean {
  for (const home of homeVariants) {
    const libDir = posix.join(home, 'Library');
    if (
      isPathEqualOrInside(candidatePath, posix.join(libDir, 'CloudStorage'), 'darwin') ||
      isPathEqualOrInside(
        candidatePath,
        posix.join(libDir, 'Mobile Documents', 'com~apple~CloudDocs'),
        'darwin',
      )
    ) {
      return true;
    }
  }
  const norm = normalizeForCompare(candidatePath, 'darwin');
  const match = /^\/users\/([^/]+)\/library(?:\/(.*))?$/.exec(norm);
  if (!match) return false;
  const sub = match[2] ?? '';
  return (
    sub === 'cloudstorage' ||
    sub.startsWith('cloudstorage/') ||
    sub === 'mobile documents/com~apple~clouddocs' ||
    sub.startsWith('mobile documents/com~apple~clouddocs/')
  );
}

function isDarwinUserLibraryBlocked(
  candidatePath: string,
  homeVariants: readonly string[],
): boolean {
  if (isDarwinAllowedCloudLibraryPath(candidatePath, homeVariants)) {
    return false;
  }
  for (const home of homeVariants) {
    const libDir = posix.join(home, 'Library');
    if (isPathEqualOrInside(candidatePath, libDir, 'darwin')) {
      return true;
    }
  }

  // Also protect other macOS user accounts' ~/Library (e.g. /Users/<other>/Library/...)
  const norm = normalizeForCompare(candidatePath, 'darwin');
  if (/^\/users\/([^/]+)\/library(?:\/(.*))?$/.test(norm)) {
    return true;
  }

  return false;
}

function isWindowsAppDataBlocked(
  candidatePath: string,
  homeVariants: readonly string[],
): boolean {
  for (const home of homeVariants) {
    const appDataDir = win32.join(home, 'AppData');
    const appDataTemp = win32.join(appDataDir, 'Local', 'Temp');
    if (
      isPathEqualOrInside(candidatePath, appDataDir, 'win32') &&
      !isPathEqualOrInside(candidatePath, appDataTemp, 'win32')
    ) {
      return true;
    }
  }

  // Also protect any other Windows user account's AppData on any drive (e.g. C:\Users\other\AppData\...)
  const norm = normalizeForCompare(candidatePath, 'win32');
  const match = /^[a-z]:\/users\/[^/]+\/appdata(?:\/(.*))?$/.exec(norm);
  if (match) {
    const sub = match[1] ?? '';
    const isAllowedTemp = sub === 'local/temp' || sub.startsWith('local/temp/');
    if (!isAllowedTemp) {
      return true;
    }
  }

  return false;
}

function assertRawPathSyntax(rawPath: string, platform: NodeJS.Platform): void {
  if (typeof rawPath !== 'string' || rawPath.trim().length === 0) {
    throw createUploadBlockedError('Upload blocked: file path must be a non-empty string.');
  }
  if (rawPath.includes('\0')) {
    throw createUploadBlockedError('Upload blocked: file path contains a NUL byte.');
  }
  const trimmed = rawPath.trim();
  if (/^file:\/\//i.test(trimmed)) {
    throw createUploadBlockedError(
      'Upload blocked: file:// URLs are not allowed; provide a local filesystem path.',
    );
  }
  if (platform === 'win32' && (/^\\\\/.test(trimmed) || /^\/\//.test(trimmed))) {
    throw createUploadBlockedError(`Upload blocked: UNC network paths are not allowed: ${rawPath}`);
  }
}

function readMacOsFlagsBatch(paths: readonly string[]): number[] | null {
  if (paths.length === 0) return [];
  try {
    const stdout = execFileSync('/usr/bin/stat', ['-f', '%f', ...paths], {
      encoding: 'utf8',
      timeout: 2000,
      stdio: ['ignore', 'pipe', 'ignore'],
    });
    const lines = stdout.trim().split('\n');
    if (lines.length !== paths.length) return null;
    const flags: number[] = [];
    for (const line of lines) {
      const parsed = Number.parseInt(line.trim(), 10);
      if (Number.isNaN(parsed)) return null;
      flags.push(parsed);
    }
    return flags;
  } catch {
    return null;
  }
}

function assertNotMacOsHiddenFlag(
  candidatePaths: readonly string[],
  homeVariants: readonly string[],
  platform: NodeJS.Platform,
): void {
  if (process.platform !== 'darwin' || platform !== 'darwin') return;

  const toCheck: string[] = [];
  const seen = new Set<string>();

  for (const candidate of candidatePaths) {
    if (!candidate || !candidate.startsWith('/')) continue;
    const isAllowedCloud = isDarwinAllowedCloudLibraryPath(candidate, homeVariants);
    let cur = candidate;
    while (cur && cur !== '/') {
      const normCur = normalizeForCompare(cur, 'darwin');
      if (
        !DARWIN_UF_HIDDEN_EXEMPT_ANCESTORS.has(normCur) &&
        !(isAllowedCloud && isDarwinUserLibraryRoot(cur, homeVariants)) &&
        !seen.has(cur) &&
        tryLstat(cur) !== null
      ) {
        seen.add(cur);
        toCheck.push(cur);
      }
      const parent = posix.dirname(cur);
      if (parent === cur) break;
      cur = parent;
    }
  }

  if (toCheck.length === 0) return;

  const batchFlags = readMacOsFlagsBatch(toCheck);
  if (batchFlags) {
    for (let i = 0; i < toCheck.length; i++) {
      if ((batchFlags[i]! & DARWIN_UF_HIDDEN) !== 0) {
        throw createUploadBlockedError(
          `Upload blocked: macOS hidden file or directory (UF_HIDDEN) is not allowed: ${toCheck[i]}`,
        );
      }
    }
    return;
  }

  // Fallback per-path check if a concurrent unlink caused the batch `stat` call to fail
  for (const p of toCheck) {
    const single = readMacOsFlagsBatch([p]);
    if (single && (single[0]! & DARWIN_UF_HIDDEN) !== 0) {
      throw createUploadBlockedError(
        `Upload blocked: macOS hidden file or directory (UF_HIDDEN) is not allowed: ${p}`,
      );
    }
  }
}

/**
 * Validates a local file path against BrowserRemote upload security policies:
 * 1. Blocks dot-prefixed hidden files and directories (e.g. .env, .ssh, .git, .DS_Store, .browser-remote)
 * 2. Blocks sensitive OS/system directories (/etc, /private/etc, /System, /Library, /var/db, C:\Windows, etc.)
 * 3. Blocks macOS user ~/Library (except CloudStorage & iCloud Drive CloudDocs) and Windows ~/AppData (except Temp)
 * 4. Blocks BrowserRemote Hub state files (auth.json, trusted-profiles.json, hub.json, hub.sock & temp files)
 * 5. Blocks sensitive private key / keystore / vault filenames, extensions & macOS password-vault bundles
 * 6. Enforces optional allowlist roots (options.allowedRoots / BROWSER_REMOTE_UPLOAD_ALLOWED_ROOTS)
 */
export function validateUploadFilePath(
  rawOrResolvedPath: string,
  options?: InternalValidationOptions,
): string {
  const platform = options?.platform ?? process.platform;
  assertRawPathSyntax(rawOrResolvedPath, platform);

  const userHome = options?.homeDir ?? homedir();
  const normalizedPath = resolveCandidatePath(rawOrResolvedPath, userHome, platform);
  const pathMod = platform === 'win32' ? win32 : posix;

  // 1. Block ANY dot-prefixed hidden file/directory segment, Windows NTFS ADS (`:`),
  //    and password-manager bundle directories (`.opvault`, `.agilekeychain`) anywhere in the path
  const segments =
    platform === 'win32' ? normalizedPath.split(/[/\\]+/) : normalizedPath.split('/');
  for (const seg of segments) {
    if (!seg) continue;
    if (platform === 'win32' && /^[a-zA-Z]:$/.test(seg)) continue;
    if (platform === 'win32' && seg.includes(':')) {
      throw createUploadBlockedError(
        `Upload blocked: Windows alternate data stream path segment "${seg}" is not allowed: ${normalizedPath}`,
      );
    }
    if (seg.startsWith('.')) {
      throw createUploadBlockedError(
        `Upload blocked: hidden dot-prefixed file or directory "${seg}" is not allowed: ${normalizedPath}`,
      );
    }
    const segLower = seg.toLowerCase();
    if (SENSITIVE_BUNDLE_DIR_SUFFIXES.some((suffix) => segLower.endsWith(suffix))) {
      throw createUploadBlockedError(
        `Upload blocked: password vault bundle "${seg}" is not allowed: ${normalizedPath}`,
      );
    }
  }

  // 2. Block BrowserRemote Hub internal state files even if BROWSER_REMOTE_HOME is non-hidden
  if (options?.hubHomeDir) {
    const hubDirVariants = expandPathVariants(options.hubHomeDir, userHome, platform);
    const baseLower = pathMod.basename(normalizedPath).toLowerCase();
    const isProtectedHubStateFile =
      HUB_PROTECTED_STATE_FILES.has(baseLower) ||
      baseLower.startsWith('auth.json.') ||
      baseLower.startsWith('trusted-profiles.json.') ||
      baseLower.startsWith('hub.json.');
    if (
      isProtectedHubStateFile &&
      hubDirVariants.some((dir) => isPathEqualOrInside(normalizedPath, dir, platform))
    ) {
      throw createUploadBlockedError(
        `Upload blocked: BrowserRemote internal state file "${baseLower}" cannot be uploaded: ${normalizedPath}`,
      );
    }
  }

  // 3. Block sensitive OS & user directories
  const homeVariants = expandPathVariants(userHome, userHome, platform);

  if (platform === 'darwin') {
    for (const sysDir of DARWIN_BLOCKED_SYSTEM_DIRS) {
      if (isPathEqualOrInside(normalizedPath, sysDir, 'darwin')) {
        throw createUploadBlockedError(
          `Upload blocked: system directory "${sysDir}" is not allowed: ${normalizedPath}`,
        );
      }
    }
    if (
      isPathEqualOrInside(normalizedPath, '/private', 'darwin') &&
      !DARWIN_PRIVATE_ALLOWED_SUBDIRS.some((allowed) =>
        isPathEqualOrInside(normalizedPath, allowed, 'darwin'),
      )
    ) {
      throw createUploadBlockedError(
        `Upload blocked: protected macOS /private system path is not allowed: ${normalizedPath}`,
      );
    }
    if (
      isPathEqualOrInside(normalizedPath, '/var', 'darwin') &&
      !DARWIN_VAR_ALLOWED_SUBDIRS.some((allowed) =>
        isPathEqualOrInside(normalizedPath, allowed, 'darwin'),
      )
    ) {
      throw createUploadBlockedError(
        `Upload blocked: protected system /var path is not allowed: ${normalizedPath}`,
      );
    }
    if (isDarwinUserLibraryBlocked(normalizedPath, homeVariants)) {
      throw createUploadBlockedError(
        `Upload blocked: hidden macOS user Library path is not allowed: ${normalizedPath}`,
      );
    }
  } else if (platform === 'win32') {
    const normWin = normalizeForCompare(normalizedPath, 'win32');
    if (
      /^[a-z]:\/(windows|programdata|program files|program files \(x86\))(?:\/|$)/.test(normWin)
    ) {
      throw createUploadBlockedError(
        `Upload blocked: Windows system directory is not allowed: ${normalizedPath}`,
      );
    }
    const systemRoot = process.env.SystemRoot;
    if (systemRoot && isPathEqualOrInside(normalizedPath, systemRoot, 'win32')) {
      throw createUploadBlockedError(
        `Upload blocked: system directory "${systemRoot}" is not allowed: ${normalizedPath}`,
      );
    }
    if (isWindowsAppDataBlocked(normalizedPath, homeVariants)) {
      throw createUploadBlockedError(
        `Upload blocked: sensitive Windows AppData path is not allowed: ${normalizedPath}`,
      );
    }
  } else {
    for (const sysDir of LINUX_BLOCKED_SYSTEM_DIRS) {
      if (isPathEqualOrInside(normalizedPath, sysDir, platform)) {
        throw createUploadBlockedError(
          `Upload blocked: system directory "${sysDir}" is not allowed: ${normalizedPath}`,
        );
      }
    }
  }

  // 4. Block sensitive credential / private key / password vault basenames & extensions
  const rawBase = pathMod.basename(normalizedPath);
  const cleanedBase =
    platform === 'win32' ? rawBase.replace(/[. ]+$/, '').toLowerCase() : rawBase.toLowerCase();
  if (SENSITIVE_FILE_BASENAMES.has(cleanedBase)) {
    throw createUploadBlockedError(
      `Upload blocked: sensitive credential file "${rawBase}" is not allowed: ${normalizedPath}`,
    );
  }

  const ext = pathMod.extname(cleanedBase).toLowerCase();
  if (ext && SENSITIVE_FILE_EXTENSIONS.has(ext)) {
    throw createUploadBlockedError(
      `Upload blocked: sensitive key/credential file extension "${ext}" is not allowed: ${normalizedPath}`,
    );
  }
  if (SENSITIVE_DOTENV_VARIANT_RE.test(cleanedBase)) {
    throw createUploadBlockedError(
      `Upload blocked: sensitive environment file "${rawBase}" is not allowed: ${normalizedPath}`,
    );
  }

  // 5. Enforce optional allowlist roots
  if (options?.checkAllowedRoots !== false) {
    const allowedRoots = parseConfiguredAllowedRoots(options, userHome, platform);
    assertAllowedRoots(normalizedPath, allowedRoots, platform);
  }

  return normalizedPath;
}

export function inferMimeType(filePath: string): string {
  const ext = extname(filePath).toLowerCase();
  return MIME_BY_EXT[ext] ?? 'application/octet-stream';
}

export function readFdBounded(
  fd: number,
  maxBytes: number,
  returnNullOnOverflow = false,
): Buffer | null {
  if (maxBytes < 0) {
    if (returnNullOnOverflow) {
      return null;
    }
    throw createUploadBlockedError(
      `Upload blocked: inline file size exceeded limit during read (${maxBytes} bytes).`,
    );
  }
  const chunks: Buffer[] = [];
  let total = 0;
  const chunkSize = Math.min(Math.max(maxBytes + 1, 1), 256 * 1024);
  const scratch = Buffer.allocUnsafe(chunkSize);
  while (true) {
    const toRead = Math.min(scratch.length, maxBytes - total + 1);
    const bytesRead = readSync(fd, scratch, 0, toRead, null);
    if (bytesRead === 0) break;
    total += bytesRead;
    if (total > maxBytes) {
      if (returnNullOnOverflow) {
        return null;
      }
      throw createUploadBlockedError(
        `Upload blocked: inline file size exceeded limit during read (${maxBytes} bytes).`,
      );
    }
    chunks.push(Buffer.from(scratch.subarray(0, bytesRead)));
  }
  if (chunks.length === 0) return Buffer.alloc(0);
  return chunks.length === 1 ? chunks[0]! : Buffer.concat(chunks, total);
}

/**
 * When `realpathSync(absPath)` fails (e.g. ENOENT, ENOTDIR, EACCES), canonicalize any
 * dangling symlink targets and deepest existing ancestor before reporting "not found" / access
 * errors. This prevents existence oracles through symlinked directories (e.g. `link -> ~/.ssh`,
 * `/Volumes/Macintosh HD/Users/.../Library/...`) or `chflags hidden` parent folders.
 */
function validateUnresolvableCandidate(
  absPath: string,
  options: UploadFileLoaderOptions | undefined,
  platform: NodeJS.Platform,
  userHome: string,
  homeVariants: readonly string[],
  allowedRoots: readonly string[],
): void {
  const existingCheckPaths: string[] = [absPath];
  let cur = absPath;

  for (let hop = 0; hop < MAX_SYMLINK_HOPS; hop++) {
    const st = tryLstat(cur);
    if (!st) break;
    if (!st.isSymbolicLink()) break;

    assertNotMacOsHiddenFlag([cur], homeVariants, platform);
    let linkTarget: string;
    try {
      linkTarget = readlinkSync(cur);
    } catch {
      break;
    }
    const nextPath = resolve(dirname(cur), linkTarget);
    validateUploadFilePath(nextPath, {
      ...options,
      platform,
      homeDir: userHome,
      checkAllowedRoots: false,
    });
    cur = nextPath;
    existingCheckPaths.push(cur);
    if (hop === MAX_SYMLINK_HOPS - 1) {
      throw createUploadBlockedError(
        `Upload blocked: too many symlink levels while resolving ${absPath}`,
      );
    }
  }

  // Canonicalize the deepest existing ancestor so symlinks in parent directories (including
  // `/Volumes/Macintosh HD` or `dirLink -> ~/.ssh`) are evaluated before surfacing ENOENT/EACCES.
  const trailingSegments: string[] = [];
  let ancestor = cur;
  let realAncestor: string | null = null;
  while (true) {
    realAncestor = tryRealpath(ancestor);
    if (realAncestor) break;
    const parent = dirname(ancestor);
    if (parent === ancestor) break;
    trailingSegments.unshift(basename(ancestor));
    ancestor = parent;
  }

  if (realAncestor) {
    const virtualCanonical =
      trailingSegments.length > 0 ? resolve(realAncestor, ...trailingSegments) : realAncestor;
    validateUploadFilePath(virtualCanonical, {
      ...options,
      platform,
      homeDir: userHome,
      allowedRoots,
      checkAllowedRoots: true,
    });
    existingCheckPaths.push(ancestor, realAncestor);
  } else {
    assertAllowedRoots(cur, allowedRoots, platform);
  }

  assertNotMacOsHiddenFlag(existingCheckPaths, homeVariants, platform);
  assertAllowedRoots(absPath, allowedRoots, platform);
}

export function loadLocalFilesForUpload(
  files: string[],
  options?: UploadFileLoaderOptions,
): {
  resolvedPaths: string[];
  uploadedFiles: UploadedFilePayload[];
} {
  const platform = options?.platform ?? process.platform;
  const userHome = options?.homeDir ?? homedir();
  const maxFiles = options?.maxFiles ?? MAX_UPLOAD_FILES_PER_CALL;
  const maxInlineBytesPerFile = options?.maxInlineBytesPerFile ?? MAX_INLINE_UPLOAD_BYTES;
  const maxTotalInlineBytes = options?.maxTotalInlineBytes ?? MAX_TOTAL_INLINE_UPLOAD_BYTES;
  const includeInlineBytes = options?.includeInlineBytes ?? true;
  const allowSkipInlineOnLimit = options?.allowSkipInlineOnLimit ?? false;
  const allowedRoots = parseConfiguredAllowedRoots(options, userHome, platform);
  const homeVariants = expandPathVariants(userHome, userHome, platform);

  if (!Array.isArray(files) || files.length === 0) {
    throw new Error('Upload requires at least one local file path.');
  }
  if (files.length > maxFiles) {
    throw createUploadBlockedError(
      `Upload blocked: too many files (${files.length} exceeds limit of ${maxFiles}).`,
    );
  }

  const validatedEntries: Array<{ absPath: string; realPath: string; preSize: number }> = [];
  let preTotalSize = 0;
  let allPreWithinPerFile = true;

  for (const rawPath of files) {
    // 1. Validate lexical path BEFORE touching the filesystem (prevents existence oracle
    //    and blocks symlinks nested inside hidden directories)
    const absPath = validateUploadFilePath(rawPath, {
      ...options,
      platform,
      homeDir: userHome,
      checkAllowedRoots: false,
    });

    // 2. Resolve canonical path through all symlinks
    let realPath: string;
    try {
      realPath = realpathSync(absPath);
    } catch (err) {
      const code = (err as NodeJS.ErrnoException)?.code;
      if (code === 'ELOOP') {
        throw createUploadBlockedError(`Upload blocked: symlink loop detected at ${absPath}`);
      }
      validateUnresolvableCandidate(absPath, options, platform, userHome, homeVariants, allowedRoots);
      if (code === 'ENOENT' || code === 'ENOTDIR') {
        throw new Error(`Upload file not found: ${absPath}`);
      }
      throw new Error(
        `Cannot access upload file "${absPath}": ${err instanceof Error ? err.message : String(err)}`,
      );
    }

    // 3. Re-validate canonical symlink-resolved path against ALL rules + allowedRoots + macOS UF_HIDDEN
    validateUploadFilePath(realPath, {
      ...options,
      platform,
      homeDir: userHome,
      allowedRoots,
      checkAllowedRoots: true,
    });
    assertNotMacOsHiddenFlag([absPath, realPath], homeVariants, platform);

    // 4. Reject non-regular files (directories, FIFOs, sockets, device nodes) before opening
    let preStats;
    try {
      preStats = lstatSync(realPath);
    } catch {
      throw new Error(`Upload file not found: ${absPath}`);
    }
    if (preStats.isSymbolicLink()) {
      throw createUploadBlockedError(
        `Upload blocked: unexpected symlink race detected at ${realPath}`,
      );
    }
    if (!preStats.isFile()) {
      throw new Error(`Upload path is not a regular file: ${realPath}`);
    }

    if (preStats.size > maxInlineBytesPerFile) {
      allPreWithinPerFile = false;
    }
    preTotalSize += preStats.size;
    validatedEntries.push({ absPath, realPath, preSize: preStats.size });
  }

  const resolvedPaths: string[] = [];
  const uploadedFiles: UploadedFilePayload[] = [];
  let totalInlineBytes = 0;
  let shouldHydrateInline =
    includeInlineBytes &&
    allPreWithinPerFile &&
    (!allowSkipInlineOnLimit || preTotalSize <= maxTotalInlineBytes);

  // 5. Open each validated file with O_NOFOLLOW + O_NONBLOCK to close TOCTOU symlink/FIFO races,
  //    then fstat + bounded read from fd
  const openFlags =
    constants.O_RDONLY |
    (constants.O_NOFOLLOW ?? 0) |
    (platform !== 'win32' ? (constants.O_NONBLOCK ?? 0) : 0);

  for (const { absPath, realPath } of validatedEntries) {
    let fd: number | null = null;
    try {
      try {
        fd = openSync(realPath, openFlags);
      } catch (err) {
        const code = (err as NodeJS.ErrnoException)?.code;
        if (code === 'ELOOP') {
          throw createUploadBlockedError(
            `Upload blocked: symlink race detected at ${realPath}`,
          );
        }
        if (code === 'ENOENT' || code === 'ENOTDIR') {
          throw new Error(`Upload file not found: ${absPath}`);
        }
        if (code === 'EISDIR') {
          throw new Error(`Upload path is not a regular file: ${realPath}`);
        }
        throw new Error(
          `Cannot open upload file "${realPath}": ${err instanceof Error ? err.message : String(err)}`,
        );
      }

      const stats = fstatSync(fd);
      if (!stats.isFile()) {
        throw new Error(`Upload path is not a regular file: ${realPath}`);
      }

      resolvedPaths.push(realPath);

      if (shouldHydrateInline) {
        if (allowSkipInlineOnLimit) {
          if (
            stats.size > maxInlineBytesPerFile ||
            totalInlineBytes + stats.size > maxTotalInlineBytes
          ) {
            shouldHydrateInline = false;
            uploadedFiles.length = 0;
          } else {
            const remainingBudget = Math.min(
              maxInlineBytesPerFile,
              maxTotalInlineBytes - totalInlineBytes,
            );
            const bytes = readFdBounded(fd, remainingBudget, true);
            if (bytes === null) {
              shouldHydrateInline = false;
              uploadedFiles.length = 0;
            } else {
              totalInlineBytes += bytes.length;
              uploadedFiles.push({
                name: basename(realPath),
                mimeType: inferMimeType(realPath),
                base64: bytes.toString('base64'),
                size: bytes.length,
              });
            }
          }
        } else if (stats.size > maxInlineBytesPerFile) {
          shouldHydrateInline = false;
          uploadedFiles.length = 0;
        } else {
          if (totalInlineBytes + stats.size > maxTotalInlineBytes) {
            throw createUploadBlockedError(
              `Upload blocked: combined inline file size exceeds limit (${maxTotalInlineBytes} bytes).`,
            );
          }
          const remainingBudget = Math.min(
            maxInlineBytesPerFile,
            maxTotalInlineBytes - totalInlineBytes,
          );
          const bytes = readFdBounded(fd, remainingBudget)!;
          totalInlineBytes += bytes.length;
          uploadedFiles.push({
            name: basename(realPath),
            mimeType: inferMimeType(realPath),
            base64: bytes.toString('base64'),
            size: bytes.length,
          });
        }
      }
    } finally {
      if (fd !== null) {
        try {
          closeSync(fd);
        } catch {
          // Ignore close errors
        }
      }
    }
  }

  return { resolvedPaths, uploadedFiles };
}
