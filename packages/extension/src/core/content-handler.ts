import {
  parseElementRef,
  type ActArgs,
  type ActResult,
  type ElementLocator,
  type SnapshotArgs,
  type SnapshotResult,
} from '@browser-remote/protocol';
import {
  collectDocumentSnapshot,
  isFileInputElement,
  resolveElementByLocator,
} from './snapshot.js';
import {
  endCrossFrameL1DragSource,
  executeL1Action,
  finishCrossFrameL1Drag,
  mayElementTriggerSameTabNavigation,
  measureElementCenter,
  resolveTargetElement,
  scrollAndMeasureElement,
  scrollElementIntoViewFast,
  startCrossFrameL1Drag,
} from './l1-engine.js';
import { captureDiffBaseline, computeIncrementalDiff, runWithAutoDiff } from './diff-observer.js';

export type ContentScriptRequest =
  | { type: 'brem:ping' }
  | { type: 'brem:ready_state' }
  | {
      type: 'brem:snapshot';
      frameId: number;
      tabId: number;
      args: SnapshotArgs;
      skipSameOriginUrlFrames?: boolean;
    }
  | { type: 'brem:act_l1'; frameId: number; tabId: number; args: ActArgs }
  | {
      type: 'brem:drag_l1_source';
      frameId: number;
      args: ActArgs;
    }
  | {
      type: 'brem:drag_l1_drop';
      frameId: number;
      tabId: number;
      args: ActArgs;
      html5DragActive: boolean;
      dataTransferEntries: Array<{ format: string; data: string }>;
    }
  | {
      type: 'brem:drag_l1_end';
      frameId: number;
      ref?: string;
      modifiers?: ActArgs['modifiers'];
      html5DragActive: boolean;
      dataTransferEntries: Array<{ format: string; data: string }>;
    }
  | {
      type: 'brem:prepare_l2';
      frameId: number;
      args: ActArgs;
    }
  | {
      type: 'brem:finish_l2_diff';
      frameId: number;
      baselineId: string;
      waitMs?: number;
      cleanupOnly?: boolean;
    }
  | {
      type: 'brem:emit_frame_probe';
      probeId: string;
    }
  | {
      type: 'brem:read_frame_probe';
      probeId: string;
      timeoutMs?: number;
    }
  | {
      type: 'brem:wait';
      frameId: number;
      selector?: string;
      text?: string;
      role?: string;
      state?: 'visible' | 'hidden';
      timeoutMs: number;
    }
  | {
      type: 'brem:assert';
      frameId: number;
      selector?: string;
      text?: string;
      role?: string;
      urlIncludes?: string;
      urlContains?: string;
    };

const pendingBaselines = new Map<string, ReturnType<typeof captureDiffBaseline>>();
const pendingL2UploadElements = new Map<
  string,
  { el: Element; timer: ReturnType<typeof setTimeout> }
>();
const frameProbeOffsets = new Map<string, { x: number; y: number }>();
const frameProbeWaiters = new Map<string, (coords: { x: number; y: number }) => void>();

function saveTransientBaseline(
  baselineId: string,
  baseline: ReturnType<typeof captureDiffBaseline>,
  ttlMs = 3000,
): void {
  pendingBaselines.set(baselineId, baseline);
  const timer = setTimeout(() => {
    pendingBaselines.delete(baselineId);
  }, ttlMs);
  (timer as { unref?: () => void }).unref?.();
}

/**
 * Passive cross-origin iframe coordinate accumulator:
 * Any child frame posts `{ __bremFrameOffsetProbe: probeId, dx, dy }` to `window.parent`.
 * Each ancestor locates `<iframe|frame>` with `contentWindow === ev.source`, scrolls it into view,
 * adds `(rect.left + clientLeft, rect.top + clientTop)`, and forwards up to `window.top`.
 */
