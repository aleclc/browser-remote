import { ALLOWED_EXTENSION_ORIGIN_PREFIXES, RESTRICTED_URL_PREFIXES } from './constants.js';

export interface ParsedElementRef {
  raw: string;
  frameId: number;
  refId: number;
  canonical: string;
}

/**
 * Format an element ref into canonical short form:
 * - frameId 0 -> `@e1`
 * - frameId > 0 -> `@f2:e8`
 */
export function formatElementRef(refId: number, frameId = 0): string {
  if (!Number.isInteger(refId) || refId <= 0) {
    throw new Error(`Invalid element refId: ${refId}`);
  }
  if (!frameId || frameId === 0) {
    return `@e${refId}`;
  }
  return `@f${frameId}:e${refId}`;
}

/**
 * Parse any user/LLM ref syntax into `{ frameId, refId, canonical }`:
 * Accepts: `@e5`, `e5`, `5`, `ref=5`, `@f2:e8`, `f2:e8`, `@f2:8`
 */
export function parseElementRef(input: string | number): ParsedElementRef {
  const raw = String(input ?? '').trim();
  if (!raw) {
    throw new Error('Element ref cannot be empty');
  }

  // Cross-frame format: @f2:e8, f2:e8, @f2:8
  const frameMatch = /^@?f(\d+):e?(\d+)$/i.exec(raw);
  if (frameMatch) {
    const frameId = Number.parseInt(frameMatch[1]!, 10);
    const refId = Number.parseInt(frameMatch[2]!, 10);
    if (refId <= 0) throw new Error(`Invalid element ref: "${raw}"`);
    return {
      raw,
      frameId,
      refId,
      canonical: formatElementRef(refId, frameId),
    };
  }

  // Single-frame formats: @e5, e5, ref=5, 5
  const simpleMatch = /^(?:@?e|ref=)?(\d+)$/i.exec(raw);
  if (simpleMatch) {
    const refId = Number.parseInt(simpleMatch[1]!, 10);
    if (refId <= 0) throw new Error(`Invalid element ref: "${raw}"`);
    return {
      raw,
      frameId: 0,
      refId,
      canonical: formatElementRef(refId, 0),
    };
  }

  throw new Error(
    `Invalid element ref "${raw}". Expected formats like "@e1", "e1", or "@f2:e8".`,
  );
}

/**
 * Normalize profile identifiers so `Profile_a1b2c3`, `Profile-a1b2c3`, and `profile_a1b2c3`
 * canonicalize identically for underscore/hyphen compatibility.
 */
export function normalizeProfileKey(value: string): string {
  return value.trim().toLowerCase().replace(/^profile[_-]/, 'profile-').replace(/_/g, '-');
}

export function stripProfilePrefix(value: string): string {
  return value.trim().toLowerCase().replace(/^profile[_-]/, '');
}

export interface MatchableProfile {
  profileId: string;
  label: string;
  authorized: boolean;
  active?: boolean;
}

/**
 * Resolve a target browser profile with full `Profile_xxx` <-> `Profile-xxx` <-> `<xxx>` compatibility.
 */
