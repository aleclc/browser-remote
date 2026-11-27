import { chromeApi } from './ext-api.js';

export interface NetworkLogEntry {
  id: string;
  ts: number;
  method: string;
  url: string;
  type: string;
  status?: number;
  error?: string;
  durationMs?: number;
}

const MAX_WEB_REQUEST_LOGS = 200;
const STALE_INFLIGHT_MS = 30_000;

interface InFlightRequestRecord {
  tabId: number;
  timeStamp: number;
  wallStartedAt: number;
  type: string;
  mainFrameSeq?: number;
  nonNavigating?: boolean;
}

export interface MainFrameOutcome {
  seq: number;
  outcome: 'completed' | 'non_navigating' | 'error';
  statusCode?: number;
  error?: string;
  ts: number;
}

/**
 * Background `webRequest` ring-buffer & active-request tracker per tab
 * (Chrome MV3 L1 network observer).
 */
export class BackgroundNetworkTracker {
  private readonly byTab = new Map<number, NetworkLogEntry[]>();
  private readonly inFlight = new Map<string, InFlightRequestRecord>();
  private readonly seqByTab = new Map<number, number>();
  private readonly mainFrameSeqByTab = new Map<number, number>();
  private readonly subFrameSeqByTab = new Map<number, number>();
  private readonly lastMainFrameOutcomeByTab = new Map<number, MainFrameOutcome>();
  private readonly mainFrameListeners = new Set<(tabId: number, url: string) => void>();
  private readonly mainFrameSettledListeners = new Set<
    (tabId: number, outcome: MainFrameOutcome) => void
  >();

  private notifyMainFrameSettled(tabId: number, outcome: MainFrameOutcome): void {
    this.lastMainFrameOutcomeByTab.set(tabId, outcome);
    for (const listener of [...this.mainFrameSettledListeners]) {
      try {
        listener(tabId, outcome);
      } catch {
        // Ignore listener errors
      }
    }
  }