export function installFrameOffsetBridge(win: Window): void {
  const tagged = win as Window & { __bremFrameBridgeInstalled?: boolean };
  if (tagged.__bremFrameBridgeInstalled) return;
  tagged.__bremFrameBridgeInstalled = true;

  win.addEventListener('message', (ev: MessageEvent) => {
    const data = ev.data as
      | { __bremFrameOffsetProbe?: string; dx?: number; dy?: number }
      | undefined;
    if (!data || typeof data !== 'object' || typeof data.__bremFrameOffsetProbe !== 'string') {
      return;
    }

    const probeId = data.__bremFrameOffsetProbe;
    let dx = typeof data.dx === 'number' ? data.dx : 0;
    let dy = typeof data.dy === 'number' ? data.dy : 0;

    const frames = win.document?.querySelectorAll?.('iframe, frame') ?? [];
    for (let i = 0; i < frames.length; i++) {
      const f = frames[i] as HTMLIFrameElement;
      if (f.contentWindow && f.contentWindow === ev.source) {
        if (typeof f.scrollIntoView === 'function') {
          try {
            f.scrollIntoView({
              block: 'nearest',
              inline: 'nearest',
              behavior: 'instant' as ScrollBehavior,
            });
          } catch {
            f.scrollIntoView();
          }
        }
        const r = f.getBoundingClientRect();
        dx += Math.round(r.left + (f.clientLeft || 0));
        dy += Math.round(r.top + (f.clientTop || 0));
        break;
      }
    }

    if (win.parent && win.parent !== win) {
      win.parent.postMessage({ __bremFrameOffsetProbe: probeId, dx, dy }, '*');
      return;
    }

    const waiter = frameProbeWaiters.get(probeId);
    if (waiter) {
      frameProbeWaiters.delete(probeId);
      waiter({ x: dx, y: dy });
    } else {
      frameProbeOffsets.set(probeId, { x: dx, y: dy });
      setTimeout(() => frameProbeOffsets.delete(probeId), 2000);
    }
  });
}

function checkCondition(
  doc: Document,
  cond: {
    selector?: string;
    text?: string;
    role?: string;
    state?: 'visible' | 'hidden';
  },
  frameId: number,
): boolean {
  const wantHidden = cond.state === 'hidden';

  if (cond.selector && !cond.role && !cond.text) {
    const found = resolveElementByLocator(
      doc,
      { css: cond.selector, exact: false, nth: 0 },
      frameId,
      {
        includeHiddenFileInputs: true,
        excludeClosedOverlayFileInputs: true,
      },
    );
    const visible = Boolean(found);
    return wantHidden ? !visible : visible;
  }

  if (cond.role || cond.selector) {
    const wantFileRole = cond.role?.trim().toLowerCase() === 'fileinput';
    const locator: ElementLocator = {
      css: cond.selector,
      role: cond.role,
      text: cond.text,
      exact: false,
      nth: 0,
    };
    const found = resolveElementByLocator(doc, locator, frameId, {
      includeHiddenFileInputs: Boolean(cond.selector || wantFileRole),
      excludeClosedOverlayFileInputs: true,
    });
    return wantHidden ? !found : Boolean(found);
  }

  if (cond.text) {
    const bodyText = (doc.body?.textContent || '').toLowerCase();
    const present = bodyText.includes(cond.text.toLowerCase());
    return wantHidden ? !present : present;
  }

  return true;
}

