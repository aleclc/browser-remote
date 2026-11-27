import type { ActArgs, KeyModifier } from '@browser-remote/protocol';
import { isL2CdpAvailable, chromeApi } from './ext-api.js';

const IDLE_DETACH_MS = 15_000;

const CDP_KEY_MAP: Record<string, { key: string; code: string; keyCode: number; text?: string }> = {
  Enter: { key: 'Enter', code: 'Enter', keyCode: 13, text: '\r' },
  Tab: { key: 'Tab', code: 'Tab', keyCode: 9 },
  Escape: { key: 'Escape', code: 'Escape', keyCode: 27 },
  Backspace: { key: 'Backspace', code: 'Backspace', keyCode: 8 },
  Delete: { key: 'Delete', code: 'Delete', keyCode: 46 },
  Space: { key: ' ', code: 'Space', keyCode: 32, text: ' ' },
  ' ': { key: ' ', code: 'Space', keyCode: 32, text: ' ' },
  ArrowUp: { key: 'ArrowUp', code: 'ArrowUp', keyCode: 38 },
  ArrowDown: { key: 'ArrowDown', code: 'ArrowDown', keyCode: 40 },
  ArrowLeft: { key: 'ArrowLeft', code: 'ArrowLeft', keyCode: 37 },
  ArrowRight: { key: 'ArrowRight', code: 'ArrowRight', keyCode: 39 },
  Home: { key: 'Home', code: 'Home', keyCode: 36 },
  End: { key: 'End', code: 'End', keyCode: 35 },
  PageUp: { key: 'PageUp', code: 'PageUp', keyCode: 33 },
  PageDown: { key: 'PageDown', code: 'PageDown', keyCode: 34 },
};

function toCdpModifiers(modifiers?: KeyModifier[]): number {
  if (!modifiers || modifiers.length === 0) return 0;
  let mask = 0;
  for (const m of modifiers) {
    if (m === 'Alt') mask |= 1;
    else if (m === 'Control') mask |= 2;
    else if (m === 'Meta') mask |= 4;
    else if (m === 'Shift') mask |= 8;
  }
  return mask;
}

const cdpAttachErrors = new WeakSet<Error>();

export function isCdpAttachError(err: unknown): boolean {
  return err instanceof Error && cdpAttachErrors.has(err);
}

interface AttachedSession {
  tabId: number;
  idleTimer: ReturnType<typeof setTimeout>;
}

/**
 * On-Demand Chromium L2 CDP Engine (`"debugger"` permission + runtime panel toggle).
 *
 * - Never attaches during normal L1 operations (no permanent yellow Chrome debugger bar!).
 * - Attaches on-demand when `engine === 'l2'`, `upload` with `engine === 'auto'`, strict-CSP `eval` fallback,
 *   background non-active tab screenshot, or `fullPage` screenshot.
 * - Automatically detaches after 15s idle, when L2 CDP is toggled off in the panel, or immediately on Kill Switch!
 */
export class ChromiumL2Engine {
  private readonly sessions = new Map<number, AttachedSession>();
  private readonly attaching = new Map<number, Promise<void>>();
  private readonly tabDetachSeq = new Map<number, number>();
  private detachEpoch = 0;
  private detachListenerInstalled = false;

  constructor() {
    this.ensureDetachListener();
  }

  private bumpTabDetachSeq(tabId: number): void {
    this.tabDetachSeq.set(tabId, (this.tabDetachSeq.get(tabId) ?? 0) + 1);
  }

  private ensureDetachListener(): void {
    if (this.detachListenerInstalled) return;
    if (chromeApi?.debugger?.onDetach) {
      this.detachListenerInstalled = true;
      chromeApi.debugger.onDetach.addListener((source) => {
        if (source.tabId != null) {
          this.bumpTabDetachSeq(source.tabId);
          const s = this.sessions.get(source.tabId);
          if (s) clearTimeout(s.idleTimer);
          this.sessions.delete(source.tabId);
        }
      });
    }
  }

