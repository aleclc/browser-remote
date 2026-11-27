import { createServer as createHttpServer, type IncomingMessage, type ServerResponse } from 'node:http';
import { createServer as createNetServer, connect as netConnect, type Server as NetServer, type Socket } from 'node:net';
import { chmodSync, existsSync, rmSync } from 'node:fs';
import { randomUUID } from 'node:crypto';
import { WebSocketServer, WebSocket } from 'ws';
import {
  APP_NAME,
  APP_VERSION,
  CORE_TOOL_NAMES,
  DEFAULT_COMMAND_TIMEOUT_MS,
  DEFAULT_HUB_HOST,
  DEFAULT_HUB_PORT,
  ExtensionToHubFrameSchema,
  HEARTBEAT_INTERVAL_MS,
  HubRpcRequestSchema,
  TOOL_SCHEMAS,
  getMcpTools,
  getOpenAiTools,
  isAllowedExtensionOrigin,
  isRestrictedBrowserUrl,
  isUrlBlockedByList,
  normalizeProfileKey,
  resolveProfileMatch,
  type BrowserFamily,
  type BrowserProfileInfo,
  type CoreToolName,
  type HubRpcRequest,
  type HubRpcResponse,
  type HubToExtensionFrame,
  type TabSummary,
} from '@browser-remote/protocol';
import {
  TrustStore,
  clearHubRuntimeInfo,
  loadOrCreateAuth,
  resolveHomeDir,
  resolveSocketPath,
  safeCompareStrings,
  writeHubRuntimeInfo,
  type HubAuthConfig,
} from './storage.js';
import { TabLockManager, type LockMode } from './tab-lock.js';
import {
  MAX_INLINE_UPLOAD_BYTES,
  MAX_TOTAL_INLINE_UPLOAD_BYTES,
  loadLocalFilesForUpload,
} from './file-loader.js';

interface ConnectedExtension {
  connId: string;
  ws: WebSocket;
  profileId: string;
  label: string;
  browserFamily: BrowserFamily;
  userAgent: string;
  extensionOrigin: string;
  pairingToken?: string;
  authorized: boolean;
  connectedAt: string;
  lastSeenAt: number;
  cdpAvailable: boolean;
  blocklist: string[];
  tabs: TabSummary[];
  lastAiTabId?: number;
}

interface PendingCommand {
  id: string;
  profileId: string;
  command: CoreToolName;
  timer: NodeJS.Timeout;
  resolve: (value: unknown) => void;
  reject: (err: Error) => void;
}

export interface HubServerOptions {
  homeDir?: string;
  host?: string;
  port?: number;
  socketPath?: string;
  commandTimeoutMs?: number;
  uploadAllowedRoots?: string[];
  uploadMaxInlineBytes?: number;
  uploadMaxTotalInlineBytes?: number;
  onLog?: (level: 'info' | 'warn' | 'error', msg: string) => void;
}

export interface HubServerInstance {
  readonly homeDir: string;
  readonly host: string;
  readonly port: number;
  readonly socketPath: string;
  readonly auth: HubAuthConfig;
  start(): Promise<{ host: string; port: number; socketPath: string }>;
  stop(): Promise<void>;
  callTool(name: string, rawArgs?: Record<string, unknown>): Promise<unknown>;
  getStatus(): Record<string, unknown>;
}

function isAllowedHostHeader(hostHeader: string | undefined): boolean {
  if (!hostHeader) return true;
  const hostOnly = hostHeader.trim().toLowerCase().replace(/:\d+$/, '');
  return hostOnly === '127.0.0.1' || hostOnly === 'localhost' || hostOnly === '[::1]';
}

function isWebPageOrigin(origin: string | undefined): boolean {
  if (!origin) return false;
  const lower = origin.trim().toLowerCase();
  return lower.startsWith('http://') || lower.startsWith('https://') || lower === 'null';
}

function extractBearerToken(req: IncomingMessage): string | null {
  const header = req.headers.authorization;
  if (!header || typeof header !== 'string') return null;
  const match = /^Bearer\s+(.+)$/i.exec(header.trim());
  return match ? match[1]!.trim() : null;
}

async function readHttpJsonBody(req: IncomingMessage, maxBytes = 10 * 1024 * 1024): Promise<unknown> {
  const chunks: Buffer[] = [];
  let total = 0;
  for await (const chunk of req) {
    const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    total += buf.length;
    if (total > maxBytes) {
      throw new Error('Request payload too large');
    }
    chunks.push(buf);
  }
  const text = Buffer.concat(chunks).toString('utf8').trim();
  if (!text) return {};
  return JSON.parse(text);
}

function sendJson(res: ServerResponse, statusCode: number, payload: unknown): void {
  const body = JSON.stringify(payload);
  res.writeHead(statusCode, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
    'X-Content-Type-Options': 'nosniff',
  });
  res.end(body);
}