export async function handleContentRequest(
  doc: Document,
  req: ContentScriptRequest,
): Promise<unknown> {
  switch (req.type) {
    case 'brem:ping':
      return { pong: true, url: doc.defaultView?.location?.href ?? '' };

    case 'brem:ready_state':
      return {
        readyState: doc.readyState ?? 'complete',
        url: doc.defaultView?.location?.href ?? '',
      };

    case 'brem:snapshot': {
      const collected = collectDocumentSnapshot(doc, {
        frameId: req.frameId,
        tabId: req.tabId,
        mode: req.args.mode,
        scope: req.args.scope,
        query: req.args.query,
        selector: req.args.selector,
        limit: req.args.limit,
        depth: req.args.depth,
        includeFrames: req.args.includeFrames,
        skipSameOriginUrlFrames: req.skipSameOriginUrlFrames,
      });
      return collected.result satisfies SnapshotResult;
    }

    case 'brem:act_l1': {
      const t0 = performance.now();
      const { output, diff, baseline } = await runWithAutoDiff(
        doc,
        () =>
          executeL1Action(doc, {
            kind: req.args.kind,
            ref: req.args.ref,
            locator: req.args.locator,
            toRef: req.args.toRef,
            toLocator: req.args.toLocator,
            deltaX: req.args.deltaX,
            deltaY: req.args.deltaY,
            steps: req.args.steps,
            value: req.args.value,
            key: req.args.key,
            modifiers: req.args.modifiers,
            scrollX: req.args.scrollX,
            scrollY: req.args.scrollY,
            uploadedFiles: req.args.uploadedFiles,
            clearFirst: req.args.clearFirst,
            frameId: req.frameId,
          }),
        {
          frameId: req.frameId,
          enabled: req.args.diff !== false,
          settleMs: req.args.settleMs,
          maxWaitMs: req.args.maxWaitMs,
        },
      );

      let baselineId: string | undefined;
      if (baseline) {
        baselineId = `bl_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;
        saveTransientBaseline(baselineId, baseline);
      }

      const res: ActResult & { _baselineId?: string; _navigationExpected?: boolean } = {
        ok: true,
        tabId: req.tabId,
        kind: req.args.kind,
        target: output.targetRef,
        engineUsed: 'l1',
        elapsedMs: Math.round((performance.now() - t0) * 100) / 100,
        url: doc.defaultView?.location?.href ?? '',
        title: doc.title ?? '',
        ...(diff ? { diff } : {}),
        ...(baselineId ? { _baselineId: baselineId } : {}),
        ...(output.navigationExpected ? { _navigationExpected: true } : {}),
      };
      return res;
    }

    case 'brem:drag_l1_source': {
      return startCrossFrameL1Drag(doc, {
        ref: req.args.ref,
        locator: req.args.locator,
        frameId: req.frameId,
        modifiers: req.args.modifiers,
      });
    }

    case 'brem:drag_l1_drop': {
      const t0 = performance.now();
      const { output, diff, baseline } = await runWithAutoDiff(
        doc,
        () =>
          finishCrossFrameL1Drag(doc, {
            toRef: req.args.toRef,
            toLocator: req.args.toLocator,
            deltaX: req.args.deltaX,
            deltaY: req.args.deltaY,
            steps: req.args.steps,
            frameId: req.frameId,
            modifiers: req.args.modifiers,
            html5DragActive: req.html5DragActive,
            dataTransferEntries: req.dataTransferEntries,
          }),
        {
          frameId: req.frameId,
          enabled: req.args.diff !== false,
          settleMs: req.args.settleMs,
          maxWaitMs: req.args.maxWaitMs,
        },
      );

      let baselineId: string | undefined;
      if (baseline) {
        baselineId = `bl_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;
        saveTransientBaseline(baselineId, baseline);
      }

      return {
        destRef: output.destRef,
        elapsedMs: Math.round((performance.now() - t0) * 100) / 100,
        url: doc.defaultView?.location?.href ?? '',
        title: doc.title ?? '',
        ...(diff ? { diff } : {}),
        ...(baselineId ? { _baselineId: baselineId } : {}),
      };
    }

    case 'brem:drag_l1_end': {
      endCrossFrameL1DragSource(doc, {
        ref: req.ref,
        frameId: req.frameId,
        modifiers: req.modifiers,
        html5DragActive: req.html5DragActive,
        dataTransferEntries: req.dataTransferEntries,
      });
      return { ok: true };
    }

    case 'brem:prepare_l2': {
      const baselineId = `bl_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;
      if (req.args.diff !== false) {
        saveTransientBaseline(baselineId, captureDiffBaseline(doc, req.frameId), 8000);
      }

      let coords: { x: number; y: number } | undefined;
      let toCoords: { x: number; y: number } | undefined;
      let targetRef = req.args.ref || 'document';
      let cssSelector: string | undefined;
      let mayNavigate = false;

      try {
        if (req.args.ref || req.args.locator || req.args.kind === 'upload') {
          const { el, ref } = resolveTargetElement(doc, {
            kind: req.args.kind,
            ref: req.args.ref,
            locator: req.args.locator,
            frameId: req.frameId,
          });
          mayNavigate = mayElementTriggerSameTabNavigation(
            el,
            el.ownerDocument ?? doc,
            req.frameId,
            req.args.kind,
            req.args.modifiers,
            req.args.key,
          );

          const sameFrameDragTarget =
            req.args.kind === 'drag' &&
            (Boolean(req.args.toLocator) ||
              (Boolean(req.args.toRef) &&
                parseElementRef(req.args.toRef!).frameId === req.frameId));

          if (req.args.kind === 'upload') {
            if (!isFileInputElement(el)) {
              throw new Error('Target element for `upload` must be `<input type="file">`.');
            }
            const rect = measureElementCenter(el);
            targetRef = ref;
            coords = { x: rect.x, y: rect.y };
            el.setAttribute('data-brem-l2-id', baselineId);
            cssSelector = `[data-brem-l2-id="${baselineId}"]`;
            const cleanupTimer = setTimeout(() => {
              if (el.getAttribute('data-brem-l2-id') === baselineId) {
                el.removeAttribute('data-brem-l2-id');
              }
              pendingL2UploadElements.delete(baselineId);
            }, 5000);
            (cleanupTimer as { unref?: () => void }).unref?.();
            pendingL2UploadElements.set(baselineId, { el, timer: cleanupTimer });
          } else if (sameFrameDragTarget) {
            const dest = resolveTargetElement(doc, {
              kind: 'drag',
              ref: req.args.toRef,
              locator: req.args.toLocator,
              frameId: req.frameId,
            });
            scrollElementIntoViewFast(el, 'nearest');
            scrollElementIntoViewFast(dest.el, 'nearest');
            const srcRect = measureElementCenter(el);
            const destRect = measureElementCenter(dest.el);
            coords = { x: srcRect.x, y: srcRect.y };
            toCoords = {
              x: Math.round(destRect.x + (req.args.deltaX ?? 0)),
              y: Math.round(destRect.y + (req.args.deltaY ?? 0)),
            };
            targetRef = `${ref} -> ${dest.ref}`;
          } else {
            const rect = scrollAndMeasureElement(el);
            targetRef = ref;
            coords = { x: rect.x, y: rect.y };
            if (
              req.args.kind === 'drag' &&
              !req.args.toRef &&
              (req.args.deltaX !== undefined || req.args.deltaY !== undefined)
            ) {
              toCoords = {
                x: Math.round(rect.x + (req.args.deltaX ?? 0)),
                y: Math.round(rect.y + (req.args.deltaY ?? 0)),
              };
              targetRef = `${ref} -> (${req.args.deltaX ?? 0}, ${req.args.deltaY ?? 0})`;
            }
          }
        } else if (req.args.kind === 'press' && req.args.key === 'Enter') {
          mayNavigate = mayElementTriggerSameTabNavigation(
            doc.activeElement,
            doc,
            req.frameId,
            req.args.kind,
            req.args.modifiers,
            req.args.key,
          );
        }
      } catch (prepErr) {
        pendingBaselines.delete(baselineId);
        throw prepErr;
      }

      return { baselineId, coords, toCoords, targetRef, cssSelector, mayNavigate };
    }

    case 'brem:finish_l2_diff': {
      const pendingUpload = pendingL2UploadElements.get(req.baselineId);
      pendingL2UploadElements.delete(req.baselineId);
      if (pendingUpload) {
        clearTimeout(pendingUpload.timer);
      }
      const tagged =
        pendingUpload?.el ?? doc.querySelector(`[data-brem-l2-id="${req.baselineId}"]`);
      if (tagged && tagged.getAttribute('data-brem-l2-id') === req.baselineId) {
        tagged.removeAttribute('data-brem-l2-id');
      }

      const baseline = pendingBaselines.get(req.baselineId);
      pendingBaselines.delete(req.baselineId);
      if (req.cleanupOnly || !baseline) {
        return {
          diff: undefined,
          url: doc.defaultView?.location?.href ?? '',
          title: doc.title ?? '',
        };
      }
      const waitMs = req.waitMs ?? 45;
      if (waitMs > 0) {
        await new Promise((r) => setTimeout(r, waitMs));
      }
      const diff = computeIncrementalDiff(doc, baseline, 1, req.frameId);
      return {
        diff,
        url: doc.defaultView?.location?.href ?? '',
        title: doc.title ?? '',
      };
    }

    case 'brem:emit_frame_probe': {
      const win = doc.defaultView;
      if (!win || !win.parent || win.parent === win) {
        return { isTop: true };
      }
      win.parent.postMessage({ __bremFrameOffsetProbe: req.probeId, dx: 0, dy: 0 }, '*');
      return { isTop: false };
    }

    case 'brem:read_frame_probe': {
      const cached = frameProbeOffsets.get(req.probeId);
      if (cached) {
        frameProbeOffsets.delete(req.probeId);
        return cached;
      }
      const timeoutMs = req.timeoutMs ?? 60;
      return new Promise<{ x: number; y: number }>((resolve) => {
        const timer = setTimeout(() => {
          frameProbeWaiters.delete(req.probeId);
          resolve({ x: 0, y: 0 });
        }, timeoutMs);
        frameProbeWaiters.set(req.probeId, (coords) => {
          clearTimeout(timer);
          resolve(coords);
        });
      });
    }

    case 'brem:wait': {
      if (checkCondition(doc, req, req.frameId)) {
        return { ok: true, waitedMs: 0 };
      }

      const started = performance.now();
      return new Promise<{ ok: boolean; waitedMs: number }>((resolve, reject) => {
        const timeout = setTimeout(() => {
          cleanup();
          reject(
            new Error(
              `Timed out after ${req.timeoutMs}ms waiting for ${JSON.stringify({
                selector: req.selector,
                text: req.text,
                role: req.role,
                state: req.state,
              })}`,
            ),
          );
        }, req.timeoutMs);

        const checkNow = () => {
          if (checkCondition(doc, req, req.frameId)) {
            cleanup();
            resolve({ ok: true, waitedMs: Math.round(performance.now() - started) });
          }
        };

        const poll = setInterval(checkNow, 50);
        let observer: MutationObserver | null = null;
        if (typeof MutationObserver !== 'undefined' && doc.documentElement) {
          observer = new MutationObserver(checkNow);
          observer.observe(doc.documentElement, {
            childList: true,
            subtree: true,
            attributes: true,
          });
        }

        function cleanup() {
          clearTimeout(timeout);
          clearInterval(poll);
          observer?.disconnect();
        }
      });
    }

    case 'brem:assert': {
      const currentUrl = doc.defaultView?.location?.href ?? '';
      const expectedUrl = req.urlIncludes ?? req.urlContains;
      if (expectedUrl && !currentUrl.includes(expectedUrl)) {
        throw new Error(
          `Assertion failed: expected URL "${currentUrl}" to include "${expectedUrl}"`,
        );
      }
      if (req.selector || req.text || req.role) {
        const ok = checkCondition(
          doc,
          { selector: req.selector, text: req.text, role: req.role, state: 'visible' },
          req.frameId,
        );
        if (!ok) {
          throw new Error(
            `Assertion failed: expected visible match for ${JSON.stringify({
              selector: req.selector,
              text: req.text,
              role: req.role,
            })}`,
          );
        }
      }
      return { ok: true, url: currentUrl };
    }
  }
}