  install(): void {
    if (!chromeApi?.webRequest) return;

    chromeApi.webRequest.onBeforeRequest.addListener(
      (details) => {
        if (details.tabId < 0) return;
        const now = Date.now();
        this.pruneStale(now);
        const existing = this.inFlight.get(details.requestId);
        let mainFrameSeq = existing?.mainFrameSeq;
        this.seqByTab.set(details.tabId, (this.seqByTab.get(details.tabId) ?? 0) + 1);
        if (details.type === 'main_frame') {
          mainFrameSeq = (this.mainFrameSeqByTab.get(details.tabId) ?? 0) + 1;
          this.mainFrameSeqByTab.set(details.tabId, mainFrameSeq);
        } else if (details.type === 'sub_frame') {
          this.subFrameSeqByTab.set(
            details.tabId,
            (this.subFrameSeqByTab.get(details.tabId) ?? 0) + 1,
          );
        }
        this.inFlight.set(details.requestId, {
          tabId: details.tabId,
          timeStamp: details.timeStamp,
          wallStartedAt: now,
          type: details.type,
          ...(mainFrameSeq !== undefined ? { mainFrameSeq } : {}),
        });
        if (details.type === 'main_frame') {
          for (const listener of [...this.mainFrameListeners]) {
            try {
              listener(details.tabId, details.url ?? '');
            } catch {
              // Ignore listener errors
            }
          }
        }
      },
      { urls: ['<all_urls>'] },
    );

    chromeApi.webRequest.onHeadersReceived?.addListener(
      (details) => {
        if (details.tabId < 0 || details.type !== 'main_frame') return;
        const is204 = details.statusCode === 204 || details.statusCode === 205;
        const hasAttachment = Boolean(
          details.responseHeaders?.some(
            (h) =>
              h.name?.toLowerCase() === 'content-disposition' &&
              /^\s*attachment\b/i.test(h.value ?? ''),
          ),
        );
        if (!is204 && !hasAttachment) return;
        const rec = this.inFlight.get(details.requestId);
        if (rec) {
          rec.nonNavigating = true;
        }
      },
      { urls: ['<all_urls>'], types: ['main_frame'] },
      ['responseHeaders'],
    );

    chromeApi.webRequest.onCompleted.addListener(
      (details) => {
        if (details.tabId < 0) return;
        const started = this.inFlight.get(details.requestId);
        this.inFlight.delete(details.requestId);
        this.push(details.tabId, {
          id: details.requestId,
          ts: Math.round(details.timeStamp),
          method: details.method,
          url: details.url,
          type: details.type,
          status: details.statusCode,
          durationMs:
            started != null ? Math.max(0, Math.round(details.timeStamp - started.timeStamp)) : undefined,
        });
        if (details.type === 'main_frame') {
          const isNonNav =
            details.statusCode === 204 ||
            details.statusCode === 205 ||
            Boolean(started?.nonNavigating);
          const seq = started?.mainFrameSeq ?? this.getMainFrameSeq(details.tabId);
          this.notifyMainFrameSettled(details.tabId, {
            seq,
            outcome: isNonNav ? 'non_navigating' : 'completed',
            statusCode: details.statusCode,
            ts: Date.now(),
          });
        }
      },
      { urls: ['<all_urls>'] },
    );

    chromeApi.webRequest.onErrorOccurred.addListener(
      (details) => {
        if (details.tabId < 0) return;
        const started = this.inFlight.get(details.requestId);
        this.inFlight.delete(details.requestId);
        this.push(details.tabId, {
          id: details.requestId,
          ts: Math.round(details.timeStamp),
          method: details.method,
          url: details.url,
          type: details.type,
          error: details.error,
        });
        if (details.type === 'main_frame') {
          const isAborted = /ERR_ABORTED/i.test(details.error ?? '') || Boolean(started?.nonNavigating);
          const seq = started?.mainFrameSeq ?? this.getMainFrameSeq(details.tabId);
          this.notifyMainFrameSettled(details.tabId, {
            seq,
            outcome: isAborted ? 'non_navigating' : 'error',
            error: details.error,
            ts: Date.now(),
          });
        }
      },
      { urls: ['<all_urls>'] },
    );
  }

  private pruneStale(now = Date.now()): void {
    if (this.inFlight.size < 64) return;
    for (const [reqId, rec] of this.inFlight.entries()) {
      if (now - rec.wallStartedAt > STALE_INFLIGHT_MS) {
        this.inFlight.delete(reqId);
      }
    }
  }

  getRequestSeq(tabId: number): number {
    return this.seqByTab.get(tabId) ?? 0;
  }

  getMainFrameSeq(tabId: number): number {
    return this.mainFrameSeqByTab.get(tabId) ?? 0;
  }

  getSubFrameSeq(tabId: number): number {
    return this.subFrameSeqByTab.get(tabId) ?? 0;
  }

  hasInFlightMainFrame(tabId: number, sinceSeq = 0): boolean {
    const now = Date.now();
    for (const [reqId, rec] of this.inFlight.entries()) {
      if (now - rec.wallStartedAt > STALE_INFLIGHT_MS) {
        this.inFlight.delete(reqId);
        continue;
      }
      if (rec.tabId === tabId && rec.type === 'main_frame') {
        if (sinceSeq <= 0 || (rec.mainFrameSeq ?? 0) > sinceSeq) {
          return true;
        }
      }
    }
    return false;
  }

  getMainFrameOutcomeSince(tabId: number, sinceSeq: number): MainFrameOutcome | undefined {
    const outcome = this.lastMainFrameOutcomeByTab.get(tabId);
    if (!outcome || outcome.seq <= sinceSeq) return undefined;
    return outcome;
  }

  onMainFrameRequest(listener: (tabId: number, url: string) => void): () => void {
    this.mainFrameListeners.add(listener);
    return () => {
      this.mainFrameListeners.delete(listener);
    };
  }

  onMainFrameSettled(listener: (tabId: number, outcome: MainFrameOutcome) => void): () => void {
    this.mainFrameSettledListeners.add(listener);
    return () => {
      this.mainFrameSettledListeners.delete(listener);
    };
  }