  async isAvailable(): Promise<boolean> {
    return isL2CdpAvailable();
  }

  async assertAvailable(): Promise<void> {
    if (!(await this.isAvailable())) {
      throw new Error(
        'L2 CDP engine is unavailable: L2 CDP is disabled in BrowserRemote panel, or Chrome "debugger" permission is missing.',
      );
    }
  }

  private async ensureAttached(tabId: number): Promise<'reused' | 'fresh'> {
    await this.assertAvailable();
    this.ensureDetachListener();

    const existing = this.sessions.get(tabId);
    if (existing) {
      clearTimeout(existing.idleTimer);
      existing.idleTimer = setTimeout(() => void this.detachTab(tabId), IDLE_DETACH_MS);
      return 'reused';
    }

    const inflight = this.attaching.get(tabId);
    if (inflight) {
      await inflight;
      await this.assertAvailable();
      if (!this.sessions.has(tabId)) {
        throw new Error('L2 CDP session was detached because L2 CDP was disabled or stopped.');
      }
      return 'fresh';
    }

    const epochAtStart = this.detachEpoch;
    const tabSeqAtStart = this.tabDetachSeq.get(tabId) ?? 0;

    const runAttach = async (): Promise<void> => {
      try {
        await chromeApi.debugger.attach({ tabId }, '1.3');
      } catch (attachErr) {
        const err =
          attachErr instanceof Error
            ? attachErr
            : new Error(
                typeof (attachErr as { message?: unknown })?.message === 'string'
                  ? (attachErr as { message: string }).message
                  : String(attachErr),
              );
        cdpAttachErrors.add(err);
        throw err;
      }
      if (
        this.detachEpoch !== epochAtStart ||
        (this.tabDetachSeq.get(tabId) ?? 0) !== tabSeqAtStart ||
        !(await this.isAvailable())
      ) {
        try {
          await chromeApi.debugger.detach({ tabId });
        } catch {
          // Ignore already detached
        }
        throw new Error('L2 CDP session was detached because L2 CDP was disabled or stopped.');
      }

      const idleTimer = setTimeout(() => void this.detachTab(tabId), IDLE_DETACH_MS);
      this.sessions.set(tabId, { tabId, idleTimer });
      try {
        if (this.detachEpoch === epochAtStart && this.sessions.has(tabId)) {
          await chromeApi.debugger.sendCommand({ tabId }, 'Emulation.setFocusEmulationEnabled', {
            enabled: true,
          });
        }
      } catch {
        // Ignore if target does not support setFocusEmulationEnabled
      }
    };

    const attachTask = runAttach().finally(() => {
      if (this.attaching.get(tabId) === attachTask) {
        this.attaching.delete(tabId);
      }
    });

    this.attaching.set(tabId, attachTask);
    await attachTask;
    return 'fresh';
  }

  async sendCdp<T = Record<string, unknown>>(
    tabId: number,
    method: string,
    params: Record<string, unknown> = {},
  ): Promise<T> {
    const epochBefore = this.detachEpoch;
    const tabSeqBefore = this.tabDetachSeq.get(tabId) ?? 0;
    const attachState = await this.ensureAttached(tabId);
    try {
      return (await chromeApi.debugger.sendCommand({ tabId }, method, params)) as T;
    } catch (err) {
      if (
        this.detachEpoch !== epochBefore ||
        (this.tabDetachSeq.get(tabId) ?? 0) !== tabSeqBefore ||
        !(await this.isAvailable())
      ) {
        const stale = this.sessions.get(tabId);
        if (stale) clearTimeout(stale.idleTimer);
        this.sessions.delete(tabId);
        throw new Error('L2 CDP session was detached because L2 CDP was disabled or stopped.');
      }

      const msg = err instanceof Error ? err.message : String(err);
      if (attachState === 'reused' && /not attached|detached|no target with given id/i.test(msg)) {
        const stale = this.sessions.get(tabId);
        if (stale) clearTimeout(stale.idleTimer);
        this.sessions.delete(tabId);
        await this.ensureAttached(tabId);
        return (await chromeApi.debugger.sendCommand({ tabId }, method, params)) as T;
      }
      throw err;
    }
  }