export function createHubServer(options: HubServerOptions = {}): HubServerInstance {
  const homeDir = resolveHomeDir(options.homeDir);
  const host = options.host ?? DEFAULT_HUB_HOST;
  let boundPort = options.port ?? DEFAULT_HUB_PORT;
  const socketPath = options.socketPath ?? resolveSocketPath(homeDir);
  const commandTimeoutMs = options.commandTimeoutMs ?? DEFAULT_COMMAND_TIMEOUT_MS;
  const auth = loadOrCreateAuth(homeDir);
  const trustStore = new TrustStore(homeDir);
  const tabLocks = new TabLockManager();

  const extensions = new Map<string, ConnectedExtension>(); // connId -> ConnectedExtension
  const pendingCommands = new Map<string, PendingCommand>();
  let activeProfileId: string | null = null;
  let startedAt = '';
  let heartbeatTimer: NodeJS.Timeout | null = null;
  let httpServer: ReturnType<typeof createHttpServer> | null = null;
  let netServer: NetServer | null = null;
  let extWss: WebSocketServer | null = null;
  let rpcWss: WebSocketServer | null = null;
  const rpcSockets = new Set<Socket>();

  function log(level: 'info' | 'warn' | 'error', msg: string): void {
    options.onLog?.(level, msg);
  }

  function sendFrameToExt(conn: ConnectedExtension, frame: HubToExtensionFrame): void {
    if (conn.ws.readyState === WebSocket.OPEN) {
      conn.ws.send(JSON.stringify(frame));
    }
  }

  function getDistinctProfiles(): ConnectedExtension[] {
    // Prefer latest connected socket if a profile reconnects before old socket closes
    const byProfile = new Map<string, ConnectedExtension>();
    for (const conn of extensions.values()) {
      if (!conn.profileId) continue;
      const prev = byProfile.get(conn.profileId);
      if (!prev || conn.lastSeenAt >= prev.lastSeenAt) {
        byProfile.set(conn.profileId, conn);
      }
    }
    return [...byProfile.values()];
  }

  function formatProfileInfo(conn: ConnectedExtension, includeTabs = true): BrowserProfileInfo {
    return {
      profileId: conn.profileId,
      label: conn.label,
      browserFamily: conn.browserFamily,
      userAgent: conn.userAgent,
      extensionOrigin: conn.extensionOrigin,
      authorized: conn.authorized,
      pendingPairing: !conn.authorized,
      active: conn.profileId === activeProfileId,
      connectedAt: conn.connectedAt,
      cdpAvailable: conn.cdpAvailable,
      blocklist: conn.blocklist,
      tabsCount: conn.tabs.length,
      busyTabs: tabLocks.getBusyTabs(conn.profileId),
      ...(includeTabs ? { tabs: conn.tabs } : {}),
    };
  }

  function getStatus(): Record<string, unknown> {
    const profiles = getDistinctProfiles().map((c) => formatProfileInfo(c, true));
    return {
      ok: true,
      hub: {
        name: APP_NAME,
        version: APP_VERSION,
        hubId: auth.hubId,
        pid: process.pid,
        host,
        port: boundPort,
        socketPath,
        startedAt,
        activeLocks: tabLocks.getTotalActiveLocks(),
      },
      browsers: profiles,
      trustedProfilesCount: trustStore.listTrusted().length,
    };
  }

  function resolveTargetTabId(conn: ConnectedExtension, explicitTabId?: number): number | undefined {
    if (explicitTabId != null) return explicitTabId;
    if (conn.lastAiTabId != null && conn.tabs.some((t) => t.id === conn.lastAiTabId)) {
      return conn.lastAiTabId;
    }
    const aiManagedTab = [...conn.tabs].reverse().find((t) => t.aiManaged);
    if (aiManagedTab) return aiManagedTab.id;
    const activeTab = conn.tabs.find((t) => t.active);
    if (activeTab) return activeTab.id;
    return conn.tabs[0]?.id;
  }

  function assertHubUrlAllowed(url: string | undefined, blocklist: readonly string[], context = 'URL'): void {
    if (!url) return;
    if (isRestrictedBrowserUrl(url)) {
      throw new Error(`Browser restricts extension access to internal ${context}: ${url}`);
    }
    const check = isUrlBlockedByList(url, blocklist);
    if (check.blocked) {
      throw new Error(
        `Blocked by sensitive domain blocklist ("${check.matchedPattern}"): ${url}`,
      );
    }
  }

  function dispatchExtensionCommand(
    conn: ConnectedExtension,
    command: CoreToolName,
    args: Record<string, unknown>,
    tabId: number | undefined,
    timeoutMs = commandTimeoutMs,
  ): Promise<unknown> {
    if (conn.ws.readyState !== WebSocket.OPEN) {
      return Promise.reject(new Error(`Browser profile "${conn.label}" (${conn.profileId}) disconnected.`));
    }

    const id = `cmd_${randomUUID()}`;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        pendingCommands.delete(id);
        sendFrameToExt(conn, {
          type: 'cmd_abort',
          id,
          reason: `Command "${command}" timed out after ${timeoutMs}ms`,
        });
        reject(new Error(`Command "${command}" timed out after ${timeoutMs}ms on ${conn.profileId}`));
      }, timeoutMs);

      pendingCommands.set(id, {
        id,
        profileId: conn.profileId,
        command,
        timer,
        resolve,
        reject,
      });

      sendFrameToExt(conn, {
        type: 'cmd',
        id,
        command,
        args,
        tabId,
      });
    });
  }

  function classifyLockRequirement(
    command: CoreToolName,
    args: Record<string, unknown>,
  ): { needsLock: boolean; mode: LockMode } {
    if (command === 'browsers') return { needsLock: false, mode: 'read' };
    if (command === 'tab') {
      const action = String(args.action ?? 'list');
      if (action === 'list' || action === 'new') {
        return { needsLock: false, mode: 'read' };
      }
      return { needsLock: true, mode: 'write' };
    }
    if (command === 'snapshot') {
      return { needsLock: true, mode: 'read' };
    }
    if (command === 'inspect') {
      const kind = String(args.kind ?? 'screenshot');
      return { needsLock: true, mode: kind === 'enable_capture' ? 'write' : 'read' };
    }
    // navigate, act, flow, eval
    return { needsLock: true, mode: 'write' };
  }

  async function callTool(name: string, rawArgs: Record<string, unknown> = {}): Promise<unknown> {
    if (!(CORE_TOOL_NAMES as readonly string[]).includes(name)) {
      throw new Error(`Unknown tool "${name}". Available tools: ${CORE_TOOL_NAMES.join(', ')}`);
    }
    const toolName = name as CoreToolName;
    const schema = TOOL_SCHEMAS[toolName];
    const parsedArgs = schema.parse(rawArgs) as Record<string, unknown>;

    // 1. Handle `browsers` directly in Hub memory (< 0.2ms)
    if (toolName === 'browsers') {
      const action = (parsedArgs.action as string) || 'list';
      const targetQuery = parsedArgs.browser as string | undefined;

      if (action === 'pair' || action === 'request_pair') {
        const candidates = getDistinctProfiles();
        const normTarget = targetQuery ? normalizeProfileKey(targetQuery) : '';
        const target = targetQuery
          ? candidates.find(
              (c) =>
                normalizeProfileKey(c.profileId) === normTarget ||
                normalizeProfileKey(c.label) === normTarget ||
                c.label.toLowerCase() === targetQuery.toLowerCase(),
            )
          : candidates.find((c) => !c.authorized) ?? candidates[0];

        if (!target) {
          throw new Error('No connected browser found to pair.');
        }

        if (target.authorized) {
          return {
            ok: true,
            alreadyPaired: true,
            paired: formatProfileInfo(target, false),
          };
        }

        // Security invariant: Pairing MUST be confirmed once by the user inside the
        // browser extension UI (Popup / SidePanel). Never self-approve from Hub/RPC!
        sendFrameToExt(target, {
          type: 'pair_request',
          hubId: auth.hubId,
          requestedAt: new Date().toISOString(),
        });
        return {
          ok: false,
          pendingApproval: true,
          profileId: target.profileId,
          label: target.label,
          message: `Pairing prompt sent to "${target.label}" (${target.profileId}). Click "Approve & Pair Profile" in the BrowserRemote extension popup or side panel to authorize.`,
        };
      }

      if (action === 'revoke') {
        if (!targetQuery) {
          throw new Error('Specify `browser` profileId or label to revoke.');
        }
        const normTarget = normalizeProfileKey(targetQuery);
        const target = getDistinctProfiles().find(
          (c) =>
            normalizeProfileKey(c.profileId) === normTarget ||
            normalizeProfileKey(c.label) === normTarget ||
            c.label.toLowerCase() === targetQuery.toLowerCase(),
        );
        const profileId = target?.profileId ?? targetQuery;
        const revoked = trustStore.revokeProfile(profileId);
        if (target) {
          target.authorized = false;
          sendFrameToExt(target, { type: 'auth_updated', authorized: false });
        }
        return { ok: true, revoked, profileId };
      }

      return getStatus();
    }

    // 2. Resolve target connected & authorized browser profile
    const profiles = getDistinctProfiles();
    const conn = resolveProfileMatch(profiles, parsedArgs.browser as string | undefined);
    activeProfileId = conn.profileId;

    const explicitTabId = parsedArgs.tabId as number | undefined;
    const resolvedTabId = resolveTargetTabId(conn, explicitTabId);

    // 3. Defense-in-depth sensitive domain & restricted URL check in Hub before dispatch
    if (toolName === 'tab' && (parsedArgs.action ?? 'list') === 'new' && typeof parsedArgs.url === 'string') {
      assertHubUrlAllowed(parsedArgs.url, conn.blocklist, 'tab URL');
    } else if (toolName === 'navigate' && (parsedArgs.action ?? 'goto') === 'goto') {
      if (typeof parsedArgs.url === 'string') {
        assertHubUrlAllowed(parsedArgs.url, conn.blocklist, 'navigation URL');
      }
    } else if (resolvedTabId != null && toolName !== 'tab') {
      const knownTab = conn.tabs.find((t) => t.id === resolvedTabId);
      if (knownTab?.url) {
        assertHubUrlAllowed(knownTab.url, conn.blocklist, 'current tab URL');
      }
    }

    if (toolName === 'flow' && Array.isArray(parsedArgs.steps)) {
      for (const rawStep of parsedArgs.steps as Array<Record<string, unknown>>) {
        if (rawStep.op === 'navigate' && typeof rawStep.url === 'string') {
          assertHubUrlAllowed(rawStep.url, conn.blocklist, 'flow navigation URL');
        }
      }
    }

    // 4. Strip caller-supplied `uploadedFiles`, then validate & hydrate local files for `act` & `flow` uploads
    //    (protects both L1 DataTransfer and L2 CDP `DOM.setFileInputFiles`, and prevents direct `uploadedFiles` bypasses)
    const uploadLoaderOptions = {
      hubHomeDir: homeDir,
      allowedRoots: options.uploadAllowedRoots,
    };
    const maxInlineBytes = options.uploadMaxInlineBytes ?? MAX_INLINE_UPLOAD_BYTES;
    const maxTotalInlineBytes = options.uploadMaxTotalInlineBytes ?? MAX_TOTAL_INLINE_UPLOAD_BYTES;
    const inlineLimitLabel =
      maxInlineBytes >= 1024 * 1024
        ? `${Math.round(maxInlineBytes / (1024 * 1024))} MB`
        : `${maxInlineBytes} bytes`;

    const prepareUploadArgs = (
      targetArgs: Record<string, unknown>,
      remainingTotalInlineBytes: number,
    ): { bytes: number; optional: boolean } => {
      const engine = (targetArgs.engine as 'auto' | 'l1' | 'l2' | undefined) ?? 'auto';
      const strictL2 = engine === 'l2';
      const autoPreferL2 = engine === 'auto' && conn.cdpAvailable;

      const { resolvedPaths, uploadedFiles } = loadLocalFilesForUpload(
        targetArgs.files as string[],
        {
          ...uploadLoaderOptions,
          includeInlineBytes: !strictL2,
          allowSkipInlineOnLimit: autoPreferL2,
          maxInlineBytesPerFile: maxInlineBytes,
          maxTotalInlineBytes: remainingTotalInlineBytes,
        },
      );

      const hasCompleteInlinePayload =
        !strictL2 && uploadedFiles.length === resolvedPaths.length;

      if (!strictL2 && !autoPreferL2 && !hasCompleteInlinePayload) {
        throw new Error(
          engine === 'l1'
            ? `Upload file exceeds L1 inline limit (${inlineLimitLabel}). Retry with engine: "auto" or "l2" (with L2 CDP enabled) for large files.`
            : `Upload file exceeds L1 inline limit (${inlineLimitLabel}) and L2 CDP is disabled on this browser profile. Enable L2 CDP in BrowserRemote panel for large files.`,
        );
      }

      targetArgs.files = resolvedPaths;
      if (hasCompleteInlinePayload) {
        targetArgs.uploadedFiles = uploadedFiles;
        const stepBytes = uploadedFiles.reduce((sum, f) => sum + f.size, 0);
        return { bytes: stepBytes, optional: autoPreferL2 };
      }
      return { bytes: 0, optional: autoPreferL2 };
    };

    if (toolName === 'act') {
      delete parsedArgs.uploadedFiles;
      if (parsedArgs.kind === 'upload') {
        prepareUploadArgs(parsedArgs, maxTotalInlineBytes);
      }
    } else if (toolName === 'flow' && Array.isArray(parsedArgs.steps)) {
      let requiredInlineBytes = 0;
      let optionalInlineBytes = 0;
      const optionalHydratedSteps: Array<{ step: Record<string, unknown>; bytes: number }> = [];

      for (const rawStep of parsedArgs.steps as Array<Record<string, unknown>>) {
        delete rawStep.uploadedFiles;
        if (rawStep.op === 'act' && rawStep.kind === 'upload') {
          const stepEngine = (rawStep.engine as 'auto' | 'l1' | 'l2' | undefined) ?? 'auto';
          const isOptionalFallback = stepEngine === 'auto' && conn.cdpAvailable;
          // Required L1 steps must never be starved by earlier optional auto+L2 fallback payloads:
          // evaluate required steps against remaining required budget, then evict optional payloads
          // (largest first) if combined wire bytes would exceed maxTotalInlineBytes.
          const stepBudget = isOptionalFallback
            ? Math.max(0, maxTotalInlineBytes - requiredInlineBytes - optionalInlineBytes)
            : Math.max(0, maxTotalInlineBytes - requiredInlineBytes);
          const { bytes, optional } = prepareUploadArgs(rawStep, stepBudget);
          if (rawStep.uploadedFiles) {
            if (optional) {
              optionalInlineBytes += bytes;
              optionalHydratedSteps.push({ step: rawStep, bytes });
            } else {
              requiredInlineBytes += bytes;
              if (requiredInlineBytes + optionalInlineBytes > maxTotalInlineBytes) {
                optionalHydratedSteps.sort((a, b) => b.bytes - a.bytes);
                while (
                  optionalHydratedSteps.length > 0 &&
                  requiredInlineBytes + optionalInlineBytes > maxTotalInlineBytes
                ) {
                  const evicted = optionalHydratedSteps.shift()!;
                  delete evicted.step.uploadedFiles;
                  optionalInlineBytes = Math.max(0, optionalInlineBytes - evicted.bytes);
                }
              }
            }
          }
        }
      }
    }

    const customTimeout =
      typeof parsedArgs.timeoutMs === 'number'
        ? Math.max(parsedArgs.timeoutMs + 2000, commandTimeoutMs)
        : commandTimeoutMs;

    const { needsLock, mode } = classifyLockRequirement(toolName, parsedArgs);

    const run = async () => {
      const result = await dispatchExtensionCommand(
        conn,
        toolName,
        parsedArgs,
        resolvedTabId,
        customTimeout,
      );
      // Sync conn.tabs and AI-managed default tab tracking immediately
      if (result && typeof result === 'object') {
        const resObj = result as {
          tabs?: TabSummary[];
          tabId?: number;
          url?: string;
          title?: string;
        };
        if (toolName === 'tab') {
          if (Array.isArray(resObj.tabs)) {
            conn.tabs = resObj.tabs;
          }
          const tabAction = String(parsedArgs.action ?? 'list');
          if (tabAction === 'new' && typeof resObj.tabId === 'number') {
            conn.lastAiTabId = resObj.tabId;
          } else if (tabAction === 'activate' && typeof resObj.tabId === 'number') {
            conn.lastAiTabId = resObj.tabId;
          } else if (tabAction === 'close' && resObj.tabId === conn.lastAiTabId) {
            conn.lastAiTabId = undefined;
          }
        } else if (typeof resObj.tabId === 'number' && typeof resObj.url === 'string') {
          const existingTab = conn.tabs.find((t) => t.id === resObj.tabId);
          if (existingTab) {
            existingTab.url = resObj.url;
            if (typeof resObj.title === 'string') existingTab.title = resObj.title;
          }
        }
      }
      return result;
    };

    if (!needsLock) {
      return run();
    }

    return tabLocks.runWithLock(conn.profileId, resolvedTabId ?? 'default', mode, run);
  }

  // ── Extension WebSocket Lifecycle ───────────────────────────────────────────

  function handleExtensionConnection(ws: WebSocket, origin: string): void {
    const connId = randomUUID();
    const conn: ConnectedExtension = {
      connId,
      ws,
      profileId: '',
      label: '',
      browserFamily: 'chromium',
      userAgent: '',
      extensionOrigin: origin,
      authorized: false,
      connectedAt: new Date().toISOString(),
      lastSeenAt: Date.now(),
      cdpAvailable: false,
      blocklist: [],
      tabs: [],
    };
    extensions.set(connId, conn);

    ws.on('error', (err) => {
      log('warn', `Extension WebSocket error (${conn.profileId || connId}): ${err.message}`);
    });

    ws.on('pong', () => {
      conn.lastSeenAt = Date.now();
    });

    ws.on('message', (rawData) => {
      conn.lastSeenAt = Date.now();
      let json: unknown;
      try {
        json = JSON.parse(String(rawData));
      } catch {
        return;
      }

      const parsed = ExtensionToHubFrameSchema.safeParse(json);
      if (!parsed.success) {
        log('warn', `Ignored invalid extension frame: ${parsed.error.message}`);
        return;
      }

      const frame = parsed.data;
      switch (frame.type) {
        case 'ping': {
          sendFrameToExt(conn, { type: 'pong', ts: frame.ts });
          break;
        }
        case 'pong': {
          break;
        }
        case 'hello': {
          const alreadyApprovedSameProfile =
            conn.authorized && conn.profileId === frame.profileId && Boolean(conn.pairingToken);
          conn.profileId = frame.profileId;
          conn.label = frame.label || frame.profileId;
          conn.browserFamily = frame.browserFamily;
          conn.userAgent = frame.userAgent;
          conn.pairingToken = frame.pairingToken ?? conn.pairingToken;
          conn.cdpAvailable = frame.cdpAvailable;
          conn.blocklist = frame.blocklist;
          conn.tabs = frame.tabs;
          conn.authorized =
            alreadyApprovedSameProfile ||
            trustStore.isTrusted(frame.profileId, conn.pairingToken, origin);
          if (conn.authorized && !activeProfileId) {
            activeProfileId = conn.profileId;
          }
          sendFrameToExt(conn, {
            type: 'welcome',
            hubId: auth.hubId,
            version: APP_VERSION,
            authorized: conn.authorized,
            profileId: conn.profileId,
            label: conn.label,
          });
          log(
            'info',
            `Extension connected: ${conn.label} (${conn.profileId}, ${conn.browserFamily}, authorized=${conn.authorized})`,
          );
          break;
        }
        case 'tabs_sync': {
          if (conn.profileId && conn.profileId === frame.profileId) {
            conn.tabs = frame.tabs;
            if (conn.lastAiTabId != null && !frame.tabs.some((t) => t.id === conn.lastAiTabId)) {
              conn.lastAiTabId = undefined;
            }
          }
          break;
        }
        case 'pair_confirm': {
          if (frame.approved && frame.pairingToken) {
            conn.profileId = frame.profileId;
            conn.label = frame.label || frame.profileId;
            conn.pairingToken = frame.pairingToken;
            const record = trustStore.approveProfile({
              profileId: conn.profileId,
              label: conn.label,
              browserFamily: conn.browserFamily,
              extensionOrigin: origin,
              pairingToken: frame.pairingToken,
            });
            conn.authorized = true;
            activeProfileId = conn.profileId;
            sendFrameToExt(conn, {
              type: 'auth_updated',
              authorized: true,
              trustedAt: record.pairedAt,
            });
            log('info', `Profile paired & persisted: ${conn.label} (${conn.profileId})`);
          } else {
            trustStore.revokeProfile(frame.profileId);
            conn.authorized = false;
            sendFrameToExt(conn, { type: 'auth_updated', authorized: false });
          }
          break;
        }
        case 'profile_update': {
          if (!conn.profileId || conn.profileId !== frame.profileId) break;
          conn.label = frame.label || conn.profileId;
          conn.blocklist = frame.blocklist;
          if (frame.cdpAvailable != null) {
            conn.cdpAvailable = frame.cdpAvailable;
          }
          if (conn.authorized) {
            trustStore.updateProfileLabel(conn.profileId, conn.label);
          }
          break;
        }
        case 'kill_switch': {
          if (!conn.profileId) break;
          const reason = frame.reason || 'Emergency Kill Switch triggered by user';
          log('warn', `Kill Switch triggered on ${conn.profileId}: ${reason}`);
          for (const [cmdId, pending] of pendingCommands.entries()) {
            if (pending.profileId === conn.profileId) {
              clearTimeout(pending.timer);
              pendingCommands.delete(cmdId);
              pending.reject(new Error(reason));
            }
          }
          tabLocks.abortProfile(conn.profileId, reason);
          break;
        }
        case 'cmd_result': {
          const pending = pendingCommands.get(frame.id);
          if (!pending) return;
          clearTimeout(pending.timer);
          pendingCommands.delete(frame.id);
          if (frame.ok) {
            pending.resolve(frame.result);
          } else {
            const err = new Error(frame.error || 'Extension command failed');
            if (frame.errorCode) {
              (err as Error & { code?: string }).code = frame.errorCode;
            }
            pending.reject(err);
          }
          break;
        }
      }
    });

    ws.on('close', () => {
      extensions.delete(connId);
      if (conn.profileId) {
        // Only abort pending commands if no newer socket replaced this profile
        const stillConnected = getDistinctProfiles().some((c) => c.profileId === conn.profileId);
        if (!stillConnected) {
          for (const [cmdId, pending] of pendingCommands.entries()) {
            if (pending.profileId === conn.profileId) {
              clearTimeout(pending.timer);
              pendingCommands.delete(cmdId);
              pending.reject(new Error(`Browser profile ${conn.profileId} disconnected`));
            }
          }
          tabLocks.abortProfile(conn.profileId, 'Browser disconnected');
          if (activeProfileId === conn.profileId) {
            activeProfileId = getDistinctProfiles().find((c) => c.authorized)?.profileId ?? null;
          }
        }
      }
    });
  }

  // ── Shared RPC Request Dispatcher (Unix Socket + WS RPC) ────────────────────

  async function processRpcRequest(raw: unknown): Promise<HubRpcResponse> {
    const parsed = HubRpcRequestSchema.safeParse(raw);
    if (!parsed.success) {
      const fallbackId =
        raw && typeof raw === 'object' && 'id' in raw ? String((raw as { id: unknown }).id) : 'unknown';
      return {
        id: fallbackId,
        ok: false,
        error: `Invalid RPC request: ${parsed.error.message}`,
      };
    }

    const req: HubRpcRequest = parsed.data;
    try {
      switch (req.method) {
        case 'status':
          return { id: req.id, ok: true, result: getStatus() };
        case 'list_tools':
          return {
            id: req.id,
            ok: true,
            result: { tools: getOpenAiTools(), mcpTools: getMcpTools() },
          };
        case 'call_tool': {
          const toolName = String(req.params?.name ?? req.params?.tool ?? '');
          const toolArgs = (req.params?.args ?? req.params?.arguments ?? {}) as Record<
            string,
            unknown
          >;
          const result = await callTool(toolName, toolArgs);
          return { id: req.id, ok: true, result };
        }
        case 'shutdown': {
          setImmediate(() => {
            void stop();
          });
          return { id: req.id, ok: true, result: { shuttingDown: true } };
        }
      }
    } catch (err) {
      const error = err instanceof Error ? err.message : String(err);
      const errorCode =
        err && typeof err === 'object' && 'code' in err ? String((err as { code?: unknown }).code) : undefined;
      return { id: req.id, ok: false, error, errorCode };
    }
  }

  // ── HTTP Routes ─────────────────────────────────────────────────────────────

  async function handleHttpRequest(req: IncomingMessage, res: ServerResponse): Promise<void> {
    if (!isAllowedHostHeader(req.headers.host)) {
      sendJson(res, 403, { ok: false, error: 'Forbidden Host header' });
      return;
    }

    // Block arbitrary websites from probing/calling local HTTP gateway
    if (isWebPageOrigin(req.headers.origin)) {
      sendJson(res, 403, { ok: false, error: 'Cross-origin web requests are forbidden' });
      return;
    }

    const url = new URL(req.url || '/', `http://${host}:${boundPort}`);

    if (req.method === 'GET' && url.pathname === '/v1/health') {
      sendJson(res, 200, {
        ok: true,
        name: APP_NAME,
        version: APP_VERSION,
      });
      return;
    }

    // All other /v1/* endpoints require 0600 Bearer Token authentication
    const token = extractBearerToken(req);
    if (!token || !safeCompareStrings(token, auth.apiToken)) {
      sendJson(res, 401, {
        ok: false,
        error: 'Unauthorized: valid Bearer token from ~/.browser-remote/auth.json required',
      });
      return;
    }

    try {
      if (req.method === 'GET' && url.pathname === '/v1/status') {
        sendJson(res, 200, getStatus());
        return;
      }

      if (req.method === 'GET' && url.pathname === '/v1/tools') {
        sendJson(res, 200, {
          ok: true,
          tools: getOpenAiTools(),
          mcpTools: getMcpTools(),
        });
        return;
      }

      if (req.method === 'POST' && url.pathname === '/v1/call') {
        const body = (await readHttpJsonBody(req)) as Record<string, unknown>;
        const toolName = String(body.tool ?? body.name ?? '');
        let toolArgs = body.args ?? body.arguments ?? {};
        if (typeof toolArgs === 'string') {
          toolArgs = JSON.parse(toolArgs) as Record<string, unknown>;
        }
        const result = await callTool(toolName, toolArgs as Record<string, unknown>);
        sendJson(res, 200, { ok: true, result });
        return;
      }

      sendJson(res, 404, { ok: false, error: `Not found: ${req.method} ${url.pathname}` });
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      const errorCode =
        err && typeof err === 'object' && 'code' in err
          ? String((err as { code?: unknown }).code)
          : undefined;
      sendJson(res, 400, { ok: false, error: message, ...(errorCode ? { errorCode } : {}) });
    }
  }

  // ── Start & Stop Lifecycle ──────────────────────────────────────────────────

  async function cleanStaleSocket(): Promise<void> {
    if (process.platform === 'win32' || !existsSync(socketPath)) return;
    const isAlive = await new Promise<boolean>((resolve) => {
      const probe = netConnect(socketPath);
      const timer = setTimeout(() => {
        probe.destroy();
        resolve(false);
      }, 300);
      probe.once('connect', () => {
        clearTimeout(timer);
        probe.destroy();
        resolve(true);
      });
      probe.once('error', () => {
        clearTimeout(timer);
        resolve(false);
      });
    });

    if (isAlive) {
      throw new Error(`BrowserRemote Hub is already running on socket ${socketPath}`);
    }
    rmSync(socketPath, { force: true });
  }

  async function start(): Promise<{ host: string; port: number; socketPath: string }> {
    await cleanStaleSocket();

    extWss = new WebSocketServer({ noServer: true, maxPayload: 64 * 1024 * 1024 });
    rpcWss = new WebSocketServer({ noServer: true, maxPayload: 64 * 1024 * 1024 });

    httpServer = createHttpServer((req, res) => {
      void handleHttpRequest(req, res);
    });

    httpServer.on('upgrade', (req, socket, head) => {
      socket.on('error', () => {
        // Ignore raw upgrade socket errors before WS attach
      });
      if (!isAllowedHostHeader(req.headers.host)) {
        socket.write('HTTP/1.1 403 Forbidden\r\nConnection: close\r\n\r\n');
        socket.destroy();
        return;
      }

      const url = new URL(req.url || '/', `http://${host}:${boundPort}`);

      if (url.pathname === '/ws/extension') {
        const origin = req.headers.origin;
        if (!isAllowedExtensionOrigin(origin)) {
          log('warn', `Blocked /ws/extension upgrade from disallowed Origin: ${String(origin)}`);
          socket.write('HTTP/1.1 403 Forbidden\r\nConnection: close\r\n\r\n');
          socket.destroy();
          return;
        }
        extWss!.handleUpgrade(req, socket, head, (ws) => {
          handleExtensionConnection(ws, origin!);
        });
        return;
      }

      if (url.pathname === '/ws/rpc') {
        if (isWebPageOrigin(req.headers.origin)) {
          socket.write('HTTP/1.1 403 Forbidden\r\nConnection: close\r\n\r\n');
          socket.destroy();
          return;
        }
        const token = extractBearerToken(req);
        if (!token || !safeCompareStrings(token, auth.apiToken)) {
          socket.write('HTTP/1.1 401 Unauthorized\r\nConnection: close\r\n\r\n');
          socket.destroy();
          return;
        }
        rpcWss!.handleUpgrade(req, socket, head, (ws) => {
          ws.on('error', (err) => {
            log('warn', `RPC WebSocket error: ${err.message}`);
          });
          ws.on('message', (data) => {
            void (async () => {
              let parsed: unknown;
              try {
                parsed = JSON.parse(String(data));
              } catch {
                ws.send(JSON.stringify({ id: 'unknown', ok: false, error: 'Invalid JSON' }));
                return;
              }
              const resp = await processRpcRequest(parsed);
              if (ws.readyState === WebSocket.OPEN) {
                ws.send(JSON.stringify(resp));
              }
            })();
          });
        });
        return;
      }

      socket.write('HTTP/1.1 404 Not Found\r\nConnection: close\r\n\r\n');
      socket.destroy();
    });

    await new Promise<void>((resolve, reject) => {
      httpServer!.once('error', reject);
      httpServer!.listen(boundPort, host, () => {
        httpServer!.removeListener('error', reject);
        const addr = httpServer!.address();
        if (addr && typeof addr === 'object') {
          boundPort = addr.port;
        }
        resolve();
      });
    });

    netServer = createNetServer((sock) => {
      rpcSockets.add(sock);
      sock.on('error', (err) => {
        log('warn', `IPC client socket error: ${err.message}`);
      });
      sock.on('close', () => rpcSockets.delete(sock));

      let buffer = '';
      sock.on('data', (chunk) => {
        buffer += chunk.toString('utf8');
        let newlineIdx = buffer.indexOf('\n');
        while (newlineIdx !== -1) {
          const line = buffer.slice(0, newlineIdx).trim();
          buffer = buffer.slice(newlineIdx + 1);
          newlineIdx = buffer.indexOf('\n');
          if (!line) continue;

          void (async () => {
            let parsed: unknown;
            try {
              parsed = JSON.parse(line);
            } catch {
              sock.write(`${JSON.stringify({ id: 'unknown', ok: false, error: 'Invalid JSON' })}\n`);
              return;
            }
            const resp = await processRpcRequest(parsed);
            if (!sock.destroyed) {
              sock.write(`${JSON.stringify(resp)}\n`);
            }
          })();
        }
      });
    });

    await new Promise<void>((resolve, reject) => {
      netServer!.once('error', reject);
      netServer!.listen(socketPath, () => {
        netServer!.removeListener('error', reject);
        if (process.platform !== 'win32') {
          try {
            chmodSync(socketPath, 0o600);
          } catch {
            // Ignore
          }
        }
        resolve();
      });
    });

    startedAt = new Date().toISOString();
    writeHubRuntimeInfo(homeDir, {
      pid: process.pid,
      host,
      port: boundPort,
      socketPath,
      hubId: auth.hubId,
      version: APP_VERSION,
      startedAt,
    });

    // 20-second keepalive heartbeat for Chrome MV3 Service Workers
    heartbeatTimer = setInterval(() => {
      const now = Date.now();
      for (const conn of extensions.values()) {
        if (conn.ws.readyState === WebSocket.OPEN) {
          sendFrameToExt(conn, { type: 'ping', ts: now });
          conn.ws.ping();
        }
      }
    }, HEARTBEAT_INTERVAL_MS);
    heartbeatTimer.unref?.();

    log('info', `BrowserRemote Hub listening on http://${host}:${boundPort} and ${socketPath}`);
    return { host, port: boundPort, socketPath };
  }

  async function stop(): Promise<void> {
    if (heartbeatTimer) {
      clearInterval(heartbeatTimer);
      heartbeatTimer = null;
    }

    for (const pending of pendingCommands.values()) {
      clearTimeout(pending.timer);
      pending.reject(new Error('Hub shutting down'));
    }
    pendingCommands.clear();

    for (const conn of extensions.values()) {
      try {
        conn.ws.close(1001, 'Hub shutting down');
      } catch {
        // Ignore
      }
    }
    extensions.clear();

    for (const sock of rpcSockets) {
      sock.destroy();
    }
    rpcSockets.clear();

    if (extWss) {
      extWss.close();
      extWss = null;
    }
    if (rpcWss) {
      rpcWss.close();
      rpcWss = null;
    }

    if (httpServer) {
      httpServer.closeIdleConnections?.();
      httpServer.closeAllConnections?.();
      await new Promise<void>((resolve) => httpServer!.close(() => resolve()));
      httpServer = null;
    }

    if (netServer) {
      await new Promise<void>((resolve) => netServer!.close(() => resolve()));
      netServer = null;
    }
    if (process.platform !== 'win32' && existsSync(socketPath)) {
      rmSync(socketPath, { force: true });
    }

    clearHubRuntimeInfo(homeDir, process.pid);
  }

  return {
    get homeDir() {
      return homeDir;
    },
    get host() {
      return host;
    },
    get port() {
      return boundPort;
    },
    get socketPath() {
      return socketPath;
    },
    get auth() {
      return auth;
    },
    start,
    stop,
    callTool,
    getStatus,
  };
}