  getInFlightCount(tabId: number): number {
    const now = Date.now();
    let count = 0;
    for (const [reqId, rec] of this.inFlight.entries()) {
      if (now - rec.wallStartedAt > STALE_INFLIGHT_MS) {
        this.inFlight.delete(reqId);
        continue;
      }
      if (
        rec.tabId === tabId &&
        (rec.type === 'xmlhttprequest' || rec.type === 'main_frame' || rec.type === 'sub_frame')
      ) {
        count++;
      }
    }
    return count;
  }

  /**
   * If new XHR/fetch/frame requests started after `sinceSeq` and are still in-flight,
   * wait until they complete + `settleMs` (bounded by `maxWaitMs`).
   * Returns `true` if extra waiting occurred so caller can refresh IncrementalDiff.
   */
  async waitForRequestsIdle(
    tabId: number,
    sinceSeq: number,
    settleMs = 50,
    maxWaitMs = 250,
  ): Promise<boolean> {
    if (this.getRequestSeq(tabId) <= sinceSeq || this.getInFlightCount(tabId) === 0 || maxWaitMs <= 0) {
      return false;
    }

    const deadline = Date.now() + maxWaitMs;
    while (Date.now() < deadline && this.getInFlightCount(tabId) > 0) {
      await new Promise((r) => setTimeout(r, 20));
    }
    const remaining = deadline - Date.now();
    if (remaining > 0) {
      await new Promise((r) => setTimeout(r, Math.min(settleMs, remaining)));
    }
    return true;
  }

  private push(tabId: number, entry: NetworkLogEntry): void {
    let list = this.byTab.get(tabId);
    if (!list) {
      list = [];
      this.byTab.set(tabId, list);
    }
    list.push(entry);
    if (list.length > MAX_WEB_REQUEST_LOGS) {
      list.splice(0, list.length - MAX_WEB_REQUEST_LOGS);
    }
  }

  read(tabId: number, options: { limit?: number; urlFilter?: string; clear?: boolean } = {}): NetworkLogEntry[] {
    const list = this.byTab.get(tabId) ?? [];
    const filter = options.urlFilter?.toLowerCase();
    const filtered = filter ? list.filter((e) => e.url.toLowerCase().includes(filter)) : [...list];
    if (options.clear) {
      this.byTab.delete(tabId);
    }
    const limit = options.limit ?? 50;
    return filtered.slice(-limit);
  }

  clearTab(tabId: number): void {
    this.byTab.delete(tabId);
    this.seqByTab.delete(tabId);
    this.mainFrameSeqByTab.delete(tabId);
    this.subFrameSeqByTab.delete(tabId);
    this.lastMainFrameOutcomeByTab.delete(tabId);
    for (const [reqId, rec] of this.inFlight.entries()) {
      if (rec.tabId === tabId) {
        this.inFlight.delete(reqId);
      }
    }
  }
}

/**
 * Execute arbitrary JS expression in the page's MAIN world (`chrome.scripting.executeScript`),
 * supported natively in Chrome 111+.
 * Provides stateful `window.__brem` scratchpad for multi-step scripts!
 *
 * NOTE: In Chrome MV3, if an injected `func` throws or returns a rejected Promise,
 * `chrome.scripting.executeScript` resolves with `[{ result: null }]` instead of rejecting!
 * Therefore `func` catches all errors internally and returns a structured envelope so CSP
 * `EvalError` and runtime exceptions propagate reliably back to the coordinator.
 */