  async dispatchTrustedAct(
    tabId: number,
    args: ActArgs,
    coords?: { x: number; y: number },
    cssSelector?: string,
    toCoords?: { x: number; y: number },
  ): Promise<void> {
    const modifiers = toCdpModifiers(args.modifiers);

    switch (args.kind) {
      case 'click':
      case 'dblclick':
      case 'rightclick':
      case 'hover': {
        if (!coords) {
          throw new Error('L2 mouse dispatch requires resolved element coordinates.');
        }
        const button = args.kind === 'rightclick' ? 'right' : 'left';
        const buttons = args.kind === 'rightclick' ? 2 : 1;
        const clickCount = args.kind === 'dblclick' ? 2 : 1;

        await this.sendCdp(tabId, 'Input.dispatchMouseEvent', {
          type: 'mouseMoved',
          x: coords.x,
          y: coords.y,
          modifiers,
        });

        if (args.kind === 'hover') return;

        await this.sendCdp(tabId, 'Input.dispatchMouseEvent', {
          type: 'mousePressed',
          x: coords.x,
          y: coords.y,
          button,
          buttons,
          clickCount,
          modifiers,
        });
        await this.sendCdp(tabId, 'Input.dispatchMouseEvent', {
          type: 'mouseReleased',
          x: coords.x,
          y: coords.y,
          button,
          buttons: 0,
          clickCount,
          modifiers,
        });
        return;
      }

      case 'drag': {
        if (!coords) {
          throw new Error('L2 drag requires resolved source element coordinates.');
        }
        const endCoords =
          toCoords ??
          (args.deltaX !== undefined || args.deltaY !== undefined
            ? {
                x: Math.round(coords.x + (args.deltaX ?? 0)),
                y: Math.round(coords.y + (args.deltaY ?? 0)),
              }
            : undefined);
        if (!endCoords) {
          throw new Error(
            'L2 drag requires destination coordinates (`toRef`/`toLocator` or `deltaX`/`deltaY`).',
          );
        }
        const steps = Math.min(Math.max(args.steps ?? 10, 1), 100);

        await this.sendCdp(tabId, 'Input.dispatchMouseEvent', {
          type: 'mouseMoved',
          x: coords.x,
          y: coords.y,
          modifiers,
        });
        await this.sendCdp(tabId, 'Input.dispatchMouseEvent', {
          type: 'mousePressed',
          x: coords.x,
          y: coords.y,
          button: 'left',
          buttons: 1,
          clickCount: 1,
          modifiers,
        });
        for (let i = 1; i <= steps; i++) {
          const ix = Math.round(coords.x + ((endCoords.x - coords.x) * i) / steps);
          const iy = Math.round(coords.y + ((endCoords.y - coords.y) * i) / steps);
          await this.sendCdp(tabId, 'Input.dispatchMouseEvent', {
            type: 'mouseMoved',
            x: ix,
            y: iy,
            button: 'left',
            buttons: 1,
            modifiers,
          });
        }
        await this.sendCdp(tabId, 'Input.dispatchMouseEvent', {
          type: 'mouseReleased',
          x: endCoords.x,
          y: endCoords.y,
          button: 'left',
          buttons: 0,
          clickCount: 1,
          modifiers,
        });
        return;
      }

      case 'fill':
      case 'type': {
        if (coords) {
          await this.sendCdp(tabId, 'Input.dispatchMouseEvent', {
            type: 'mousePressed',
            x: coords.x,
            y: coords.y,
            button: 'left',
            buttons: 1,
            clickCount: 1,
          });
          await this.sendCdp(tabId, 'Input.dispatchMouseEvent', {
            type: 'mouseReleased',
            x: coords.x,
            y: coords.y,
            button: 'left',
            buttons: 0,
            clickCount: 1,
          });
        }
        if (args.kind === 'fill' && args.clearFirst !== false) {
          // Select all + Backspace via CDP
          const isMac = /mac/i.test(navigator.platform || navigator.userAgent);
          await this.sendCdp(tabId, 'Input.dispatchKeyEvent', {
            type: 'keyDown',
            key: 'a',
            code: 'KeyA',
            windowsVirtualKeyCode: 65,
            modifiers: isMac ? 4 : 2,
          });
          await this.sendCdp(tabId, 'Input.dispatchKeyEvent', {
            type: 'keyUp',
            key: 'a',
            code: 'KeyA',
            windowsVirtualKeyCode: 65,
          });
          await this.sendCdp(tabId, 'Input.dispatchKeyEvent', {
            type: 'keyDown',
            key: 'Backspace',
            code: 'Backspace',
            windowsVirtualKeyCode: 8,
          });
          await this.sendCdp(tabId, 'Input.dispatchKeyEvent', {
            type: 'keyUp',
            key: 'Backspace',
            code: 'Backspace',
            windowsVirtualKeyCode: 8,
          });
        }
        await this.sendCdp(tabId, 'Input.insertText', { text: args.value ?? '' });
        return;
      }

      case 'press': {
        if (coords) {
          await this.sendCdp(tabId, 'Input.dispatchMouseEvent', {
            type: 'mousePressed',
            x: coords.x,
            y: coords.y,
            button: 'left',
            buttons: 1,
            clickCount: 1,
          });
          await this.sendCdp(tabId, 'Input.dispatchMouseEvent', {
            type: 'mouseReleased',
            x: coords.x,
            y: coords.y,
            button: 'left',
            buttons: 0,
            clickCount: 1,
          });
        }
        const rawKey = args.key || 'Enter';
        const def = CDP_KEY_MAP[rawKey] ?? {
          key: rawKey,
          code: rawKey.length === 1 ? `Key${rawKey.toUpperCase()}` : rawKey,
          keyCode: rawKey.length === 1 ? rawKey.toUpperCase().charCodeAt(0) : 0,
          text: rawKey.length === 1 && (modifiers & ~8) === 0 ? rawKey : undefined,
        };
        await this.sendCdp(tabId, 'Input.dispatchKeyEvent', {
          type: 'keyDown',
          key: def.key,
          code: def.code,
          windowsVirtualKeyCode: def.keyCode || undefined,
          text: def.text,
          modifiers,
        });
        await this.sendCdp(tabId, 'Input.dispatchKeyEvent', {
          type: 'keyUp',
          key: def.key,
          code: def.code,
          windowsVirtualKeyCode: def.keyCode || undefined,
          modifiers,
        });
        return;
      }

      case 'scroll': {
        const x = coords?.x ?? 400;
        const y = coords?.y ?? 300;
        await this.sendCdp(tabId, 'Input.dispatchMouseEvent', {
          type: 'mouseWheel',
          x,
          y,
          deltaX: args.scrollX ?? 0,
          deltaY: args.scrollY ?? 500,
          modifiers,
        });
        return;
      }

      case 'upload': {
        if (!args.files?.length) {
          throw new Error('L2 CDP upload requires local `files` paths.');
        }
        const docNode = await this.sendCdp<{ root: { nodeId: number } }>(tabId, 'DOM.getDocument', {
          depth: 1,
        });
        const selector = cssSelector || 'input[type="file"]';
        const queried = await this.sendCdp<{ nodeId: number }>(tabId, 'DOM.querySelector', {
          nodeId: docNode.root.nodeId,
          selector,
        });
        const targetNode: { nodeId?: number; backendNodeId?: number } | null = queried.nodeId
          ? { nodeId: queried.nodeId }
          : await this.findPiercedUploadNode(tabId, selector);
        if (!targetNode) {
          throw new Error(`Could not locate file input via CDP selector "${selector}".`);
        }
        await this.sendCdp(tabId, 'DOM.setFileInputFiles', {
          ...targetNode,
          files: args.files,
        });
        return;
      }

      default:
        throw new Error(`Action kind "${args.kind}" uses L1 engine; L2 override not needed.`);
    }
  }

