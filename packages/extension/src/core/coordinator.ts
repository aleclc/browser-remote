import {
  HEARTBEAT_INTERVAL_MS,
  HubToExtensionFrameSchema,
  PROTOCOL_VERSION,
  isRestrictedBrowserUrl,
  isUrlBlockedByList,
  parseElementRef,
  type ActArgs,
  type ActResult,
  type CoreToolName,
  type EvalArgs,
  type ExtensionToHubFrame,
  type FlowArgs,
  type IncrementalDiff,
  type InspectArgs,
  type NavigateArgs,
  type SnapshotArgs,
  type SnapshotResult,
  type TabArgs,
  type TabSummary,
} from '@browser-remote/protocol';
import {
  generateFreshPairingToken,
  getExtensionOrigin,
  hasDebuggerPermission,
  loadExtensionSettings,
  updateExtensionSettings,
  chromeApi,
  type ActionTelemetryEntry,
  type StoredExtensionSettings,
} from './ext-api.js';
import { AiTabManager } from './tab-manager.js';
import { ChromiumL2Engine, isCdpAttachError } from './l2-cdp.js';
import {
  BackgroundNetworkTracker,
  captureVisibleTabCompressed,
  evalInMainWorld,
  installMainWorldCaptureHooks,
  readMainWorldConsoleLogs,
  readMainWorldNetworkLogs,
  readMainWorldPerf,
} from './main-world.js';
import type { ContentScriptRequest } from './content-handler.js';

const MAX_TELEMETRY_LOGS = 80;

function isFrameUnloadError(err: unknown): boolean {
  const msg = err instanceof Error ? err.message : String(err);
  return /message (?:port|channel) closed|frame.*removed|context invalidated|back\/forward cache/i.test(
    msg,
  );
}

function isSameDocumentFragmentNav(prevUrl?: string, targetUrl?: string): boolean {
  if (!prevUrl || !targetUrl || !targetUrl.includes('#')) return false;
  try {
    const prev = new URL(prevUrl);
    const next = new URL(targetUrl, prevUrl);
    return (
      (Boolean(next.hash) || targetUrl.includes('#')) &&
      prev.origin === next.origin &&
      prev.pathname === next.pathname &&
      prev.search === next.search
    );
  } catch {
    return false;
  }
}

function isCspEvalError(err: unknown): boolean {
  const name = err instanceof Error ? err.name : '';
  const msg = err instanceof Error ? err.message : String(err);
  if (
    /unsafe-eval|content security policy|blocked by csp|refused to evaluate a string|code generation from strings disallowed|trustedscript|trusted types/i.test(
      msg,
    )
  ) {
    return true;
  }
  return name === 'EvalError' && /csp|policy|disallowed|refused|trusted|blocked/i.test(msg);
}

function isFallbackableCdpUploadError(err: unknown, frameId: number): boolean {
  const msg = err instanceof Error ? err.message : String(err);

  if (
    /no tab with given id|no target with given id|tab \d+ not found|target closed|session closed|target element for `upload` must be|not a file input|requires local `files` paths|file not found|no such file/i.test(
      msg,
    ) ||
    isFrameUnloadError(err)
  ) {
    return false;
  }

  if (isCdpAttachError(err)) {
    return true;
  }

  // Cross-origin OOPIF cannot be pierced by top-level DOM.getDocument({ pierce: true });
  // brem:prepare_l2 already resolved & verified the <input type="file"> inside frameId > 0.
  if (frameId > 0 && /could not locate file input via cdp selector/i.test(msg)) {
    return true;
  }

  return /another debugger|already attached|cannot attach|cannot debug|detached while handling command|debugger.*(?:not attached|detached|disabled|unavailable|restricted|permission)|l2 cdp (?:engine is unavailable|session was detached)|restricted target|cannot access|extensions gallery|not allowed|permission denied/i.test(
    msg,
  );
}

interface ActNavigationMonitor {
  readonly mainFrameSeqBefore: number;
  readonly sawTabLoading: boolean;
  readonly sawMainFrame: boolean;
  readonly completedAfterNav: boolean;
  hasNavigationStarted(reportedUrl?: string): Promise<boolean>;
  waitForNavSignal(maxWaitMs?: number, reportedUrl?: string): Promise<boolean>;
  dispose(): void;
}

export interface PanelUiState {
  stateSeq?: number;
  connected: boolean;
  authorized: boolean;
  pairRequested?: boolean;
  hubId: string | null;
  browserFamily: 'chromium';
  cdpAvailable: boolean;
  debuggerPermissionGranted?: boolean;
  settings: StoredExtensionSettings;
  logs: ActionTelemetryEntry[];
  activeCommandsCount: number;
}

export class ExtensionBackgroundCoordinator {
  private ws: WebSocket | null = null;
  private settings!: StoredExtensionSettings;
  private settingsLoadPromise: Promise<StoredExtensionSettings> | null = null;
  private connectPromise: Promise<void> | null = null;
  private socketHelloPromise: Promise<void> | null = null;
  private resolveSocketHello: (() => void) | null = null;
  private listenersInstalled = false;
  private connected = false;
  private authorized = false;
  private pairRequested = false;
  private hubId: string | null = null;
  private reconnectTimer: ReturnType<typeof setTimeout> | null = null;
  private heartbeatTimer: ReturnType<typeof setInterval> | null = null;
  private reconnectAttempt = 0;
  private syncDebounceTimer: ReturnType<typeof setTimeout> | null = null;
  private uiStateSeq = 0;
  private disposed = false;

  private readonly tabManager = new AiTabManager();
  private readonly l2Engine = new ChromiumL2Engine();
  private readonly netTracker = new BackgroundNetworkTracker();
  private readonly captureEnabledTabs = new Set<number>();
  private readonly activeCommands = new Map<string, { aborted: boolean; tabId?: number }>();
  private readonly logs: ActionTelemetryEntry[] = [];

  private async ensureSettingsLoaded(): Promise<StoredExtensionSettings> {
    if (this.settings) return this.settings;
    if (!this.settingsLoadPromise) {
      this.settingsLoadPromise = loadExtensionSettings()
        .then((s) => {
          this.settings = s;
          return s;
        })
        .finally(() => {
          this.settingsLoadPromise = null;
        });
    }
    return this.settingsLoadPromise;
  }

  async init(): Promise<void> {
    // Register all Chrome MV3 event listeners synchronously BEFORE the first `await`
    // so Chrome MV3 never drops cold-wake `onAlarm` or Popup/SidePanel `runtime.onMessage` events.
    if (!this.listenersInstalled) {
      this.listenersInstalled = true;
      this.netTracker.install();
      this.installTabListeners();
      this.installUiMessageListener();
      this.installKeepaliveAlarm();
    }
    await this.ensureSettingsLoaded();
    if (!this.disposed) {
      await this.connectToHub();
    }
  }

  private installKeepaliveAlarm(): void {
    if (!chromeApi?.alarms) return;
    chromeApi.alarms.create('brem-keepalive', { periodInMinutes: 0.4 });
    chromeApi.alarms.onAlarm.addListener((alarm) => {
      if (alarm.name === 'brem-keepalive') {
        void (async () => {
          await this.ensureSettingsLoaded();
          if (this.disposed) return;
          if (!this.ws || this.ws.readyState !== WebSocket.OPEN) {
            await this.connectToHub();
          } else {
            this.sendFrame({ type: 'ping', ts: Date.now() });
          }
        })();
      }
    });
  }

  private installTabListeners(): void {
    const scheduleSync = () => {
      if (this.syncDebounceTimer) clearTimeout(this.syncDebounceTimer);
      this.syncDebounceTimer = setTimeout(() => {
        void this.pushTabsSync();
      }, 80);
    };

    chromeApi.tabs.onCreated.addListener(scheduleSync);
    chromeApi.tabs.onUpdated.addListener((tabId, changeInfo, tab) => {
      if (changeInfo.status || changeInfo.url || changeInfo.title || changeInfo.mutedInfo) {
        scheduleSync();
      }
      if (
        this.captureEnabledTabs.has(tabId) &&
        (changeInfo.status === 'loading' || changeInfo.status === 'complete')
      ) {
        const url = changeInfo.url ?? tab?.url;
        if (url && !isRestrictedBrowserUrl(url)) {
          void this.ensureSettingsLoaded()
            .then((settings) => {
              if (!isUrlBlockedByList(url, settings.blocklist).blocked) {
                return installMainWorldCaptureHooks(tabId);
              }
            })
            .catch(() => undefined);
        }
      }
    });
    chromeApi.tabs.onActivated.addListener(scheduleSync);
    chromeApi.tabs.onRemoved.addListener((tabId) => {
      this.tabManager.onTabRemoved(tabId);
      this.netTracker.clearTab(tabId);
      this.captureEnabledTabs.delete(tabId);
      void this.l2Engine.detachTab(tabId);
      scheduleSync();
    });
  }

  private async queryTabSummaries(): Promise<TabSummary[]> {
    try {
      const tabs = await chromeApi.tabs.query({});
      return tabs
        .filter((t) => t.id != null)
        .map((t) => ({
          id: t.id!,
          windowId: t.windowId ?? 0,
          index: t.index ?? 0,
          title: t.title ?? '',
          url: t.url ?? '',
          active: Boolean(t.active),
          muted: Boolean(t.mutedInfo?.muted),
          groupId: t.groupId != null && t.groupId >= 0 ? t.groupId : undefined,
          aiManaged: this.tabManager.isManaged(t.id!),
        }));
    } catch {
      return [];
    }
  }

  private async pushTabsSync(): Promise<void> {
    if (!this.connected || !this.ws || this.ws.readyState !== WebSocket.OPEN) return;
    const settings = await this.ensureSettingsLoaded();
    const tabs = await this.queryTabSummaries();
    this.sendFrame({
      type: 'tabs_sync',
      profileId: settings.profileId,
      tabs,
    });
  }

  private setBadge(text: string): void {
    try {
      void chromeApi.action?.setBadgeText?.({ text });
      if (text) {
        void chromeApi.action?.setBadgeBackgroundColor?.({ color: '#f59e0b' });
      }
    } catch {
      // Ignore if action badge API is unavailable
    }
  }

  private sendFrame(frame: ExtensionToHubFrame): void {
    if (this.ws && this.ws.readyState === WebSocket.OPEN) {
      this.ws.send(JSON.stringify(frame));
    }
  }

  private broadcastUiState(precomputed?: PanelUiState): void {
    if (this.disposed) return;
    const statePromise = precomputed ? Promise.resolve(precomputed) : this.getUiState();
    void statePromise
      .then((state) => {
        if (this.disposed || !chromeApi?.runtime?.sendMessage) return;
        return chromeApi.runtime.sendMessage({ type: 'ui:state_pushed', state });
      })
      .catch(() => {
        // Ignore when popup/sidepanel is closed or extension context is tearing down
      });
  }

  private pushTelemetryLog(entry: ActionTelemetryEntry): void {
    this.logs.unshift(entry);
    if (this.logs.length > MAX_TELEMETRY_LOGS) {
      this.logs.length = MAX_TELEMETRY_LOGS;
    }
    this.broadcastUiState();
  }