export function resolveProfileMatch<T extends MatchableProfile>(
  profiles: T[],
  target?: string,
): T {
  const authorized = profiles.filter((p) => p.authorized);
  if (authorized.length === 0) {
    if (profiles.length > 0) {
      const pending = profiles.map((p) => `${p.label} (${p.profileId})`).join(', ');
      throw new Error(
        `Browser connected (${pending}) but not yet paired. Click "Approve & Pair" once in the BrowserRemote extension popup/sidepanel.`,
      );
    }
    throw new Error(
      'No browser connected to BrowserRemote Hub. Open Chrome / Chromium with the BrowserRemote extension enabled.',
    );
  }

  const query = (target ?? '').trim();
  if (!query) {
    if (authorized.length === 1) {
      return authorized[0]!;
    }
    const active = authorized.find((p) => p.active);
    if (active) return active;
    return authorized[0]!;
  }

  const normQuery = normalizeProfileKey(query);
  const strippedQuery = stripProfilePrefix(query);
  const lowerQuery = query.toLowerCase();

  // 1. Exact ID or normalized Profile_xxx / Profile-xxx ID match
  const exactId = authorized.find(
    (p) =>
      p.profileId.toLowerCase() === lowerQuery ||
      normalizeProfileKey(p.profileId) === normQuery,
  );
  if (exactId) return exactId;

  // 2. Exact label or normalized label match
  const exactLabel = authorized.find(
    (p) =>
      p.label.toLowerCase() === lowerQuery ||
      normalizeProfileKey(p.label) === normQuery ||
      stripProfilePrefix(p.label) === strippedQuery,
  );
  if (exactLabel) return exactLabel;

  // 3. Stripped suffix match on profileId (e.g. "a1b2c3" matches "Profile-a1b2c3")
  const suffixMatches = authorized.filter(
    (p) => stripProfilePrefix(p.profileId) === strippedQuery,
  );
  if (suffixMatches.length === 1) return suffixMatches[0]!;

  // 4. Substring match on label or profileId
  const subMatches = authorized.filter(
    (p) =>
      p.label.toLowerCase().includes(lowerQuery) ||
      p.profileId.toLowerCase().includes(lowerQuery) ||
      normalizeProfileKey(p.label).includes(normQuery) ||
      normalizeProfileKey(p.profileId).includes(normQuery),
  );
  if (subMatches.length === 1) return subMatches[0]!;
  if (subMatches.length > 1) {
    const names = subMatches.map((p) => `"${p.label}" (${p.profileId})`).join(', ');
    throw new Error(
      `Ambiguous browser target "${query}" matched multiple profiles: ${names}. Specify exact profileId or label.`,
    );
  }

  const available = authorized.map((p) => `"${p.label}" (${p.profileId})`).join(', ');
  throw new Error(
    `Target browser "${query}" not found. Connected authorized browsers: ${available}.`,
  );
}

/**
 * Validate whether a WebSocket Origin header belongs to a legitimate Chrome / Chromium extension.
 */
export function isAllowedExtensionOrigin(origin: string | undefined): boolean {
  if (!origin || typeof origin !== 'string') return false;
  const trimmed = origin.trim().toLowerCase();
  const matchedPrefix = ALLOWED_EXTENSION_ORIGIN_PREFIXES.find((prefix) =>
    trimmed.startsWith(prefix),
  );
  if (!matchedPrefix) return false;
  const host = trimmed.slice(matchedPrefix.length);
  return /^[a-z0-9_-]+$/.test(host);
}

/**
 * Check if a URL is a browser-internal restricted page where content scripts cannot run.
 */
export function isRestrictedBrowserUrl(url: string | undefined): boolean {
  if (!url) return false;
  const lower = url.trim().toLowerCase();
  if (lower === 'about:blank') return false;
  return RESTRICTED_URL_PREFIXES.some((prefix) => lower.startsWith(prefix));
}

/**
 * Check if a URL matches any sensitive domain blocklist pattern.
 * Supports:
 * - `*.example.com` (matches `sub.example.com` and `example.com`)
 * - `vault.bitwarden.com` (exact hostname match)
 * - `localhost:3000` (host:port match)
 */
export function isUrlBlockedByList(
  url: string | undefined,
  blocklist: readonly string[],
): { blocked: boolean; matchedPattern?: string } {
  if (!url || !blocklist || blocklist.length === 0) {
    return { blocked: false };
  }
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    return { blocked: false };
  }

  const hostname = parsed.hostname.toLowerCase();
  const hostWithPort = parsed.host.toLowerCase();

  for (const rawPattern of blocklist) {
    const pattern = rawPattern.trim().toLowerCase();
    if (!pattern) continue;

    if (pattern.startsWith('*.')) {
      const baseDomain = pattern.slice(2);
      if (hostname === baseDomain || hostname.endsWith(`.${baseDomain}`)) {
        return { blocked: true, matchedPattern: rawPattern };
      }
    } else if (pattern.includes(':')) {
      if (hostWithPort === pattern) {
        return { blocked: true, matchedPattern: rawPattern };
      }
    } else if (hostname === pattern) {
      return { blocked: true, matchedPattern: rawPattern };
    }
  }

  return { blocked: false };
}