  private async findPiercedUploadNode(
    tabId: number,
    selector: string,
  ): Promise<{ nodeId?: number; backendNodeId?: number } | null> {
    interface CdpDomNode {
      nodeId?: number;
      backendNodeId?: number;
      nodeName?: string;
      attributes?: string[];
      children?: CdpDomNode[];
      shadowRoots?: CdpDomNode[];
      contentDocument?: CdpDomNode;
    }

    const fullDoc = await this.sendCdp<{ root?: CdpDomNode }>(tabId, 'DOM.getDocument', {
      depth: -1,
      pierce: true,
    });
    if (!fullDoc.root) return null;

    const attrMatch = /^\[data-brem-l2-id="([^"]+)"\]$/.exec(selector);
    const getAttr = (node: CdpDomNode, name: string): string | undefined => {
      const attrs = node.attributes;
      if (!attrs) return undefined;
      for (let i = 0; i + 1 < attrs.length; i += 2) {
        if (attrs[i]?.toLowerCase() === name) return attrs[i + 1];
      }
      return undefined;
    };

    const stack: CdpDomNode[] = [fullDoc.root];
    while (stack.length > 0) {
      const node = stack.pop()!;
      const matched = attrMatch
        ? getAttr(node, 'data-brem-l2-id') === attrMatch[1]
        : selector === 'input[type="file"]' &&
          node.nodeName?.toUpperCase() === 'INPUT' &&
          getAttr(node, 'type')?.toLowerCase() === 'file';
      if (matched) {
        if (node.nodeId && node.nodeId > 0) {
          return { nodeId: node.nodeId };
        }
        if (node.backendNodeId && node.backendNodeId > 0) {
          return { backendNodeId: node.backendNodeId };
        }
      }
      if (node.contentDocument) stack.push(node.contentDocument);
      if (node.shadowRoots) {
        for (let i = node.shadowRoots.length - 1; i >= 0; i--) {
          stack.push(node.shadowRoots[i]!);
        }
      }
      if (node.children) {
        for (let i = node.children.length - 1; i >= 0; i--) {
          stack.push(node.children[i]!);
        }
      }
    }
    return null;
  }

  private async runCdpEvaluate(
    tabId: number,
    expression: string,
    awaitPromise: boolean,
  ): Promise<
    | { ok: true; value: unknown }
    | { ok: false; syntaxError: boolean; error: Error }
  > {
    const res = await this.sendCdp<{
      result?: { value?: unknown; description?: string };
      exceptionDetails?: {
        text?: string;
        exception?: { className?: string; description?: string };
      };
    }>(tabId, 'Runtime.evaluate', {
      expression,
      awaitPromise,
      returnByValue: true,
    });

    if (res.exceptionDetails) {
      const desc =
        res.exceptionDetails.exception?.description ||
        res.exceptionDetails.text ||
        'CDP Runtime.evaluate threw an exception';
      const isSyntaxError =
        res.exceptionDetails.exception?.className === 'SyntaxError' ||
        /\bSyntaxError\b/.test(`${desc} ${res.exceptionDetails.text ?? ''}`);
      return { ok: false, syntaxError: isSyntaxError, error: new Error(desc) };
    }

    if (res.result && 'value' in res.result) {
      const raw = res.result.value;
      if (raw && typeof raw === 'object' && '__bremCdpOk' in raw) {
        const envelope = raw as
          | { __bremCdpOk: true; value: unknown }
          | { __bremCdpOk: false; name?: string; message?: string; error?: string };
        if (!envelope.__bremCdpOk) {
          const err = new Error(
            envelope.error || envelope.message || 'CDP Runtime.evaluate threw an exception',
          );
          if (envelope.name) {
            err.name = envelope.name;
          }
          // Caught inside our try/catch => runtime error (NEVER a wrapper parse-time SyntaxError!)
          return { ok: false, syntaxError: false, error: err };
        }
        return { ok: true, value: envelope.value ?? null };
      }
      return { ok: true, value: raw ?? null };
    }
    return { ok: true, value: res.result?.description ?? null };
  }

  async evaluate(
    tabId: number,
    expression: string,
    awaitPromise = true,
    args: unknown[] = [],
  ): Promise<unknown> {
    const trimmed = expression.trim();
    const strippedExpr = trimmed.replace(/;+\s*$/, '');
    const argsJson = JSON.stringify(args ?? []);
    const hasAwait = /\bawait\b/.test(trimmed);
    const hasReturn = /\breturn\b/.test(trimmed);

    const helperFns = `const __bremSer = (val) => {
  if (val === undefined) return null;
  if (val === null || typeof val === 'boolean' || typeof val === 'string') return val;
  if (typeof val === 'number') return Number.isFinite(val) ? val : null;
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
    return Array.from(val).map(__bremSer);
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
const __bremWrapErr = (err) => {
  const name =
    err instanceof Error && err.name
      ? err.name
      : typeof err === 'object' && err !== null && typeof err.name === 'string'
        ? String(err.name)
        : '';
  let message;
  try {
    message =
      err instanceof Error
        ? err.message
        : typeof err === 'object' && err !== null && typeof err.message === 'string'
          ? String(err.message)
          : String(err);
  } catch {
    message = 'Evaluation error';
  }
  const error =
    name && message && !message.startsWith(name + ':') && message !== name
      ? name + ': ' + message
      : message || name || 'Evaluation error';
  return { __bremCdpOk: false, name, message, error };
};`;

    // Stage 1: Expression wrapper (supports primitives, object literals, trailing comments/semicolons,
    // zero-arg & parameterized function auto-invocation, Promises, top-level await, window.__brem,
    // DOM Element/NodeList & circular-object safe serialization — with ZERO eval/new Function!).
    const exprCode =
      awaitPromise && hasAwait
        ? `(async (__bremArgs) => {
  const __w = window;
  if (!__w.__brem) __w.__brem = { state: {} };
  ${helperFns}
  try {
    const __v = (${strippedExpr}\n);
    const __out = typeof __v === 'function' ? await __v(...__bremArgs) : await __v;
    return { __bremCdpOk: true, value: __bremSer(__out) };
  } catch (__e) {
    return __bremWrapErr(__e);
  }
})(${argsJson})`
        : `((__bremArgs) => {
  const __w = window;
  if (!__w.__brem) __w.__brem = { state: {} };
  ${helperFns}
  try {
    const __v = (${strippedExpr}\n);
    const __out = typeof __v === 'function' ? __v(...__bremArgs) : __v;
    ${
      awaitPromise
        ? `if (__out && (typeof __out === 'object' || typeof __out === 'function') && typeof __out.then === 'function') {
      return Promise.resolve(__out).then(
        (__r) => ({ __bremCdpOk: true, value: __bremSer(__r) }),
        (__e) => __bremWrapErr(__e),
      );
    }`
        : ''
    }
    return { __bremCdpOk: true, value: __bremSer(__out) };
  } catch (__e) {
    return __bremWrapErr(__e);
  }
})(${argsJson})`;

    const stage1 = await this.runCdpEvaluate(tabId, exprCode, awaitPromise);
    if (stage1.ok) return stage1.value;
    if (!stage1.syntaxError) throw stage1.error;

    // Stage 2: Multi-statement script without `await`/`return` (preserves JS block completion value
    // without polluting global lexical scope across repeated calls).
    if (!hasAwait && !hasReturn) {
      const scriptCode = `void (window.__brem || (window.__brem = { state: {} })); {\n${trimmed}\n}`;
      const stage2 = await this.runCdpEvaluate(tabId, scriptCode, awaitPromise);
      if (stage2.ok) return stage2.value;
      if (!stage2.syntaxError) throw stage2.error;
    }

    // Stage 3: Function-body wrapper with `(args, brem)` parameters (supports `return` & multi-statement `await`).
    const bodyCode =
      hasAwait
        ? `(async (args, brem) => {
  ${helperFns}
  try {
    const __out = await (async (args, brem) => {\n${trimmed}\n})(args, brem);
    return { __bremCdpOk: true, value: __bremSer(__out) };
  } catch (__e) {
    return __bremWrapErr(__e);
  }
})(${argsJson}, (window.__brem || (window.__brem = { state: {} })))`
        : `((args, brem) => {
  ${helperFns}
  try {
    const __out = ((args, brem) => {\n${trimmed}\n})(args, brem);
    ${
      awaitPromise
        ? `if (__out && (typeof __out === 'object' || typeof __out === 'function') && typeof __out.then === 'function') {
      return Promise.resolve(__out).then(
        (__r) => ({ __bremCdpOk: true, value: __bremSer(__r) }),
        (__e) => __bremWrapErr(__e),
      );
    }`
        : ''
    }
    return { __bremCdpOk: true, value: __bremSer(__out) };
  } catch (__e) {
    return __bremWrapErr(__e);
  }
})(${argsJson}, (window.__brem || (window.__brem = { state: {} })))`;

    const stage3 = await this.runCdpEvaluate(tabId, bodyCode, awaitPromise);
    if (stage3.ok) return stage3.value;
    throw stage3.error;
  }

  async captureScreenshot(
    tabId: number,
    options: { format: 'webp' | 'jpeg' | 'png'; quality: number; fullPage: boolean },
  ): Promise<{ base64: string; mimeType: string; width?: number; height?: number }> {
    let clip: Record<string, unknown> | undefined;
    let width: number | undefined;
    let height: number | undefined;

    if (options.fullPage) {
      const metrics = await this.sendCdp<{
        contentSize?: { width: number; height: number };
      }>(tabId, 'Page.getLayoutMetrics');
      if (metrics.contentSize) {
        width = Math.min(Math.ceil(metrics.contentSize.width), 4096);
        height = Math.min(Math.ceil(metrics.contentSize.height), 16384);
        clip = { x: 0, y: 0, width, height, scale: 1 };
      }
    }

    const shot = await this.sendCdp<{ data: string }>(tabId, 'Page.captureScreenshot', {
      format: options.format,
      ...(options.format === 'png' ? {} : { quality: Math.round(options.quality * 100) }),
      captureBeyondViewport: options.fullPage,
      ...(clip ? { clip } : {}),
    });

    return {
      base64: shot.data,
      mimeType: `image/${options.format}`,
      width,
      height,
    };
  }

  async detachTab(tabId: number): Promise<void> {
    const s = this.sessions.get(tabId);
    const pendingAttach = this.attaching.get(tabId);
    if (!s && !pendingAttach) return;

    this.bumpTabDetachSeq(tabId);
    if (!s) {
      await pendingAttach?.catch(() => undefined);
      return;
    }

    clearTimeout(s.idleTimer);
    this.sessions.delete(tabId);
    try {
      await chromeApi.debugger.sendCommand({ tabId }, 'Emulation.setFocusEmulationEnabled', {
        enabled: false,
      });
    } catch {
      // Ignore if tab closed or already detached
    }
    try {
      await chromeApi.debugger.detach({ tabId });
    } catch {
      // Ignore already detached
    }
  }

  async detachAll(): Promise<void> {
    this.detachEpoch++;
    const ids = new Set<number>([...this.sessions.keys(), ...this.attaching.keys()]);
    await Promise.all([...ids].map((id) => this.detachTab(id)));
  }
}