  async connectToHub(): Promise<void> {
    if (this.disposed) return;
    if (
      this.ws &&
      (this.ws.readyState === WebSocket.OPEN || this.ws.readyState === WebSocket.CONNECTING)
    ) {
      return;
    }
    if (this.connectPromise) {
      return this.connectPromise;
    }
    this.connectPromise = this.doConnectToHub().finally(() => {
      this.connectPromise = null;
    });
    return this.connectPromise;
  }

  private async waitForSocketOpen(timeoutMs = 800): Promise<void> {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      if (this.ws && this.ws.readyState === WebSocket.OPEN) {
        if (this.socketHelloPromise) {
          const remaining = Math.max(10, deadline - Date.now());
          await Promise.race([
            this.socketHelloPromise,
            new Promise<void>((r) => setTimeout(r, remaining)),
          ]);
        }
        return;
      }
      if (!this.ws && !this.connectPromise) return;
      await new Promise((r) => setTimeout(r, 20));
    }
  }

  private async doConnectToHub(): Promise<void> {
    if (
      this.ws &&
      (this.ws.readyState === WebSocket.OPEN || this.ws.readyState === WebSocket.CONNECTING)
    ) {
      return;
    }
    if (this.reconnectTimer) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }

    if (!chromeApi?.storage?.local) return;
    try {
      this.settings = await loadExtensionSettings();
    } catch {
      this.scheduleReconnect();
      return;
    }
    if (this.disposed) return;
    const wsUrl = `ws://${this.settings.hubHost}:${this.settings.hubPort}/ws/extension`;

    let socket: WebSocket;
    try {
      socket = new WebSocket(wsUrl);
    } catch {
      this.scheduleReconnect();
      return;
    }

    this.ws = socket;
    let markHelloDone!: () => void;
    this.socketHelloPromise = new Promise<void>((resolve) => {
      markHelloDone = resolve;
    });
    this.resolveSocketHello = markHelloDone;

    socket.onopen = async () => {
      if (this.ws !== socket) {
        markHelloDone();
        return;
      }
      this.connected = true;
      this.reconnectAttempt = 0;

      if (this.heartbeatTimer) clearInterval(this.heartbeatTimer);
      this.heartbeatTimer = setInterval(() => {
        this.sendFrame({ type: 'ping', ts: Date.now() });
      }, HEARTBEAT_INTERVAL_MS);

      try {
        const [tabs, hasDebugger, latestSettings] = await Promise.all([
          this.queryTabSummaries(),
          hasDebuggerPermission(),
          loadExtensionSettings().catch(() => this.settings),
        ]);
        this.settings = latestSettings;
        const cdpAvailable = hasDebugger && this.settings.enableL2Cdp !== false;

        if (this.ws === socket) {
          this.sendFrame({
            type: 'hello',
            protocolVersion: PROTOCOL_VERSION,
            profileId: this.settings.profileId,
            label: this.settings.label,
            browserFamily: 'chromium',
            userAgent: typeof navigator !== 'undefined' ? navigator.userAgent : '',
            extensionOrigin: getExtensionOrigin(),
            ...(this.settings.paired ? { pairingToken: this.settings.pairingToken } : {}),
            cdpAvailable,
            blocklist: this.settings.blocklist,
            tabs,
          });
        }
      } finally {
        if (this.socketHelloPromise && this.resolveSocketHello === markHelloDone) {
          this.socketHelloPromise = null;
          this.resolveSocketHello = null;
        }
        markHelloDone();
      }
      this.broadcastUiState();
    };

    socket.onmessage = (event) => {
      let json: unknown;
      try {
        json = JSON.parse(String(event.data));
      } catch {
        return;
      }

      const parsed = HubToExtensionFrameSchema.safeParse(json);
      if (!parsed.success) return;

      const frame = parsed.data;
      switch (frame.type) {
        case 'ping':
          this.sendFrame({ type: 'pong', ts: frame.ts });
          break;
        case 'pong':
          break;
        case 'welcome':
          this.hubId = frame.hubId;
          this.authorized = frame.authorized;
          if (frame.authorized) {
            this.pairRequested = false;
            this.setBadge('');
            if (!this.settings.paired) {
              void updateExtensionSettings({ paired: true }).then((s) => {
                this.settings = s;
              });
            }
          }
          this.broadcastUiState();
          break;
        case 'auth_updated':
          this.authorized = frame.authorized;
          if (frame.authorized) {
            this.pairRequested = false;
            this.setBadge('');
          }
          void updateExtensionSettings({ paired: frame.authorized }).then((s) => {
            this.settings = s;
            this.broadcastUiState();
          });
          break;
        case 'pair_request':
          if (!this.authorized) {
            this.pairRequested = true;
            this.setBadge('PAIR');
            this.broadcastUiState();
          }
          break;
        case 'cmd_abort': {
          const active = this.activeCommands.get(frame.id);
          if (active) active.aborted = true;
          break;
        }
        case 'cmd': {
          void this.handleHubCommand(frame.id, frame.command, frame.args, frame.tabId);
          break;
        }
      }
    };

    socket.onclose = () => {
      markHelloDone();
      if (this.ws !== socket) return;
      this.socketHelloPromise = null;
      this.resolveSocketHello = null;
      this.connected = false;
      this.authorized = false;
      this.ws = null;
      if (this.heartbeatTimer) {
        clearInterval(this.heartbeatTimer);
        this.heartbeatTimer = null;
      }
      this.broadcastUiState();
      this.scheduleReconnect();
    };

    socket.onerror = () => {
      // onclose handles reconnect
    };
  }

  private scheduleReconnect(): void {
    if (this.disposed || this.reconnectTimer) return;
    const delay = Math.min(500 * Math.pow(1.5, this.reconnectAttempt++), 3000);
    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = null;
      if (!this.disposed) {
        void this.connectToHub().catch(() => undefined);
      }
    }, delay);
  }

  async dispose(): Promise<void> {
    this.disposed = true;
    if (this.reconnectTimer) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }
    if (this.heartbeatTimer) {
      clearInterval(this.heartbeatTimer);
      this.heartbeatTimer = null;
    }
    if (this.syncDebounceTimer) {
      clearTimeout(this.syncDebounceTimer);
      this.syncDebounceTimer = null;
    }
    await this.l2Engine.detachAll();
    if (this.ws) {
      try {
        this.ws.close();
      } catch {
        // Ignore
      }
      this.ws = null;
    }
  }

  // ── Content Script Messaging with Automatic On-Demand Injection ─────────────

  private async sendToContent(
    tabId: number,
    req: ContentScriptRequest,
    frameId = 0,
  ): Promise<unknown> {
    const unwrapResponse = (res: unknown): unknown => {
      if (res && typeof res === 'object' && '__bremError' in res) {
        throw new Error(String((res as { __bremError: unknown }).__bremError));
      }
      return res;
    };

    try {
      const res = await chromeApi.tabs.sendMessage(tabId, req, { frameId });
      return unwrapResponse(res);
    } catch (firstErr) {
      const msg = firstErr instanceof Error ? firstErr.message : String(firstErr);
      // Only attempt dynamic injection if the content script wasn't loaded yet
      if (!/receiving end does not exist|could not establish connection/i.test(msg)) {
        throw firstErr;
      }
      // Pre-existing open tab may not have content script injected yet -> inject dynamically!
      try {
        await chromeApi.scripting.executeScript({
          target: { tabId, allFrames: true },
          files: ['content-scripts/content.js'],
        });
        const retryRes = await chromeApi.tabs.sendMessage(tabId, req, { frameId });
        return unwrapResponse(retryRes);
      } catch (retryErr) {
        if (retryErr instanceof Error && !/receiving end does not exist/i.test(retryErr.message)) {
          throw retryErr;
        }
        throw firstErr;
      }
    }
  }

  // ── Security & Blocklist Enforcement ────────────────────────────────────────

  private assertUrlAllowed(url: string | undefined): void {
    if (!url) return;
    if (isRestrictedBrowserUrl(url)) {
      throw new Error(`Browser restricts extension access to internal URL: ${url}`);
    }
    const check = isUrlBlockedByList(url, this.settings.blocklist);
    if (check.blocked) {
      throw new Error(
        `Access blocked locally by BrowserRemote sensitive domain blocklist ("${check.matchedPattern}"): ${url}`,
      );
    }
  }

  private async resolveOperatingTab(explicitTabId?: number): Promise<chrome.tabs.Tab> {
    if (explicitTabId != null) {
      const tab = await chromeApi.tabs.get(explicitTabId);
      if (!tab?.id) throw new Error(`Tab ${explicitTabId} not found.`);
      return tab;
    }
    const preferredId = this.tabManager.getPreferredTabId();
    if (preferredId != null) {
      const preferred = await chromeApi.tabs.get(preferredId).catch(() => undefined);
      if (preferred?.id != null) return preferred;
    }
    const activeTabs = await chromeApi.tabs.query({ active: true, lastFocusedWindow: true });
    if (activeTabs[0]?.id != null) return activeTabs[0];
    const allTabs = await chromeApi.tabs.query({});
    if (allTabs[0]?.id != null) return allTabs[0];
    throw new Error('No open browser tabs found.');
  }

  // ── 8 Core Command Implementations ──────────────────────────────────────────

  private async handleHubCommand(
    cmdId: string,
    command: CoreToolName,
    rawArgs: Record<string, unknown>,
    explicitTabId?: number,
  ): Promise<void> {
    if (!this.authorized) {
      this.sendFrame({
        type: 'cmd_result',
        id: cmdId,
        ok: false,
        error:
          'Browser profile is not paired. Click "Approve & Pair Profile" in the BrowserRemote extension popup or side panel.',
        errorCode: 'UNAUTHORIZED_PROFILE',
      });
      return;
    }

    const t0 = performance.now();
    const cmdCtx = { aborted: false, tabId: explicitTabId };
    this.activeCommands.set(cmdId, cmdCtx);
    this.broadcastUiState();

    let engineUsed: 'l1' | 'l2' | undefined;
    let detail = '';

    try {
      const result = await this.executeTool(
        command,
        rawArgs,
        explicitTabId,
        cmdCtx,
        (eng, det, resolvedTab) => {
          engineUsed = eng;
          detail = det;
          cmdCtx.tabId = resolvedTab;
        },
      );

      if (cmdCtx.aborted) {
        throw new Error('Command aborted by Kill Switch');
      }

      const elapsedMs = Math.round((performance.now() - t0) * 100) / 100;
      this.pushTelemetryLog({
        id: cmdId,
        ts: new Date().toISOString(),
        tool: command,
        detail: detail || command,
        tabId: cmdCtx.tabId,
        engine: engineUsed,
        elapsedMs,
        ok: true,
      });

      this.sendFrame({
        type: 'cmd_result',
        id: cmdId,
        ok: true,
        result,
      });
    } catch (err) {
      const elapsedMs = Math.round((performance.now() - t0) * 100) / 100;
      const errorMsg = err instanceof Error ? err.message : String(err);
      this.pushTelemetryLog({
        id: cmdId,
        ts: new Date().toISOString(),
        tool: command,
        detail: detail || command,
        tabId: cmdCtx.tabId,
        engine: engineUsed,
        elapsedMs,
        ok: false,
        error: errorMsg,
      });

      this.sendFrame({
        type: 'cmd_result',
        id: cmdId,
        ok: false,
        error: errorMsg,
      });
    } finally {
      this.activeCommands.delete(cmdId);
      if (this.activeCommands.size === 0) {
        this.tabManager.scheduleIdleCleanup();
      }
      this.broadcastUiState();
    }
  }

  private async executeTool(
    command: CoreToolName,
    rawArgs: Record<string, unknown>,
    explicitTabId: number | undefined,
    cmdCtx: { aborted: boolean },
    onMeta: (engine: 'l1' | 'l2' | undefined, detail: string, tabId?: number) => void,
  ): Promise<unknown> {
    switch (command) {
      case 'tab':
        return this.execTab(rawArgs as unknown as TabArgs, explicitTabId, onMeta);

      case 'navigate':
        return this.execNavigate(rawArgs as unknown as NavigateArgs, explicitTabId, onMeta);

      case 'snapshot':
        return this.execSnapshot(rawArgs as unknown as SnapshotArgs, explicitTabId, onMeta);

      case 'act':
        return this.execAct(rawArgs as unknown as ActArgs, explicitTabId, onMeta, cmdCtx);

      case 'flow':
        return this.execFlow(rawArgs as unknown as FlowArgs, explicitTabId, cmdCtx, onMeta);

      case 'eval':
        return this.execEval(rawArgs as unknown as EvalArgs, explicitTabId, onMeta);

      case 'inspect':
        return this.execInspect(rawArgs as unknown as InspectArgs, explicitTabId, onMeta);

      default:
        throw new Error(`Unsupported extension command: ${command}`);
    }
  }

  private async execTab(
    args: TabArgs,
    explicitTabId: number | undefined,
    onMeta: (engine: 'l1' | 'l2' | undefined, detail: string, tabId?: number) => void,
  ): Promise<unknown> {
    const action = args.action || 'list';
    onMeta('l1', `tab:${action}`, explicitTabId);

    if (action === 'list') {
      return { ok: true, tabs: await this.queryTabSummaries() };
    }

    if (action === 'new') {
      const rawUrl = (args.url ?? '').trim();
      const url = rawUrl || 'about:blank';
      const hasNavigableUrl = Boolean(rawUrl) && rawUrl.toLowerCase() !== 'about:blank';
      this.assertUrlAllowed(url);
      const active = args.active ?? false;
      const created = await chromeApi.tabs.create({ url, active });
      let finalUrl = created.url || url;
      let finalTitle = created.title ?? '';
      let snapshot: SnapshotResult | undefined;

      if (created.id != null) {
        const createdId = created.id;
        onMeta('l1', `tab:new ${hasNavigableUrl ? url : ''}`.trim(), createdId);

        // Register navigation listener synchronously BEFORE any async mute/group IPCs
        // so fast or redirecting navigations never miss `onUpdated` transitions!
        const navWait = hasNavigableUrl
          ? this.beginTabNavigationWait(
              createdId,
              args.waitUntil ?? 'domcontentloaded',
              args.timeoutMs ?? 15000,
              {
                isNewTab: true,
                initialStatus: created.status,
                targetUrl: url,
              },
            )
          : null;

        try {
          const shouldMute = args.muted ?? (!active && this.settings.autoMuteBackground);
          if (shouldMute) {
            await chromeApi.tabs.update(createdId, { muted: true }).catch(() => undefined);
          }

          if (navWait) {
            await navWait.promise;
            const loadedTab = await chromeApi.tabs.get(createdId).catch(() => created);
            finalUrl = loadedTab?.url || finalUrl;
            finalTitle = loadedTab?.title ?? finalTitle;
            try {
              this.assertUrlAllowed(finalUrl);
            } catch (blockErr) {
              // Close the tab immediately if it redirected to a blocklisted or restricted URL
              // so it never lingers open or poisons `getPreferredTabId()`!
              await chromeApi.tabs?.remove?.(createdId).catch(() => undefined);
              this.tabManager.onTabRemoved(createdId);
              throw blockErr;
            }
          }
        } finally {
          navWait?.cancel();
        }

        this.tabManager.markDedicatedTab(createdId);
        await this.tabManager.markTabOperating(createdId, this.settings);

        if (hasNavigableUrl && args.includeSnapshot !== false && !isRestrictedBrowserUrl(finalUrl)) {
          try {
            snapshot = await this.captureMultiFrameSnapshot(createdId, {
              mode: 'landmarks',
              limit: args.snapshotLimit ?? 80,
              includeFrames: true,
            });
            if (snapshot.title && !finalTitle) {
              finalTitle = snapshot.title;
            }
          } catch {
            // Fallback if blank/non-HTML document
          }
        }
      }

      const tabs = await this.queryTabSummaries();
      return {
        ok: true,
        tabId: created.id,
        url: finalUrl,
        title: finalTitle,
        active,
        tabs,
        ...(snapshot ? { snapshot } : {}),
      };
    }

    const targetTab = await this.resolveOperatingTab(args.tabId ?? explicitTabId);
    const tabId = targetTab.id!;
    onMeta('l1', `tab:${action}`, tabId);

    switch (action) {
      case 'activate':
        await chromeApi.tabs.update(tabId, { active: true });
        if (targetTab.windowId != null) {
          await chromeApi.windows?.update?.(targetTab.windowId, { focused: true }).catch(() => undefined);
        }
        break;
      case 'close':
        await chromeApi.tabs.remove(tabId);
        break;
      case 'mute':
        await chromeApi.tabs.update(tabId, { muted: true });
        break;
      case 'unmute':
        await chromeApi.tabs.update(tabId, { muted: false });
        break;
      case 'group':
        await this.tabManager.markTabOperating(tabId, {
          ...this.settings,
          enableTabGrouping: true,
        });
        break;
      case 'ungroup':
        if (typeof chromeApi.tabs.ungroup === 'function') {
          await chromeApi.tabs.ungroup([tabId]).catch(() => undefined);
        }
        break;
    }

    return { ok: true, tabId, tabs: await this.queryTabSummaries() };
  }

  private beginTabNavigationWait(
    tabId: number,
    waitUntil: 'domcontentloaded' | 'load' | 'none',
    timeoutMs = 15000,
    options: {
      previousUrl?: string;
      initialStatus?: string;
      isNewTab?: boolean;
      targetUrl?: string;
      alreadySawLoading?: boolean;
      hasPendingMainFrame?: () => boolean;
      isNonNavigatingMainFrame?: () => boolean;
      isMainFrameCompleted?: () => boolean;
      subscribeMainFrameSettled?: (cb: () => void) => () => void;
      checkImmediately?: boolean;
    } = {},
  ): { promise: Promise<void>; markDispatched: () => void; cancel: () => void } {
    if (waitUntil === 'none') {
      return {
        promise: Promise.resolve(),
        markDispatched: () => undefined,
        cancel: () => undefined,
      };
    }

    let settled = false;
    // Only treat initialStatus === 'loading' as navigation-in-progress when `tabs.create` just opened a new tab;
    // on an existing tab, pre-navigation `'loading'` belongs to the previous load and must NOT resolve early!
    let sawLoading = Boolean(
      (options.isNewTab && options.initialStatus === 'loading') || options.alreadySawLoading,
    );
    let sawUrlChange = false;
    let dispatched = Boolean(options.isNewTab);
    let probingDomReady = false;
    const sameDocFragmentNav = isSameDocumentFragmentNav(options.previousUrl, options.targetUrl);

    let timer: ReturnType<typeof setTimeout> | null = null;
    let pollTimer: ReturnType<typeof setInterval> | null = null;
    let initialCheckTimer: ReturnType<typeof setTimeout> | null = null;
    let nonNavConfirmTimer: ReturnType<typeof setTimeout> | null = null;
    let unsubMainFrameSettled: (() => void) | null = null;
    let resolvePromise!: () => void;

    const clearNonNavConfirm = () => {
      if (nonNavConfirmTimer) {
        clearTimeout(nonNavConfirmTimer);
        nonNavConfirmTimer = null;
      }
    };

    const cleanup = () => {
      if (settled) return;
      settled = true;
      if (timer) clearTimeout(timer);
      if (pollTimer) clearInterval(pollTimer);
      if (initialCheckTimer) clearTimeout(initialCheckTimer);
      clearNonNavConfirm();
      unsubMainFrameSettled?.();
      unsubMainFrameSettled = null;
      chromeApi.tabs.onUpdated.removeListener(listener);
      resolvePromise();
    };

    const probeDomContentLoaded = async (committedUrl: string) => {
      if (settled || probingDomReady || !chromeApi?.tabs?.sendMessage) return;
      probingDomReady = true;
      try {
        const res = (await chromeApi.tabs.sendMessage(
          tabId,
          { type: 'brem:ready_state' },
          { frameId: 0 },
        )) as { readyState?: string; url?: string } | undefined;
        const urlMatchesCommitted =
          !res?.url ||
          res.url === committedUrl ||
          (options.previousUrl !== undefined && res.url !== options.previousUrl);
        if (
          !settled &&
          res &&
          (res.readyState === 'interactive' || res.readyState === 'complete') &&
          urlMatchesCommitted
        ) {
          cleanup();
        }
      } catch {
        // Content script not ready yet; wait for next poll / onUpdated
      } finally {
        probingDomReady = false;
      }
    };

    const checkTabState = async () => {
      if (settled) return;
      try {
        const t = await chromeApi.tabs.get(tabId);
        if (settled) return;
        if (!t) {
          cleanup();
          return;
        }
        const curUrl = t.url ?? '';
        const pendingUrl = (t as chrome.tabs.Tab & { pendingUrl?: string }).pendingUrl;
        const mainFramePending = Boolean(options.hasPendingMainFrame?.());
        if (options.previousUrl !== undefined && curUrl !== options.previousUrl) {
          sawUrlChange = true;
        }
        if (
          Boolean(pendingUrl) ||
          (t.status === 'loading' && (options.initialStatus !== 'loading' || sawUrlChange))
        ) {
          sawLoading = true;
        }

        if (t.status === 'loading' || Boolean(pendingUrl) || (mainFramePending && !sawUrlChange)) {
          clearNonNavConfirm();
          const urlCommitted = options.isNewTab
            ? Boolean(curUrl && curUrl !== 'about:blank')
            : sawUrlChange;
          if (waitUntil === 'domcontentloaded' && !pendingUrl && urlCommitted) {
            await probeDomContentLoaded(curUrl);
          }
          return;
        }

        if (t.status === 'complete') {
          if (options.isNewTab) {
            if (Boolean(curUrl && curUrl !== 'about:blank') || sawLoading) {
              cleanup();
            }
            return;
          }
          if (options.previousUrl !== undefined) {
            // Same-document #fragment navigations never enter status='loading'
            if (
              sawLoading ||
              sawUrlChange ||
              (sameDocFragmentNav && dispatched) ||
              Boolean(options.isMainFrameCompleted?.())
            ) {
              cleanup();
              return;
            }
            // Non-committing main_frame (HTTP 204/205, Content-Disposition: attachment, ERR_ABORTED):
            // confirm briefly (60ms) that no follow-up navigation starts, then exit without stalling 10s!
            if (Boolean(options.isNonNavigatingMainFrame?.())) {
              if (!nonNavConfirmTimer) {
                nonNavConfirmTimer = setTimeout(() => {
                  nonNavConfirmTimer = null;
                  if (
                    !settled &&
                    Boolean(options.isNonNavigatingMainFrame?.()) &&
                    !options.hasPendingMainFrame?.()
                  ) {
                    cleanup();
                  }
                }, 60);
              }
            }
            return;
          }
          cleanup();
        }
      } catch {
        cleanup();
      }
    };

    const listener = (
      updatedId: number,
      info: chrome.tabs.TabChangeInfo,
      updatedTab?: chrome.tabs.Tab,
    ) => {
      if (updatedId !== tabId || settled) return;
      const pendingUrl = (updatedTab as (chrome.tabs.Tab & { pendingUrl?: string }) | undefined)
        ?.pendingUrl;
      if (info.status === 'loading' || Boolean(pendingUrl)) {
        sawLoading = true;
        clearNonNavConfirm();
      }
      const observedUrl = info.url ?? updatedTab?.url;
      if (
        options.previousUrl !== undefined &&
        observedUrl !== undefined &&
        observedUrl !== options.previousUrl
      ) {
        sawUrlChange = true;
        clearNonNavConfirm();
      }
      if (
        waitUntil === 'domcontentloaded' &&
        !pendingUrl &&
        (info.status === 'loading' || updatedTab?.status === 'loading') &&
        observedUrl &&
        (options.isNewTab ? observedUrl !== 'about:blank' : sawUrlChange)
      ) {
        void probeDomContentLoaded(observedUrl);
      }
      if (info.status === 'complete') {
        if (Boolean(pendingUrl) || (Boolean(options.hasPendingMainFrame?.()) && !sawUrlChange)) {
          void checkTabState();
          return;
        }
        if (options.isNewTab) {
          if (observedUrl && observedUrl !== 'about:blank') {
            cleanup();
          } else {
            void checkTabState();
          }
          return;
        }
        if (options.previousUrl !== undefined && !sawLoading && !sawUrlChange) {
          void checkTabState();
          return;
        }
        cleanup();
        return;
      }
      if (sawUrlChange && !info.status) {
        void checkTabState();
      }
    };

    const promise = new Promise<void>((resolve) => {
      resolvePromise = resolve;
      timer = setTimeout(cleanup, timeoutMs);
      chromeApi.tabs.onUpdated.addListener(listener);
      unsubMainFrameSettled =
        options.subscribeMainFrameSettled?.(() => {
          if (!settled) void checkTabState();
        }) ?? null;
      initialCheckTimer = setTimeout(() => {
        void checkTabState();
      }, options.checkImmediately ? 0 : 25);
      pollTimer = setInterval(() => {
        void checkTabState();
      }, 80);
    });

    return {
      promise,
      markDispatched: () => {
        dispatched = true;
        if (sameDocFragmentNav || options.checkImmediately) {
          void checkTabState();
        }
      },
      cancel: cleanup,
    };
  }

  private async waitForTabNavigationComplete(
    tabId: number,
    waitUntil: 'domcontentloaded' | 'load' | 'none',
    timeoutMs = 15000,
    options: {
      previousUrl?: string;
      initialStatus?: string;
      isNewTab?: boolean;
      targetUrl?: string;
      alreadySawLoading?: boolean;
      hasPendingMainFrame?: () => boolean;
      isNonNavigatingMainFrame?: () => boolean;
      isMainFrameCompleted?: () => boolean;
      subscribeMainFrameSettled?: (cb: () => void) => () => void;
      checkImmediately?: boolean;
    } = {},
  ): Promise<void> {
    const navWait = this.beginTabNavigationWait(tabId, waitUntil, timeoutMs, options);
    navWait.markDispatched();
    await navWait.promise;
  }

  private async execNavigate(
    args: NavigateArgs,
    explicitTabId: number | undefined,
    onMeta: (engine: 'l1' | 'l2' | undefined, detail: string, tabId?: number) => void,
  ): Promise<unknown> {
    const tab = await this.resolveOperatingTab(args.tabId ?? explicitTabId);
    const tabId = tab.id!;
    const previousUrl = tab.url ?? '';
    const navAction = args.action ?? 'goto';
    onMeta('l1', `nav:${navAction} ${args.url ?? ''}`.trim(), tabId);

    await this.tabManager.markTabOperating(tabId, this.settings);

    if (navAction === 'goto') {
      if (!args.url) throw new Error('`navigate` with action="goto" requires `url`.');
      this.assertUrlAllowed(args.url);
    }

    const navWait = this.beginTabNavigationWait(
      tabId,
      args.waitUntil ?? 'domcontentloaded',
      args.timeoutMs ?? 15000,
      {
        previousUrl,
        initialStatus: tab.status,
        targetUrl: navAction === 'goto' ? args.url : undefined,
      },
    );

    try {
      if (navAction === 'goto') {
        await chromeApi.tabs.update(tabId, { url: args.url! });
      } else if (navAction === 'reload') {
        await chromeApi.tabs.reload(tabId);
      } else if (navAction === 'back') {
        if (typeof chromeApi.tabs.goBack === 'function') {
          await chromeApi.tabs.goBack(tabId);
        } else {
          await evalInMainWorld(tabId, 'history.back()');
        }
      } else if (navAction === 'forward') {
        if (typeof chromeApi.tabs.goForward === 'function') {
          await chromeApi.tabs.goForward(tabId);
        } else {
          await evalInMainWorld(tabId, 'history.forward()');
        }
      }

      navWait.markDispatched();
      await navWait.promise;
    } finally {
      navWait.cancel();
    }

    const updatedTab = await chromeApi.tabs.get(tabId);
    this.assertUrlAllowed(updatedTab.url);

    if (args.includeSnapshot !== false && !isRestrictedBrowserUrl(updatedTab.url)) {
      try {
        const snap = await this.captureMultiFrameSnapshot(tabId, {
          mode: 'landmarks',
          limit: args.snapshotLimit ?? 80,
          includeFrames: true,
        });
        return {
          ...snap,
          navigated: true,
        };
      } catch {
        // Fallback if page is blank/non-HTML
      }
    }

    return {
      ok: true,
      navigated: true,
      tabId,
      url: updatedTab.url ?? '',
      title: updatedTab.title ?? '',
    };
  }

  private async captureMultiFrameSnapshot(
    tabId: number,
    args: Partial<SnapshotArgs>,
  ): Promise<SnapshotResult> {
    const willAggregateChildFrames =
      args.includeFrames !== false &&
      !args.selector &&
      args.mode !== 'text' &&
      args.scope !== 'nav';
    const topSnap = (await this.sendToContent(
      tabId,
      {
        type: 'brem:snapshot',
        frameId: 0,
        tabId,
        skipSameOriginUrlFrames: willAggregateChildFrames,
        args: {
          mode: args.mode ?? 'landmarks',
          scope: args.scope ?? 'all',
          query: args.query,
          selector: args.selector,
          limit: args.limit ?? 120,
          depth: args.depth ?? 16,
          includeFrames: args.includeFrames ?? true,
        },
      },
      0,
    )) as SnapshotResult;

    // Skip extra `scripting.executeScript(allFrames: true)` IPC round-trip when top document has zero frame elements!
    if (!willAggregateChildFrames || !topSnap.hasChildFrames) {
      return topSnap;
    }

    // Discover cross-origin subframes via scripting.executeScript(allFrames: true)
    let frameEntries: Array<{ frameId: number; result?: string }> = [];
    try {
      frameEntries = (await chromeApi.scripting.executeScript({
        target: { tabId, allFrames: true },
        func: () => window.location.href,
      })) as Array<{ frameId: number; result?: string }>;
    } catch {
      frameEntries = [];
    }

    const childFrames = frameEntries.filter(
      (f) => f.frameId > 0 && f.result && f.result !== 'about:blank' && !isRestrictedBrowserUrl(f.result),
    );

    if (childFrames.length === 0) {
      return topSnap;
    }

    const totalMaxLimit = Math.min(Math.max(args.limit ?? 120, 1), 500);
    const extraTrees: string[] = [];
    let extraRefs = 0;
    let subTruncated = false;

    for (const cf of childFrames.slice(0, 6)) {
      const remainingBudget = totalMaxLimit - topSnap.refsCount - extraRefs;
      if (remainingBudget <= 0) {
        subTruncated = true;
        break;
      }
      const check = isUrlBlockedByList(cf.result, this.settings.blocklist);
      if (check.blocked) continue;
      try {
        const subSnap = (await this.sendToContent(
          tabId,
          {
            type: 'brem:snapshot',
            frameId: cf.frameId,
            tabId,
            args: {
              mode: 'interactive',
              scope:
                args.scope === 'dialog'
                  ? 'dialog'
                  : args.scope === 'viewport'
                    ? 'viewport'
                    : 'all',
              query: args.query,
              limit: Math.min(25, remainingBudget),
              depth: 12,
              includeFrames: false,
            },
          },
          cf.frameId,
        )) as SnapshotResult;

        if (subSnap.truncated) {
          subTruncated = true;
        }
        if (subSnap.refsCount > 0) {
          extraRefs += subSnap.refsCount;
          extraTrees.push(`[Iframe frameId=${cf.frameId} (${cf.result})]\n${subSnap.tree}`);
        }
      } catch {
        // Ignore inaccessible frame
      }
    }

    if (extraTrees.length > 0) {
      return {
        ...topSnap,
        tree: `${topSnap.tree}\n${extraTrees.join('\n')}`,
        refsCount: topSnap.refsCount + extraRefs,
        truncated: topSnap.truncated || subTruncated,
      };
    }

    if (subTruncated && !topSnap.truncated) {
      return {
        ...topSnap,
        truncated: true,
      };
    }

    return topSnap;
  }

  private async execSnapshot(
    args: SnapshotArgs,
    explicitTabId: number | undefined,
    onMeta: (engine: 'l1' | 'l2' | undefined, detail: string, tabId?: number) => void,
  ): Promise<SnapshotResult> {
    const tab = await this.resolveOperatingTab(args.tabId ?? explicitTabId);
    const tabId = tab.id!;
    this.assertUrlAllowed(tab.url);
    onMeta('l1', `snapshot:${args.mode ?? 'landmarks'}`, tabId);

    await this.tabManager.markTabOperating(tabId, this.settings);
    return this.captureMultiFrameSnapshot(tabId, args);
  }

  private async resolveSubframeOffsetForL2(
    tabId: number,
    frameId: number,
  ): Promise<{ x: number; y: number }> {
    if (!frameId || frameId <= 0) return { x: 0, y: 0 };
    const probeId = `fp_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;
    try {
      const readPromise = this.sendToContent(
        tabId,
        { type: 'brem:read_frame_probe', probeId, timeoutMs: 80 },
        0,
      ) as Promise<{ x: number; y: number }>;
      const emitRes = (await this.sendToContent(
        tabId,
        { type: 'brem:emit_frame_probe', probeId },
        frameId,
      )) as { isTop?: boolean };
      if (emitRes?.isTop) {
        return { x: 0, y: 0 };
      }
      const offset = await readPromise;
      return {
        x: typeof offset?.x === 'number' ? offset.x : 0,
        y: typeof offset?.y === 'number' ? offset.y : 0,
      };
    } catch {
      return { x: 0, y: 0 };
    }
  }

  private beginActNavigationMonitor(
    tabId: number,
    frameId: number,
    preUrl: string,
    preStatus: string | undefined,
    prePendingUrl: string | undefined,
  ): ActNavigationMonitor {
    const mainFrameSeqBefore = this.netTracker.getMainFrameSeq(tabId);
    const subFrameSeqBefore = this.netTracker.getSubFrameSeq(tabId);
    let sawTabLoading = false;
    let sawMainFrame = false;
    let completedAfterNav = false;
    let sawSameDocUrlChange = false;
    let disposed = false;
    const waiters = new Set<(started: boolean) => void>();

    const notifyWaiters = (started: boolean) => {
      if (waiters.size === 0) return;
      for (const resolve of [...waiters]) {
        waiters.delete(resolve);
        resolve(started);
      }
    };

    const isSubFrameOnlyLoading = (pending?: string, observedUrl?: string): boolean => {
      const hasMainFrameSignal =
        sawMainFrame ||
        this.netTracker.getMainFrameSeq(tabId) > mainFrameSeqBefore ||
        Boolean(pending && pending !== prePendingUrl) ||
        Boolean(observedUrl && observedUrl !== preUrl);
      return !hasMainFrameSignal && this.netTracker.getSubFrameSeq(tabId) > subFrameSeqBefore;
    };

    const onUpdated = (
      updatedId: number,
      info: chrome.tabs.TabChangeInfo,
      updatedTab?: chrome.tabs.Tab,
    ) => {
      if (disposed || updatedId !== tabId) return;
      const pending = (updatedTab as (chrome.tabs.Tab & { pendingUrl?: string }) | undefined)
        ?.pendingUrl;
      const observedUrl = info.url ?? updatedTab?.url;
      if (pending && pending !== prePendingUrl) {
        sawTabLoading = true;
        completedAfterNav = false;
        notifyWaiters(true);
      }
      if (info.status === 'loading' && frameId === 0 && !isSubFrameOnlyLoading(pending, observedUrl)) {
        sawTabLoading = true;
        completedAfterNav = false;
        notifyWaiters(true);
      }
      if (info.status === 'complete' && (sawTabLoading || sawMainFrame)) {
        completedAfterNav = true;
      } else if (
        observedUrl &&
        observedUrl !== preUrl &&
        !sawTabLoading &&
        !sawMainFrame &&
        !pending &&
        updatedTab?.status === 'complete' &&
        info.status !== 'loading'
      ) {
        sawSameDocUrlChange = true;
        notifyWaiters(false);
      }
    };

    const unsubMainFrame = this.netTracker.onMainFrameRequest((reqTabId) => {
      if (disposed || reqTabId !== tabId) return;
      sawMainFrame = true;
      completedAfterNav = false;
      notifyWaiters(true);
    });

    chromeApi?.tabs?.onUpdated?.addListener?.(onUpdated);

    const hasNavigationStarted = async (reportedUrl?: string): Promise<boolean> => {
      if (
        sawMainFrame ||
        this.netTracker.getMainFrameSeq(tabId) > mainFrameSeqBefore ||
        this.netTracker.hasInFlightMainFrame(tabId, mainFrameSeqBefore)
      ) {
        sawMainFrame = true;
        return true;
      }
      if (frameId === 0 && sawTabLoading) {
        return true;
      }
      const curTab = await chromeApi.tabs.get(tabId).catch(() => undefined);
      if (!curTab) return false;
      const curPending = (curTab as chrome.tabs.Tab & { pendingUrl?: string }).pendingUrl;
      if (curPending && curPending !== prePendingUrl) {
        sawTabLoading = true;
        return true;
      }
      const curUrl = curTab.url ?? '';
      if (
        frameId === 0 &&
        curTab.status === 'loading' &&
        preStatus !== 'loading' &&
        !isSubFrameOnlyLoading(curPending, curUrl)
      ) {
        sawTabLoading = true;
        return true;
      }
      if (reportedUrl && curUrl && curUrl !== reportedUrl && curUrl !== preUrl) {
        return true;
      }
      return false;
    };

    const waitForNavSignal = async (maxWaitMs = 150, reportedUrl?: string): Promise<boolean> => {
      if (await hasNavigationStarted(reportedUrl)) return true;
      if (disposed || sawSameDocUrlChange || maxWaitMs <= 0) return false;

      return new Promise<boolean>((resolve) => {
        let settled = false;
        let timeoutId: ReturnType<typeof setTimeout> | null = null;
        let pollId: ReturnType<typeof setInterval> | null = null;

        const done = (started: boolean) => {
          if (settled) return;
          settled = true;
          waiters.delete(done);
          if (timeoutId) clearTimeout(timeoutId);
          if (pollId) clearInterval(pollId);
          resolve(started);
        };

        waiters.add(done);
        timeoutId = setTimeout(() => {
          void hasNavigationStarted(reportedUrl).then((started) => done(started));
        }, maxWaitMs);
        pollId = setInterval(() => {
          void hasNavigationStarted(reportedUrl).then((started) => {
            if (started) done(true);
          });
        }, 35);
      });
    };

    const dispose = () => {
      if (disposed) return;
      disposed = true;
      chromeApi?.tabs?.onUpdated?.removeListener?.(onUpdated);
      unsubMainFrame();
      notifyWaiters(false);
    };

    return {
      get mainFrameSeqBefore() {
        return mainFrameSeqBefore;
      },
      get sawTabLoading() {
        return sawTabLoading;
      },
      get sawMainFrame() {
        return sawMainFrame;
      },
      get completedAfterNav() {
        return completedAfterNav;
      },
      hasNavigationStarted,
      waitForNavSignal,
      dispose,
    };
  }

  private async recoverActAfterNavigation(
    tabId: number,
    args: ActArgs,
    preUrl: string,
    preTitle: string,
    engineUsed: 'l1' | 'l2',
    startedAt: number,
    targetLabel: string,
    navContext?: {
      preStatus?: string;
      alreadySawLoading?: boolean;
      mainFrameSeqBefore?: number;
      sawMainFrame?: boolean;
      frameId?: number;
    },
  ): Promise<ActResult> {
    const seqBefore = navContext?.mainFrameSeqBefore;
    const isSubFrameOnlyUnload = Boolean(
      navContext?.frameId && navContext.frameId > 0 && !navContext.sawMainFrame,
    );
    const hasPendingMainFrame = () =>
      seqBefore !== undefined
        ? this.netTracker.hasInFlightMainFrame(tabId, seqBefore)
        : this.netTracker.hasInFlightMainFrame(tabId);
    const isNonNavigatingMainFrame = () => {
      if (seqBefore === undefined || hasPendingMainFrame()) return false;
      return this.netTracker.getMainFrameOutcomeSince(tabId, seqBefore)?.outcome === 'non_navigating';
    };
    const isMainFrameCompleted = () => {
      if (seqBefore === undefined || hasPendingMainFrame()) return false;
      return this.netTracker.getMainFrameOutcomeSince(tabId, seqBefore)?.outcome === 'completed';
    };

    await this.waitForTabNavigationComplete(tabId, 'domcontentloaded', 10000, {
      previousUrl: preUrl,
      initialStatus: navContext?.alreadySawLoading ? undefined : navContext?.preStatus,
      alreadySawLoading: Boolean(navContext?.alreadySawLoading || isSubFrameOnlyUnload),
      hasPendingMainFrame,
      isNonNavigatingMainFrame,
      isMainFrameCompleted,
      subscribeMainFrameSettled: (cb) =>
        this.netTracker.onMainFrameSettled((settledTabId) => {
          if (settledTabId === tabId) cb();
        }),
      checkImmediately: true,
    });
    const postTab = await chromeApi.tabs.get(tabId);
    let currentUrl = postTab.url ?? '';
    let currentTitle = postTab.title ?? '';
    this.assertUrlAllowed(currentUrl);

    const mainOutcome =
      seqBefore !== undefined
        ? this.netTracker.getMainFrameOutcomeSince(tabId, seqBefore)
        : undefined;
    const didNotCommit = mainOutcome?.outcome === 'non_navigating' && currentUrl === preUrl;

    let diff: IncrementalDiff | undefined;
    if (args.diff !== false) {
      if (didNotCommit) {
        diff = {
          urlChanged: false,
          previousUrl: preUrl,
          currentUrl,
          titleChanged: preTitle !== currentTitle,
          currentTitle,
          modalsAdded: [],
          addedElements: [],
          changedElements: [],
          removedCount: 0,
          mutationCount: 0,
          summary: 'Navigation did not commit (download, 204, or aborted)',
        };
      } else {
        const addedElements: IncrementalDiff['addedElements'] = [];
        const modalsAdded: string[] = [];
        if (!isRestrictedBrowserUrl(currentUrl)) {
          try {
            const snap = await this.captureMultiFrameSnapshot(tabId, {
              mode: 'interactive',
              limit: 15,
              includeFrames: false,
            });
            if (snap.url && !isRestrictedBrowserUrl(snap.url)) {
              this.assertUrlAllowed(snap.url);
              currentUrl = snap.url;
            }
            if (snap.title) {
              currentTitle = snap.title;
            }
            const lines = snap.tree.split('\n');
            for (const line of lines) {
              const m = /^\s+(@e\d+)\s+(\S+)(?:\s+"([^"]*)")?/.exec(line);
              if (m && addedElements.length < 12) {
                addedElements.push({
                  ref: m[1]!,
                  role: m[2]!,
                  name: m[3] ?? '',
                  section: 'main',
                });
              }
            }
          } catch {
            // Ignore if blank or still settling
          }
        }
        const summaryParts = [
          preUrl !== currentUrl
            ? `URL -> ${currentUrl || '(navigated)'}`
            : `Reloaded -> ${currentUrl || '(reloaded)'}`,
        ];
        if (addedElements.length > 0) {
          summaryParts.push(`Added (${addedElements.length}):`);
          for (const a of addedElements.slice(0, 8)) {
            summaryParts.push(`  + ${a.ref} ${a.role}${a.name ? ` "${a.name}"` : ''}`);
          }
        }
        diff = {
          urlChanged: preUrl !== currentUrl,
          previousUrl: preUrl,
          currentUrl,
          titleChanged: preTitle !== currentTitle,
          currentTitle,
          modalsAdded,
          addedElements,
          changedElements: [],
          removedCount: 0,
          mutationCount: 1,
          summary: summaryParts.join('\n'),
        };
      }
    }

    return {
      ok: true,
      tabId,
      kind: args.kind,
      target: targetLabel,
      engineUsed,
      elapsedMs: Math.round((performance.now() - startedAt) * 100) / 100,
      url: currentUrl,
      title: currentTitle,
      ...(diff ? { diff } : {}),
    };
  }

  private async execAct(
    args: ActArgs,
    explicitTabId: number | undefined,
    onMeta: (engine: 'l1' | 'l2' | undefined, detail: string, tabId?: number) => void,
    cmdCtx?: { aborted: boolean },
  ): Promise<ActResult> {
    const tab = await this.resolveOperatingTab(args.tabId ?? explicitTabId);
    const tabId = tab.id!;
    const preUrl = tab.url ?? '';
    const preTitle = tab.title ?? '';
    const preStatus = tab.status;
    const prePendingUrl = (tab as chrome.tabs.Tab & { pendingUrl?: string }).pendingUrl;
    this.assertUrlAllowed(preUrl);

    let frameId = 0;
    if (args.ref) {
      frameId = parseElementRef(args.ref).frameId;
    }
    const toFrameId =
      args.kind === 'drag' && args.toRef ? parseElementRef(args.toRef).frameId : frameId;
    const isCrossFrameDrag =
      args.kind === 'drag' && Boolean(args.toRef) && toFrameId !== frameId;

    const l2UnsupportedDomStateKind =
      args.kind === 'select' || args.kind === 'check' || args.kind === 'uncheck';
    const requestedEngine = args.engine ?? 'auto';
    const strictL2 = requestedEngine === 'l2' && !l2UnsupportedDomStateKind;
    let wantL2 = strictL2;
    let allowAutoUploadL1Fallback = false;

    if (strictL2) {
      await this.l2Engine.assertAvailable();
    } else if (args.kind === 'upload' && requestedEngine === 'auto') {
      const l2Ready = await this.l2Engine.isAvailable();
      if (l2Ready && Boolean(args.files?.length)) {
        wantL2 = true;
        allowAutoUploadL1Fallback = Boolean(args.uploadedFiles?.length);
      }
    }

    await this.tabManager.markTabOperating(tabId, this.settings);

    if (wantL2) {
      onMeta('l2', `act:${args.kind} ${args.ref ?? ''}`.trim(), tabId);
      const t0 = performance.now();

      let preResolvedDest: { coords?: { x: number; y: number }; targetRef: string } | undefined;
      if (isCrossFrameDrag && args.toRef) {
        if (toFrameId > 0) {
          await this.resolveSubframeOffsetForL2(tabId, toFrameId);
        }
        preResolvedDest = (await this.sendToContent(
          tabId,
          {
            type: 'brem:prepare_l2',
            frameId: toFrameId,
            args: { ...args, kind: 'hover', ref: args.toRef, diff: false },
          },
          toFrameId,
        )) as { coords?: { x: number; y: number }; targetRef: string };
      }

      const frameOffset =
        frameId > 0 && args.kind !== 'upload'
          ? await this.resolveSubframeOffsetForL2(tabId, frameId)
          : { x: 0, y: 0 };

      // Strip base64 `uploadedFiles` before sending `brem:prepare_l2` so L2 does not redundantly IPC-clone file bytes.
      const prepArgs = args.uploadedFiles ? { ...args, uploadedFiles: undefined } : args;
      const prep = (await this.sendToContent(
        tabId,
        { type: 'brem:prepare_l2', frameId, args: prepArgs },
        frameId,
      )) as {
        baselineId: string;
        coords?: { x: number; y: number };
        toCoords?: { x: number; y: number };
        targetRef: string;
        cssSelector?: string;
        mayNavigate?: boolean;
      };

      const topCoords = prep.coords
        ? { x: prep.coords.x + frameOffset.x, y: prep.coords.y + frameOffset.y }
        : undefined;

      let topToCoords = prep.toCoords
        ? { x: prep.toCoords.x + frameOffset.x, y: prep.toCoords.y + frameOffset.y }
        : undefined;

      if (!topToCoords && preResolvedDest?.coords) {
        const toFrameOffset =
          toFrameId > 0 ? await this.resolveSubframeOffsetForL2(tabId, toFrameId) : { x: 0, y: 0 };
        topToCoords = {
          x: Math.round(preResolvedDest.coords.x + toFrameOffset.x + (args.deltaX ?? 0)),
          y: Math.round(preResolvedDest.coords.y + toFrameOffset.y + (args.deltaY ?? 0)),
        };
        prep.targetRef = `${prep.targetRef} -> ${preResolvedDest.targetRef}`;
      }

      const seqBefore = this.netTracker.getRequestSeq(tabId);
      const navMonitor = this.beginActNavigationMonitor(
        tabId,
        frameId,
        preUrl,
        preStatus,
        prePendingUrl,
      );

      let shouldFallbackUploadToL1 = false;
      try {
        try {
          await this.l2Engine.dispatchTrustedAct(
            tabId,
            args,
            topCoords,
            prep.cssSelector,
            topToCoords,
          );
        } catch (l2Err) {
          if (args.kind === 'upload') {
            await this.sendToContent(
              tabId,
              {
                type: 'brem:finish_l2_diff',
                frameId,
                baselineId: prep.baselineId,
                cleanupOnly: true,
              },
              frameId,
            ).catch(() => undefined);
          }
          if (
            allowAutoUploadL1Fallback &&
            !cmdCtx?.aborted &&
            isFallbackableCdpUploadError(l2Err, frameId)
          ) {
            shouldFallbackUploadToL1 = true;
          } else {
            throw l2Err;
          }
        }

        if (!shouldFallbackUploadToL1) {
          const recoverL2Nav = () =>
            this.recoverActAfterNavigation(
              tabId,
              args,
              preUrl,
              preTitle,
              'l2',
              t0,
              prep.targetRef,
              {
                preStatus,
                alreadySawLoading: navMonitor.sawTabLoading,
                mainFrameSeqBefore: navMonitor.mainFrameSeqBefore,
                sawMainFrame: navMonitor.sawMainFrame,
                frameId,
              },
            );

          if (await navMonitor.hasNavigationStarted()) {
            return await recoverL2Nav();
          }
          let waitedNavGrace = false;
          if (prep.mayNavigate) {
            waitedNavGrace = true;
            if (await navMonitor.waitForNavSignal(150)) {
              return await recoverL2Nav();
            }
          }

          let post: { diff?: ActResult['diff']; url?: string; title?: string };
          try {
            const waitedNet = await this.netTracker.waitForRequestsIdle(
              tabId,
              seqBefore,
              args.settleMs ?? 50,
              args.maxWaitMs ?? 300,
            );
            if (await navMonitor.hasNavigationStarted()) {
              return await recoverL2Nav();
            }
            post = (await this.sendToContent(
              tabId,
              {
                type: 'brem:finish_l2_diff',
                frameId,
                baselineId: prep.baselineId,
                waitMs: waitedNet || waitedNavGrace ? 0 : 45,
              },
              frameId,
            )) as { diff?: ActResult['diff']; url?: string; title?: string };
          } catch (err) {
            if (isFrameUnloadError(err)) {
              return await recoverL2Nav();
            }
            throw err;
          }

          if (await navMonitor.hasNavigationStarted(post.url)) {
            return await recoverL2Nav();
          }

          const finalUrl = post.url ?? tab.url ?? '';
          this.assertUrlAllowed(finalUrl);

          return {
            ok: true,
            tabId,
            kind: args.kind,
            target: prep.targetRef,
            engineUsed: 'l2',
            elapsedMs: Math.round((performance.now() - t0) * 100) / 100,
            url: finalUrl,
            title: post.title ?? tab.title ?? '',
            ...(post.diff ? { diff: post.diff } : {}),
          };
        }
      } finally {
        navMonitor.dispose();
      }
    }

    if (args.kind === 'upload' && !args.uploadedFiles?.length) {
      throw new Error(
        args.files?.length
          ? 'L1 upload requires inline file payload (`uploadedFiles`), which was skipped because the file exceeded the L1 inline limit or L2 CDP was expected. Enable L2 CDP in BrowserRemote panel to upload large files.'
          : 'No file payload provided for `upload`.',
      );
    }

    onMeta('l1', `act:${args.kind} ${args.ref ?? ''}`.trim(), tabId);
    const t0 = performance.now();
    const seqBefore = this.netTracker.getRequestSeq(tabId);

    if (isCrossFrameDrag) {
      const srcStart = (await this.sendToContent(
        tabId,
        { type: 'brem:drag_l1_source', frameId, args },
        frameId,
      )) as {
        sourceRef: string;
        html5DragActive: boolean;
        dataTransferEntries: Array<{ format: string; data: string }>;
      };

      const dropRes = (await this.sendToContent(
        tabId,
        {
          type: 'brem:drag_l1_drop',
          frameId: toFrameId,
          tabId,
          args,
          html5DragActive: srcStart.html5DragActive,
          dataTransferEntries: srcStart.dataTransferEntries,
        },
        toFrameId,
      )) as {
        destRef: string;
        diff?: IncrementalDiff;
        _baselineId?: string;
      };

      await this.sendToContent(
        tabId,
        {
          type: 'brem:drag_l1_end',
          frameId,
          ref: srcStart.sourceRef,
          modifiers: args.modifiers,
          html5DragActive: srcStart.html5DragActive,
          dataTransferEntries: srcStart.dataTransferEntries,
        },
        frameId,
      ).catch(() => undefined);

      let crossDiff = dropRes.diff;
      if (args.diff !== false && dropRes._baselineId) {
        const remainingBudget = Math.max(
          0,
          (args.maxWaitMs ?? 300) - Math.round(performance.now() - t0),
        );
        if (remainingBudget > 15) {
          const waitedForNet = await this.netTracker.waitForRequestsIdle(
            tabId,
            seqBefore,
            args.settleMs ?? 50,
            remainingBudget,
          );
          if (waitedForNet) {
            const refreshed = (await this.sendToContent(
              tabId,
              {
                type: 'brem:finish_l2_diff',
                frameId: toFrameId,
                baselineId: dropRes._baselineId,
                waitMs: 0,
              },
              toFrameId,
            ).catch(() => undefined)) as { diff?: IncrementalDiff } | undefined;
            if (refreshed?.diff) crossDiff = refreshed.diff;
          }
        }
      }

      const postTab = await chromeApi.tabs.get(tabId).catch(() => tab);
      const currentUrl = postTab?.url ?? preUrl;
      this.assertUrlAllowed(currentUrl);
      return {
        ok: true,
        tabId,
        kind: 'drag',
        target: `${srcStart.sourceRef} -> ${dropRes.destRef}`,
        engineUsed: 'l1',
        elapsedMs: Math.round((performance.now() - t0) * 100) / 100,
        url: currentUrl,
        title: postTab?.title ?? preTitle,
        ...(crossDiff ? { diff: crossDiff } : {}),
      };
    }

    const navMonitor = this.beginActNavigationMonitor(
      tabId,
      frameId,
      preUrl,
      preStatus,
      prePendingUrl,
    );

    try {
      const recoverL1Nav = (targetLabel: string) =>
        this.recoverActAfterNavigation(
          tabId,
          args,
          preUrl,
          preTitle,
          'l1',
          t0,
          targetLabel,
          {
            preStatus,
            alreadySawLoading: navMonitor.sawTabLoading,
            mainFrameSeqBefore: navMonitor.mainFrameSeqBefore,
            sawMainFrame: navMonitor.sawMainFrame,
            frameId,
          },
        );

      let rawRes: ActResult & { _baselineId?: string; _navigationExpected?: boolean };
      try {
        rawRes = (await this.sendToContent(
          tabId,
          { type: 'brem:act_l1', frameId, tabId, args },
          frameId,
        )) as ActResult & { _baselineId?: string; _navigationExpected?: boolean };
      } catch (err) {
        if (isFrameUnloadError(err)) {
          return await recoverL1Nav(args.ref ?? 'element');
        }
        throw err;
      }

      const baselineId = rawRes._baselineId;
      delete rawRes._baselineId;
      const navigationExpected = Boolean(rawRes._navigationExpected);
      delete rawRes._navigationExpected;

      // Cross-origin / slow-TTFB document navigations keep the old document alive past the 25ms
      // Auto-Diff window before committing; detect browser-level navigation signals and wait for commit!
      if (await navMonitor.hasNavigationStarted(rawRes.url)) {
        return await recoverL1Nav(rawRes.target);
      }
      if (navigationExpected && (await navMonitor.waitForNavSignal(150, rawRes.url))) {
        return await recoverL1Nav(rawRes.target);
      }

      // If the action kicked off an XHR/fetch in Background webRequest that is still in flight,
      // wait up to remaining maxWaitMs and refresh IncrementalDiff against pre-action baseline!
      if (args.diff !== false && baselineId) {
        const remainingBudget = Math.max(
          0,
          (args.maxWaitMs ?? 300) - Math.round(performance.now() - t0),
        );
        if (remainingBudget > 15) {
          const waitedForNet = await this.netTracker.waitForRequestsIdle(
            tabId,
            seqBefore,
            args.settleMs ?? 50,
            remainingBudget,
          );
          if (await navMonitor.hasNavigationStarted(rawRes.url)) {
            return await recoverL1Nav(rawRes.target);
          }
          if (waitedForNet) {
            try {
              const refreshed = (await this.sendToContent(
                tabId,
                { type: 'brem:finish_l2_diff', frameId, baselineId, waitMs: 0 },
                frameId,
              )) as { diff?: IncrementalDiff; url?: string; title?: string };
              if (refreshed.diff) {
                rawRes.diff = refreshed.diff;
                if (refreshed.url) rawRes.url = refreshed.url;
                if (refreshed.title) rawRes.title = refreshed.title;
                rawRes.elapsedMs = Math.round((performance.now() - t0) * 100) / 100;
              }
            } catch (refreshErr) {
              if (isFrameUnloadError(refreshErr)) {
                return await recoverL1Nav(rawRes.target);
              }
            }
          }
        }
      }

      if (await navMonitor.hasNavigationStarted(rawRes.url)) {
        return await recoverL1Nav(rawRes.target);
      }

      this.assertUrlAllowed(rawRes.url);
      return rawRes;
    } finally {
      navMonitor.dispose();
    }
  }

  private async execFlow(
    args: FlowArgs,
    explicitTabId: number | undefined,
    cmdCtx: { aborted: boolean },
    onMeta: (engine: 'l1' | 'l2' | undefined, detail: string, tabId?: number) => void,
  ): Promise<unknown> {
    const tab = await this.resolveOperatingTab(args.tabId ?? explicitTabId);
    const tabId = tab.id!;
    this.assertUrlAllowed(tab.url);
    onMeta('l1', `flow (${args.steps.length} steps)`, tabId);

    await this.tabManager.markTabOperating(tabId, this.settings);

    const t0 = performance.now();
    const stepResults: Array<Record<string, unknown>> = [];
    let lastStepSnapshot: SnapshotResult | undefined;

    for (let i = 0; i < args.steps.length; i++) {
      if (cmdCtx.aborted) {
        throw new Error('Flow aborted by Kill Switch');
      }

      const step = args.steps[i]!;
      try {
        switch (step.op) {
          case 'navigate': {
            lastStepSnapshot = undefined;
            const res = await this.execNavigate(
              {
                tabId,
                action: step.action ?? 'goto',
                url: step.url,
                waitUntil: step.waitUntil ?? 'domcontentloaded',
                timeoutMs: 15000,
                includeSnapshot: false,
                snapshotLimit: 80,
              },
              tabId,
              () => undefined,
            );
            stepResults.push({ step: i, op: 'navigate', result: res });
            break;
          }

          case 'act': {
            lastStepSnapshot = undefined;
            const res = await this.execAct(
              {
                tabId,
                kind: step.kind,
                ref: step.ref,
                locator: step.locator,
                toRef: step.toRef,
                toLocator: step.toLocator,
                deltaX: step.deltaX,
                deltaY: step.deltaY,
                steps: step.steps,
                value: step.value,
                key: step.key,
                modifiers: step.modifiers,
                scrollX: step.scrollX,
                scrollY: step.scrollY,
                files: step.files,
                uploadedFiles: step.uploadedFiles,
                engine: step.engine ?? 'auto',
                clearFirst: step.clearFirst ?? true,
                diff: false,
                settleMs: 40,
                maxWaitMs: 150,
              },
              tabId,
              () => undefined,
              cmdCtx,
            );
            if (res.engineUsed === 'l2') {
              onMeta('l2', `flow (${args.steps.length} steps)`, tabId);
            }
            stepResults.push({
              step: i,
              op: 'act',
              kind: step.kind,
              target: res.target,
              engineUsed: res.engineUsed,
            });
            break;
          }

          case 'wait': {
            lastStepSnapshot = undefined;
            const waitTimeout = step.timeoutMs ?? 5000;
            const deadline = Date.now() + waitTimeout;
            const expectedUrlSubstr = step.urlIncludes ?? step.urlContains;

            if (step.delayMs && step.delayMs > 0) {
              await new Promise((r) => setTimeout(r, step.delayMs));
            }

            const curBeforeWait = await chromeApi.tabs.get(tabId);
            this.assertUrlAllowed(curBeforeWait.url);

            if (expectedUrlSubstr) {
              let matched = false;
              while (Date.now() < deadline) {
                const cur = await chromeApi.tabs.get(tabId);
                this.assertUrlAllowed(cur.url);
                if ((cur.url || '').includes(expectedUrlSubstr)) {
                  matched = true;
                  break;
                }
                await new Promise((r) => setTimeout(r, 60));
              }
              if (!matched) {
                throw new Error(`Timed out waiting for URL to include "${expectedUrlSubstr}"`);
              }
            }
            if (step.selector || step.text || step.role) {
              let waitResult: unknown;
              while (true) {
                const remaining = Math.max(50, deadline - Date.now());
                try {
                  waitResult = await this.sendToContent(
                    tabId,
                    {
                      type: 'brem:wait',
                      frameId: 0,
                      selector: step.selector,
                      text: step.text,
                      role: step.role,
                      state: step.state ?? 'visible',
                      timeoutMs: remaining,
                    },
                    0,
                  );
                  break;
                } catch (waitErr) {
                  if (isFrameUnloadError(waitErr) && Date.now() + 80 < deadline) {
                    await this.waitForTabNavigationComplete(
                      tabId,
                      'domcontentloaded',
                      Math.min(2000, deadline - Date.now()),
                      { previousUrl: curBeforeWait.url },
                    );
                    const postNavTab = await chromeApi.tabs.get(tabId);
                    this.assertUrlAllowed(postNavTab.url);
                    continue;
                  }
                  throw waitErr;
                }
              }
              stepResults.push({ step: i, op: 'wait', result: waitResult });
            } else {
              stepResults.push({ step: i, op: 'wait', ok: true });
            }
            break;
          }

          case 'assert': {
            lastStepSnapshot = undefined;
            const curTab = await chromeApi.tabs.get(tabId);
            const curTabUrl = curTab.url ?? '';
            this.assertUrlAllowed(curTabUrl);
            const expectedUrlSubstr = step.urlIncludes ?? step.urlContains;
            if (expectedUrlSubstr && !curTabUrl.includes(expectedUrlSubstr)) {
              throw new Error(
                `Assertion failed: expected URL "${curTabUrl}" to include "${expectedUrlSubstr}"`,
              );
            }
            if (step.selector || step.text || step.role) {
              const a = await this.sendToContent(
                tabId,
                {
                  type: 'brem:assert',
                  frameId: 0,
                  selector: step.selector,
                  text: step.text,
                  role: step.role,
                },
                0,
              );
              stepResults.push({ step: i, op: 'assert', result: a });
            } else {
              stepResults.push({ step: i, op: 'assert', result: { ok: true, url: curTabUrl } });
            }
            break;
          }

          case 'snapshot': {
            const curTab = await chromeApi.tabs.get(tabId);
            this.assertUrlAllowed(curTab.url);
            const snapRes = await this.captureMultiFrameSnapshot(tabId, {
              mode: step.mode ?? 'landmarks',
              scope: step.scope ?? 'all',
              query: step.query,
              selector: step.selector,
              limit: step.limit ?? 120,
              depth: step.depth ?? 16,
              includeFrames: step.includeFrames ?? true,
            });
            lastStepSnapshot = snapRes;
            stepResults.push({ step: i, op: 'snapshot', result: snapRes });
            break;
          }

          case 'eval': {
            lastStepSnapshot = undefined;
            const evalRes = (await this.execEval(
              {
                tabId,
                frameId: step.frameId ?? 0,
                expression: step.expression,
                args: step.args ?? [],
                awaitPromise: true,
                engine: step.engine ?? 'auto',
              },
              tabId,
              () => undefined,
            )) as { value?: unknown };
            stepResults.push({ step: i, op: 'eval', value: evalRes?.value ?? null });
            break;
          }
        }
      } catch (stepErr) {
        const errMsg = stepErr instanceof Error ? stepErr.message : String(stepErr);
        if (args.stopOnError !== false) {
          let failureSnapshot: SnapshotResult | undefined;
          try {
            const failedTab = await chromeApi.tabs.get(tabId);
            if (!isRestrictedBrowserUrl(failedTab.url) && !isUrlBlockedByList(failedTab.url, this.settings.blocklist).blocked) {
              failureSnapshot = await this.captureMultiFrameSnapshot(tabId, {
                mode: 'landmarks',
                limit: 80,
              });
            }
          } catch {
            // Ignore if page unreachable
          }
          return {
            ok: false,
            tabId,
            completedSteps: i,
            failedStepIndex: i,
            failedStep: step,
            error: errMsg,
            steps: stepResults,
            failureSnapshot,
            elapsedMs: Math.round((performance.now() - t0) * 100) / 100,
          };
        }
        lastStepSnapshot = undefined;
        stepResults.push({ step: i, op: step.op, ok: false, error: errMsg });
      }
    }

    let snapshot: SnapshotResult | undefined;
    if (args.finalSnapshot !== false) {
      if (lastStepSnapshot) {
        snapshot = lastStepSnapshot;
      } else {
        try {
          const endTab = await chromeApi.tabs.get(tabId);
          if (!isRestrictedBrowserUrl(endTab.url) && !isUrlBlockedByList(endTab.url, this.settings.blocklist).blocked) {
            snapshot = await this.captureMultiFrameSnapshot(tabId, {
              mode: 'landmarks',
              limit: 100,
            });
          }
        } catch {
          // Ignore
        }
      }
    }

    return {
      ok: true,
      tabId,
      completedSteps: args.steps.length,
      steps: stepResults,
      snapshot,
      elapsedMs: Math.round((performance.now() - t0) * 100) / 100,
    };
  }

  private async execEval(
    args: EvalArgs,
    explicitTabId: number | undefined,
    onMeta: (engine: 'l1' | 'l2' | undefined, detail: string, tabId?: number) => void,
  ): Promise<unknown> {
    const tab = await this.resolveOperatingTab(args.tabId ?? explicitTabId);
    const tabId = tab.id!;
    this.assertUrlAllowed(tab.url);

    if (args.engine === 'l2') {
      await this.l2Engine.assertAvailable();
    }

    await this.tabManager.markTabOperating(tabId, this.settings);

    const t0 = performance.now();
    if (args.engine === 'l2') {
      onMeta('l2', 'eval (CDP)', tabId);
      const value = await this.l2Engine.evaluate(
        tabId,
        args.expression,
        args.awaitPromise ?? true,
        args.args ?? [],
      );
      return {
        ok: true,
        tabId,
        engineUsed: 'l2',
        value,
        elapsedMs: Math.round((performance.now() - t0) * 100) / 100,
      };
    }

    onMeta('l1', 'eval (MAIN)', tabId);
    try {
      const value = await evalInMainWorld(
        tabId,
        args.expression,
        args.args ?? [],
        args.frameId ?? 0,
      );
      return {
        ok: true,
        tabId,
        engineUsed: 'l1',
        value,
        elapsedMs: Math.round((performance.now() - t0) * 100) / 100,
      };
    } catch (l1Err) {
      // Auto-upgrade to L2 CDP on strict CSP sites (`unsafe-eval` disallowed) when engine='auto' and L2 is granted
      if (
        args.engine !== 'l1' &&
        (args.frameId ?? 0) === 0 &&
        isCspEvalError(l1Err) &&
        (await this.l2Engine.isAvailable())
      ) {
        onMeta('l2', 'eval (CDP CSP-fallback)', tabId);
        const value = await this.l2Engine.evaluate(
          tabId,
          args.expression,
          args.awaitPromise ?? true,
          args.args ?? [],
        );
        return {
          ok: true,
          tabId,
          engineUsed: 'l2',
          value,
          elapsedMs: Math.round((performance.now() - t0) * 100) / 100,
        };
      }
      throw l1Err;
    }
  }

  private async execInspect(
    args: InspectArgs,
    explicitTabId: number | undefined,
    onMeta: (engine: 'l1' | 'l2' | undefined, detail: string, tabId?: number) => void,
  ): Promise<unknown> {
    const tab = await this.resolveOperatingTab(args.tabId ?? explicitTabId);
    const tabId = tab.id!;
    this.assertUrlAllowed(tab.url);

    const t0 = performance.now();
    const kind = args.kind || 'screenshot';

    if (kind === 'enable_capture') {
      onMeta('l1', 'inspect:enable_capture', tabId);
      this.captureEnabledTabs.add(tabId);
      await installMainWorldCaptureHooks(tabId);
      return { ok: true, tabId, captureEnabled: true };
    }

    if (kind === 'console') {
      onMeta('l1', 'inspect:console', tabId);
      this.captureEnabledTabs.add(tabId);
      await installMainWorldCaptureHooks(tabId).catch(() => undefined);
      const entries = await readMainWorldConsoleLogs(tabId, {
        levelFilter: args.levelFilter,
        limit: args.limit,
        clear: args.clear,
      });
      return { ok: true, tabId, entries };
    }

    if (kind === 'network') {
      onMeta('l1', 'inspect:network', tabId);
      let entries = this.netTracker.read(tabId, {
        limit: args.limit,
        urlFilter: args.urlFilter,
        clear: args.clear,
      });
      if (entries.length === 0 && this.captureEnabledTabs.has(tabId)) {
        entries = await readMainWorldNetworkLogs(tabId, {
          limit: args.limit,
          urlFilter: args.urlFilter,
          clear: args.clear,
        }).catch(() => []);
      }
      return { ok: true, tabId, entries };
    }

    if (kind === 'perf') {
      onMeta('l1', 'inspect:perf', tabId);
      const perf = await readMainWorldPerf(tabId);
      return { ok: true, tabId, perf };
    }

    // Screenshot: use L2 CDP automatically when tab is in background or fullPage=true and L2 is available!
    const format = args.format ?? 'webp';
    const quality = args.quality ?? 0.8;
    const maxWidth = args.maxWidth ?? 1440;
    const l2Ready = await this.l2Engine.isAvailable();
    const shouldUseL2 =
      args.engine === 'l2' ||
      (args.engine !== 'l1' && l2Ready && (!tab.active || Boolean(args.fullPage)));

    if (shouldUseL2) {
      onMeta('l2', `inspect:screenshot (${format})`, tabId);
      const shot = await this.l2Engine.captureScreenshot(tabId, {
        format,
        quality,
        fullPage: Boolean(args.fullPage),
      });
      return {
        ok: true,
        tabId,
        engineUsed: 'l2',
        ...shot,
        elapsedMs: Math.round((performance.now() - t0) * 100) / 100,
      };
    }

    if (!tab.active) {
      throw new Error(
        'Cannot screenshot an inactive background tab in L1 mode without activating it. Activate the tab first or enable L2 CDP in BrowserRemote panel.',
      );
    }

    onMeta('l1', `inspect:screenshot (${format})`, tabId);
    const shot = await captureVisibleTabCompressed(tab.windowId, {
      format,
      quality,
      maxWidth,
    });
    return {
      ok: true,
      tabId,
      engineUsed: 'l1',
      ...shot,
      elapsedMs: Math.round((performance.now() - t0) * 100) / 100,
    };
  }

  // ── Popup & SidePanel UI Control Handlers ───────────────────────────────────

  async getUiState(): Promise<PanelUiState> {
    this.settings = await loadExtensionSettings();
    const debuggerPermissionGranted = await hasDebuggerPermission();
    const cdpAvailable = debuggerPermissionGranted && this.settings.enableL2Cdp !== false;
    return {
      stateSeq: ++this.uiStateSeq,
      connected: this.connected,
      authorized: this.authorized,
      pairRequested: this.pairRequested,
      hubId: this.hubId,
      browserFamily: 'chromium',
      cdpAvailable,
      debuggerPermissionGranted,
      settings: this.settings,
      logs: this.logs,
      activeCommandsCount: this.activeCommands.size,
    };
  }

  async triggerKillSwitch(reason = 'Emergency Stop clicked by user'): Promise<void> {
    const settings = await this.ensureSettingsLoaded();
    for (const active of this.activeCommands.values()) {
      active.aborted = true;
    }
    this.activeCommands.clear();

    this.sendFrame({
      type: 'kill_switch',
      profileId: settings.profileId,
      reason,
    });

    await Promise.all([
      this.l2Engine.detachAll(),
      this.tabManager.releaseAll({ restoreMute: true }),
    ]);

    this.pushTelemetryLog({
      id: `kill_${Date.now()}`,
      ts: new Date().toISOString(),
      tool: 'kill_switch',
      detail: reason,
      elapsedMs: 0,
      ok: true,
    });
  }

  private installUiMessageListener(): void {
    chromeApi.runtime.onMessage.addListener((msg, _sender, sendResponse) => {
      if (!msg || typeof msg !== 'object' || typeof msg.type !== 'string') return false;
      if (!msg.type.startsWith('ui:')) return false;

      void (async () => {
        try {
          await this.ensureSettingsLoaded();
          switch (msg.type) {
            case 'ui:get_state': {
              sendResponse({ ok: true, state: await this.getUiState() });
              return;
            }

            case 'ui:reconnect': {
              if (this.ws) {
                const old = this.ws;
                this.ws = null;
                this.connected = false;
                try {
                  old.close();
                } catch {
                  // Ignore
                }
              }
              await this.connectToHub();
              const nextState = await this.getUiState();
              this.broadcastUiState(nextState);
              sendResponse({ ok: true, state: nextState });
              return;
            }

            case 'ui:pair_approve': {
              this.settings = await updateExtensionSettings({ paired: true });
              this.pairRequested = false;
              this.setBadge('');
              if (!this.ws || this.ws.readyState !== WebSocket.OPEN) {
                await this.connectToHub();
              }
              await this.waitForSocketOpen(800);
              this.sendFrame({
                type: 'pair_confirm',
                profileId: this.settings.profileId,
                label: this.settings.label,
                pairingToken: this.settings.pairingToken,
                approved: true,
              });
              for (let i = 0; i < 25 && !this.authorized; i++) {
                await new Promise((r) => setTimeout(r, 15));
              }
              const nextState = await this.getUiState();
              this.broadcastUiState(nextState);
              sendResponse({ ok: true, state: nextState });
              return;
            }

            case 'ui:pair_revoke': {
              const oldToken = this.settings.pairingToken;
              this.sendFrame({
                type: 'pair_confirm',
                profileId: this.settings.profileId,
                label: this.settings.label,
                pairingToken: oldToken,
                approved: false,
              });
              this.authorized = false;
              this.pairRequested = false;
              this.setBadge('');
              this.settings = await updateExtensionSettings({
                paired: false,
                pairingToken: generateFreshPairingToken(),
              });
              const nextState = await this.getUiState();
              this.broadcastUiState(nextState);
              sendResponse({ ok: true, state: nextState });
              return;
            }

            case 'ui:update_settings': {
              this.settings = await updateExtensionSettings(msg.patch ?? {});
              if (this.settings.enableL2Cdp === false) {
                await this.l2Engine.detachAll();
              }
              const nextState = await this.getUiState();
              this.sendFrame({
                type: 'profile_update',
                profileId: this.settings.profileId,
                label: this.settings.label,
                blocklist: this.settings.blocklist,
                cdpAvailable: nextState.cdpAvailable,
              });
              this.broadcastUiState(nextState);
              sendResponse({ ok: true, state: nextState });
              return;
            }

            case 'ui:kill_switch': {
              await this.triggerKillSwitch();
              const nextState = await this.getUiState();
              this.broadcastUiState(nextState);
              sendResponse({ ok: true, state: nextState });
              return;
            }

            case 'ui:clear_logs': {
              this.logs.length = 0;
              const nextState = await this.getUiState();
              this.broadcastUiState(nextState);
              sendResponse({ ok: true, state: nextState });
              return;
            }

            default:
              sendResponse({ ok: false, error: `Unknown UI action: ${msg.type}` });
          }
        } catch (err) {
          sendResponse({
            ok: false,
            error: err instanceof Error ? err.message : String(err),
          });
        }
      })();

      return true; // keep message channel open for async response
    });
  }
}