export async function evalInMainWorld(
  tabId: number,
  expression: string,
  args: unknown[] = [],
  frameId = 0,
): Promise<unknown> {
  const results = await chromeApi.scripting.executeScript({
    target: { tabId, frameIds: [frameId] },
    world: 'MAIN',
    args: [expression, args],
    func: async (code: string, fnArgs: unknown[]) => {
      const serializeSafe = (val: unknown): unknown => {
        if (val === undefined) return null;
        if (val === null || typeof val === 'boolean' || typeof val === 'string') {
          return val;
        }
        if (typeof val === 'number') {
          return Number.isFinite(val) ? val : null;
        }
        if (typeof Element !== 'undefined' && val instanceof Element) {
          return {
            __element: val.tagName.toLowerCase(),
            id: val.id || undefined,
            text: (val.textContent || '').trim().slice(0, 200),
          };
        }
        if (
          (typeof NodeList !== 'undefined' && val instanceof NodeList) ||
          (typeof HTMLCollection !== 'undefined' && val instanceof HTMLCollection)
        ) {
          return Array.from(val).map(serializeSafe);
        }
        try {
          return JSON.parse(JSON.stringify(val));
        } catch {
          try {
            return String(val);
          } catch {
            return '[Unserializable]';
          }
        }
      };

      const isSyntaxErr = (err: unknown): boolean =>
        err instanceof SyntaxError ||
        (typeof err === 'object' && err !== null && (err as { name?: unknown }).name === 'SyntaxError');

      try {
        const win = window as Window & { __brem?: { state: Record<string, unknown> } };
        if (!win.__brem) {
          win.__brem = { state: {} };
        }

        // Support function expressions, single/multi-statement scripts, trailing comments/semicolons, and top-level await
        const trimmed = code.trim();
        const strippedExpr = trimmed.replace(/;+\s*$/, '');
        const indirectEval: (s: string) => unknown = (window as unknown as { eval: (s: string) => unknown }).eval;
        let evaluated: unknown;

        try {
          evaluated = indirectEval(`(${strippedExpr}\n)`);
        } catch (exprErr) {
          if (!isSyntaxErr(exprErr)) {
            throw exprErr;
          }
          const hasAwaitOrReturn = /\b(?:await|return)\b/.test(trimmed);
          if (!hasAwaitOrReturn) {
            try {
              const directOut = await indirectEval(trimmed);
              return { __bremEvalOk: true as const, value: serializeSafe(directOut) };
            } catch (stmtErr) {
              if (!isSyntaxErr(stmtErr)) {
                throw stmtErr;
              }
            }
          }
          const AsyncFn = Object.getPrototypeOf(async function () {}).constructor;
          let runner: (a: unknown[], b: unknown) => Promise<unknown>;
          if (!/\breturn\b/.test(trimmed)) {
            try {
              runner = new AsyncFn('args', 'brem', `return (${strippedExpr}\n);`);
            } catch {
              runner = new AsyncFn('args', 'brem', trimmed);
            }
          } else {
            runner = new AsyncFn('args', 'brem', trimmed);
          }
          const out = await runner(fnArgs, win.__brem);
          return { __bremEvalOk: true as const, value: serializeSafe(out) };
        }

        if (typeof evaluated === 'function') {
          const out = await evaluated(...fnArgs);
          return { __bremEvalOk: true as const, value: serializeSafe(out) };
        }
        const awaited = await evaluated;
        return { __bremEvalOk: true as const, value: serializeSafe(awaited) };
      } catch (err) {
        const name =
          err instanceof Error && err.name
            ? err.name
            : typeof err === 'object' && err !== null && typeof (err as { name?: unknown }).name === 'string'
              ? String((err as { name: string }).name)
              : undefined;
        let message: string;
        try {
          message =
            err instanceof Error
              ? err.message
              : typeof err === 'object' && err !== null && typeof (err as { message?: unknown }).message === 'string'
                ? String((err as { message: string }).message)
                : String(err);
        } catch {
          message = 'Evaluation error';
        }
        const formatted =
          name && message && !message.startsWith(`${name}:`) && message !== name
            ? `${name}: ${message}`
            : message || name || 'Evaluation error';
        return {
          __bremEvalOk: false as const,
          name: name ?? '',
          message,
          error: formatted,
        };
      }
    },
  });

  const first = results?.[0] as { result?: unknown; error?: unknown } | undefined;
  if (first && 'error' in first && first.error) {
    throw new Error(String(first.error));
  }

  const rawResult = first?.result;
  if (rawResult && typeof rawResult === 'object' && '__bremEvalOk' in rawResult) {
    const envelope = rawResult as
      | { __bremEvalOk: true; value: unknown }
      | { __bremEvalOk: false; name?: string; message?: string; error?: string };
    if (!envelope.__bremEvalOk) {
      const err = new Error(envelope.error || envelope.message || 'Evaluation failed in MAIN world');
      if (envelope.name) {
        err.name = envelope.name;
      }
      throw err;
    }
    return envelope.value ?? null;
  }

  return rawResult ?? null;
}

/**
 * Read lightweight DOM/Navigation performance metrics directly via `executeScript`
 * (avoids `window.eval`, so it succeeds even on strict CSP sites without L2 CDP).
 */
export async function readMainWorldPerf(tabId: number): Promise<{
  domNodes: number;
  domInteractiveMs: number | null;
  loadEventMs: number | null;
} | null> {
  const results = await chromeApi.scripting.executeScript({
    target: { tabId },
    world: 'MAIN',
    func: () => {
      const nav = performance.getEntriesByType('navigation')[0] as
        | PerformanceNavigationTiming
        | undefined;
      return {
        domNodes: document.getElementsByTagName('*').length,
        domInteractiveMs: nav ? Math.round(nav.domInteractive) : null,
        loadEventMs: nav ? Math.round(nav.loadEventEnd) : null,
      };
    },
  });
  return (
    (results?.[0]?.result as {
      domNodes: number;
      domInteractiveMs: number | null;
      loadEventMs: number | null;
    } | null) ?? null
  );
}

/**
 * Inject on-demand MAIN world console & fetch/XMLHttpRequest ring-buffer hooks (`max 200`).
 */
export async function installMainWorldCaptureHooks(tabId: number): Promise<void> {
  await chromeApi.scripting.executeScript({
    target: { tabId },
    world: 'MAIN',
    func: () => {
      const win = window as Window & {
        __bremCapture?: {
          installed: boolean;
          inFlight: number;
          console: Array<{ ts: number; level: string; text: string }>;
          network: Array<{ ts: number; method: string; url: string; type: string; status?: number; durationMs?: number; error?: string }>;
        };
      };
      if (win.__bremCapture?.installed) return;

      const store = {
        installed: true,
        inFlight: 0,
        console: [] as Array<{ ts: number; level: string; text: string }>,
        network: [] as Array<{ ts: number; method: string; url: string; type: string; status?: number; durationMs?: number; error?: string }>,
      };
      win.__bremCapture = store;

      const pushNetwork = (entry: {
        ts: number;
        method: string;
        url: string;
        type: string;
        status?: number;
        durationMs?: number;
        error?: string;
      }) => {
        store.network.push(entry);
        if (store.network.length > 200) store.network.shift();
      };

      const pushConsole = (level: string, args: unknown[]) => {
        const text = args
          .map((a) => {
            if (typeof a === 'string') return a;
            if (a instanceof Error) return `${a.name}: ${a.message}`;
            try {
              return JSON.stringify(a);
            } catch {
              return String(a);
            }
          })
          .join(' ')
          .slice(0, 1000);
        store.console.push({ ts: Date.now(), level, text });
        if (store.console.length > 200) store.console.shift();
      };

      for (const level of ['log', 'info', 'warn', 'error'] as const) {
        const orig = console[level].bind(console);
        console[level] = (...args: unknown[]) => {
          pushConsole(level, args);
          orig(...args);
        };
      }

      window.addEventListener('error', (ev) => {
        pushConsole('error', [ev.message || 'Uncaught Error']);
      });
      window.addEventListener('unhandledrejection', (ev) => {
        pushConsole('error', ['UnhandledRejection:', ev.reason]);
      });

      const origFetch = window.fetch?.bind(window);
      if (origFetch) {
        window.fetch = async (input: RequestInfo | URL, init?: RequestInit) => {
          const started = performance.now();
          const method = (init?.method || (input instanceof Request ? input.method : 'GET')).toUpperCase();
          const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
          store.inFlight++;
          try {
            const resp = await origFetch(input, init);
            pushNetwork({
              ts: Date.now(),
              method,
              url,
              type: 'fetch',
              status: resp.status,
              durationMs: Math.round(performance.now() - started),
            });
            return resp;
          } catch (err) {
            pushNetwork({
              ts: Date.now(),
              method,
              url,
              type: 'fetch',
              error: err instanceof Error ? err.message : String(err),
              durationMs: Math.round(performance.now() - started),
            });
            throw err;
          } finally {
            store.inFlight = Math.max(0, store.inFlight - 1);
          }
        };
      }

      if (typeof XMLHttpRequest !== 'undefined') {
        const origOpen = XMLHttpRequest.prototype.open;
        const origSend = XMLHttpRequest.prototype.send;

        XMLHttpRequest.prototype.open = function (
          this: XMLHttpRequest & { __bremMeta?: { method: string; url: string } },
          method: string,
          url: string | URL,
          ...rest: unknown[]
        ) {
          this.__bremMeta = {
            method: String(method || 'GET').toUpperCase(),
            url: typeof url === 'string' ? url : String(url),
          };
          // eslint-disable-next-line @typescript-eslint/no-explicit-any
          return (origOpen as any).call(this, method, url, ...rest);
        };

        XMLHttpRequest.prototype.send = function (
          this: XMLHttpRequest & { __bremMeta?: { method: string; url: string } },
          body?: Document | XMLHttpRequestBodyInit | null,
        ) {
          const meta = this.__bremMeta ?? { method: 'GET', url: '' };
          const started = performance.now();
          store.inFlight++;
          let settled = false;
          const finish = (error?: string) => {
            if (settled) return;
            settled = true;
            store.inFlight = Math.max(0, store.inFlight - 1);
            pushNetwork({
              ts: Date.now(),
              method: meta.method,
              url: this.responseURL || meta.url,
              type: 'xhr',
              status: this.status || undefined,
              error,
              durationMs: Math.round(performance.now() - started),
            });
          };
          this.addEventListener('load', () => finish(), { once: true });
          this.addEventListener('error', () => finish('XHR network error'), { once: true });
          this.addEventListener('abort', () => finish('XHR aborted'), { once: true });
          this.addEventListener('timeout', () => finish('XHR timeout'), { once: true });
          return origSend.call(this, body);
        };
      }
    },
  });
}

export async function readMainWorldConsoleLogs(
  tabId: number,
  options: { levelFilter?: string; limit?: number; clear?: boolean } = {},
): Promise<Array<{ ts: number; level: string; text: string }>> {
  const results = await chromeApi.scripting.executeScript({
    target: { tabId },
    world: 'MAIN',
    args: [options.levelFilter ?? 'all', options.limit ?? 50, Boolean(options.clear)],
    func: (levelFilter: string, limit: number, clear: boolean) => {
      const win = window as Window & {
        __bremCapture?: { console: Array<{ ts: number; level: string; text: string }> };
      };
      const logs = win.__bremCapture?.console ?? [];
      const filtered =
        levelFilter === 'all' ? [...logs] : logs.filter((l) => l.level === levelFilter);
      if (clear && win.__bremCapture) {
        win.__bremCapture.console = [];
      }
      return filtered.slice(-limit);
    },
  });
  return results?.[0]?.result ?? [];
}

export async function readMainWorldNetworkLogs(
  tabId: number,
  options: { urlFilter?: string; limit?: number; clear?: boolean } = {},
): Promise<NetworkLogEntry[]> {
  const results = await chromeApi.scripting.executeScript({
    target: { tabId },
    world: 'MAIN',
    args: [options.urlFilter ?? '', options.limit ?? 50, Boolean(options.clear)],
    func: (urlFilter: string, limit: number, clear: boolean) => {
      const win = window as Window & {
        __bremCapture?: {
          network: Array<{
            ts: number;
            method: string;
            url: string;
            type: string;
            status?: number;
            durationMs?: number;
            error?: string;
          }>;
        };
      };
      const logs = win.__bremCapture?.network ?? [];
      const needle = urlFilter.trim().toLowerCase();
      const filtered = needle
        ? logs.filter((l) => l.url.toLowerCase().includes(needle))
        : [...logs];
      if (clear && win.__bremCapture) {
        win.__bremCapture.network = [];
      }
      return filtered.slice(-limit).map((l, idx) => ({
        id: `mw_${l.ts}_${idx}`,
        ts: l.ts,
        method: l.method,
        url: l.url,
        type: l.type,
        status: l.status,
        error: l.error,
        durationMs: l.durationMs,
      }));
    },
  });
  return results?.[0]?.result ?? [];
}

/**
 * L1 Visible Tab Screenshot + OffscreenCanvas adaptive WebP/JPEG compression!
 */
export async function captureVisibleTabCompressed(
  windowId: number,
  options: { format: 'webp' | 'jpeg' | 'png'; quality: number; maxWidth: number },
): Promise<{ base64: string; mimeType: string; width?: number; height?: number }> {
  const rawDataUrl = await chromeApi.tabs.captureVisibleTab(windowId, {
    format: options.format === 'jpeg' ? 'jpeg' : 'png',
    ...(options.format === 'jpeg' ? { quality: Math.round(options.quality * 100) } : {}),
  });

  if (typeof OffscreenCanvas === 'undefined' || typeof createImageBitmap === 'undefined') {
    const commaIdx = rawDataUrl.indexOf(',');
    const mimeMatch = /^data:([^;]+);base64,/.exec(rawDataUrl);
    return {
      base64: commaIdx >= 0 ? rawDataUrl.slice(commaIdx + 1) : rawDataUrl,
      mimeType: mimeMatch?.[1] ?? 'image/png',
    };
  }

  const res = await fetch(rawDataUrl);
  const blob = await res.blob();
  const bitmap = await createImageBitmap(blob);

  const scale = bitmap.width > options.maxWidth ? options.maxWidth / bitmap.width : 1;
  const outWidth = Math.max(1, Math.round(bitmap.width * scale));
  const outHeight = Math.max(1, Math.round(bitmap.height * scale));

  const canvas = new OffscreenCanvas(outWidth, outHeight);
  const ctx = canvas.getContext('2d');
  if (!ctx) {
    bitmap.close();
    const commaIdx = rawDataUrl.indexOf(',');
    return {
      base64: commaIdx >= 0 ? rawDataUrl.slice(commaIdx + 1) : rawDataUrl,
      mimeType: 'image/png',
    };
  }
  ctx.drawImage(bitmap, 0, 0, outWidth, outHeight);
  bitmap.close();

  const targetMime = `image/${options.format}`;
  let compressedBlob: Blob;
  try {
    compressedBlob = await canvas.convertToBlob({
      type: targetMime,
      quality: options.format === 'png' ? undefined : options.quality,
    });
    // Defensive fallback: if OffscreenCanvas falls back to uncompressed image/png when
    // image/webp encoding is unavailable, adaptively re-encode as compact JPEG.
    if (options.format === 'webp' && compressedBlob.type && compressedBlob.type !== 'image/webp') {
      compressedBlob = await canvas.convertToBlob({
        type: 'image/jpeg',
        quality: options.quality,
      });
    }
  } catch {
    compressedBlob = await canvas.convertToBlob({
      type: options.format === 'png' ? 'image/png' : 'image/jpeg',
      quality: options.format === 'png' ? undefined : options.quality,
    });
  }

  const arrayBuffer = await compressedBlob.arrayBuffer();
  const bytes = new Uint8Array(arrayBuffer);
  let binary = '';
  const chunkSize = 0x8000;
  for (let i = 0; i < bytes.length; i += chunkSize) {
    binary += String.fromCharCode(...bytes.subarray(i, i + chunkSize));
  }

  return {
    base64: btoa(binary),
    mimeType: compressedBlob.type || targetMime,
    width: outWidth,
    height: outHeight,
  };
}
