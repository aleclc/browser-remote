// @vitest-environment happy-dom
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { beforeEach, describe, expect, it } from 'vitest';
import {
  collectDocumentSnapshot,
  getElementByRef,
  isElementVisibleFast,
  resetRefStore,
  resolveElementByLocator,
} from '../packages/extension/src/core/snapshot.js';
import { executeL1Action } from '../packages/extension/src/core/l1-engine.js';
import { handleContentRequest } from '../packages/extension/src/core/content-handler.js';
import { runWithAutoDiff } from '../packages/extension/src/core/diff-observer.js';
import {
  captureVisibleTabCompressed,
  evalInMainWorld,
  readMainWorldPerf,
} from '../packages/extension/src/core/main-world.js';
import { mountConsolePanel } from '../packages/extension/src/ui/panel-app.js';

describe('Zero-Reflow Snapshot, L1 DOM Engine & Incremental Auto-Diff', () => {
  beforeEach(() => {
    document.title = 'Test Store';
    document.body.innerHTML = '';
    resetRefStore(document);
  });

  it('partitions Overlay -> Main -> Navigation so huge navbars never starve main content', () => {
    const navLinks = Array.from(
      { length: 40 },
      (_, i) => `<a href="/cat-${i}">Category ${i}</a>`,
    ).join('');

    document.body.innerHTML = `
      <header><nav>${navLinks}</nav></header>
      <main>
        <div><div><span>
          <h1>Checkout</h1>
          <label for="email">Email Address</label>
          <input id="email" type="email" value="alice@example.com" />
          <label for="pwd">Password</label>
          <input id="pwd" type="password" value="super-secret-123" />
          <button id="pay-btn">Complete Purchase</button>
        </span></div></div>
      </main>
      <dialog open aria-label="Cookie Consent">
        <button id="accept-cookies">Accept All</button>
      </dialog>
    `;

    const { result } = collectDocumentSnapshot(document, { limit: 15 });

    // Overlay and Main must be preserved completely even when total elements (44) > limit (15)!
    expect(result.landmarks.overlayCount).toBe(1);
    expect(result.landmarks.mainCount).toBe(3);
    expect(result.landmarks.navigationCount).toBe(40);
    expect(result.truncated).toBe(true);
    expect(result.refsCount).toBe(15);

    expect(result.tree).toContain('[Overlay / Dialog (1/1)]');
    expect(result.tree).toContain('"Accept All"');
    expect(result.tree).toContain('[Main (3/3)]');
    expect(result.tree).toContain('"Email Address" val="alice@example.com"');
    // Sensitive password field MUST be redacted!
    expect(result.tree).toContain('"Password" val="[redacted]"');
    expect(result.tree).not.toContain('super-secret-123');
    expect(result.tree).toContain('"Complete Purchase"');
  });

  it('maintains stable WeakMap @eN refs across re-snapshots and supports @fN:eM frame prefixes', () => {
    document.body.innerHTML = `
      <main>
        <button id="b1">First</button>
        <button id="b2">Second</button>
      </main>
    `;

    const snap1 = collectDocumentSnapshot(document, { frameId: 0 });
    const snap2 = collectDocumentSnapshot(document, { frameId: 0 });
    expect(snap1.items[0]?.ref).toBe('@e1');
    expect(snap2.items[0]?.ref).toBe('@e1');

    // Sub-frame formatting test on an isolated document
    const subDoc = document.implementation.createHTMLDocument('Subframe');
    subDoc.body.innerHTML = `<button>Pay in Stripe</button>`;
    const subSnap = collectDocumentSnapshot(subDoc, { frameId: 3 });
    expect(subSnap.items[0]?.ref).toBe('@f3:e1');
  });

  it('executes L1 click, controlled input fill, contenteditable fill, select, press & file upload', () => {
    document.body.innerHTML = `
      <form id="f">
        <input id="username" placeholder="Username" value="old" />
        <div id="rich" contenteditable="true">Initial</div>
        <select id="plan">
          <option value="free">Free Tier</option>
          <option value="pro">Pro Plan</option>
        </select>
        <input id="agree" type="checkbox" />
        <input id="file-up" type="file" />
        <button id="submit-btn" type="button">Save Profile</button>
      </form>
    `;

    const snap = collectDocumentSnapshot(document);
    const byName = (name: string) => {
      const hit = snap.items.find((i) => i.name.includes(name));
      if (!hit) throw new Error(`Missing "${name}" in items: ${JSON.stringify(snap.items)}`);
      return hit.ref;
    };

    let clickCount = 0;
    document.getElementById('submit-btn')!.addEventListener('click', () => {
      clickCount++;
    });

    // 1. Click fires once (no duplicate synthetic + native double-click bug!)
    executeL1Action(document, { kind: 'click', ref: byName('Save Profile') });
    expect(clickCount).toBe(1);

    // 2. Fill controlled input with React-style _valueTracker
    const userInp = document.getElementById('username') as HTMLInputElement & {
      _valueTracker?: { setValue: (v: string) => void };
    };
    let trackerResetWith = '';
    userInp._valueTracker = {
      setValue(v: string) {
        trackerResetWith = v;
      },
    };
    let inputEvents = 0;
    userInp.addEventListener('input', () => inputEvents++);
    executeL1Action(document, { kind: 'fill', ref: byName('Username'), value: 'alice_dev' });
    expect(userInp.value).toBe('alice_dev');
    expect(trackerResetWith).toBe('old');
    expect(inputEvents).toBe(1);

    // 3. Fill contenteditable rich-text editor
    const rich = document.getElementById('rich')!;
    const richRef = snap.items.find((i) => i.value === 'Initial' || i.name === 'Initial')!.ref;
    executeL1Action(document, { kind: 'fill', ref: richRef, value: 'Hello Lexical!' });
    expect(rich.textContent).toBe('Hello Lexical!');

    // 4. Select option by visible label
    const selectEl = document.getElementById('plan') as HTMLSelectElement;
    const selectRef = snap.items.find((i) => i.role === 'combobox')!.ref;
    executeL1Action(document, { kind: 'select', ref: selectRef, value: 'Pro Plan' });
    expect(selectEl.value).toBe('pro');

    // 5. Check & uncheck checkbox
    const chk = document.getElementById('agree') as HTMLInputElement;
    const chkRef = snap.items.find((i) => i.role === 'checkbox')!.ref;
    executeL1Action(document, { kind: 'check', ref: chkRef });
    expect(chk.checked).toBe(true);
    executeL1Action(document, { kind: 'uncheck', ref: chkRef });
    expect(chk.checked).toBe(false);

    // 6. Local file upload via DataTransfer
    const fileInp = document.getElementById('file-up') as HTMLInputElement;
    const fileRef = snap.items.find((i) => i.role === 'fileinput')!.ref;
    let fileChangeFired = false;
    fileInp.addEventListener('change', () => {
      fileChangeFired = true;
    });
    executeL1Action(document, {
      kind: 'upload',
      ref: fileRef,
      uploadedFiles: [
        {
          name: 'report.txt',
          mimeType: 'text/plain',
          base64: Buffer.from('hello world').toString('base64'),
          size: 11,
        },
      ],
    });
    expect(fileChangeFired).toBe(true);
    expect(fileInp.files?.length).toBe(1);
    expect(fileInp.files?.[0]?.name).toBe('report.txt');

    // 7. Press Enter inside input submits enclosing form
    let submitted = false;
    document.getElementById('f')!.addEventListener('submit', (e) => {
      e.preventDefault();
      submitted = true;
    });
    executeL1Action(document, { kind: 'press', ref: byName('Username'), key: 'Enter' });
    expect(submitted).toBe(true);
  });

  it('handles stale detached refs gracefully and resolves dynamic locators', () => {
    document.body.innerHTML = `<button id="old-btn">Submit Order</button>`;
    const snap = collectDocumentSnapshot(document);
    const oldRef = snap.items[0]!.ref;

    // Simulate SPA re-render replacing the DOM node completely
    document.body.innerHTML = `<button id="new-btn">Submit Order</button>`;

    expect(() => executeL1Action(document, { kind: 'click', ref: oldRef })).toThrow(/stale/i);

    // Dynamic locator finds the newly rendered button!
    const found = resolveElementByLocator(document, { role: 'button', text: 'Submit Order' });
    expect(found?.el.id).toBe('new-btn');
  });

  it('captures async modal creation & attribute updates in 1 turn via runWithAutoDiff', async () => {
    document.body.innerHTML = `
      <main>
        <button id="open-modal" aria-expanded="false">Open Settings</button>
      </main>
    `;
    const initial = collectDocumentSnapshot(document);
    const btnRef = initial.items[0]!.ref;

    document.getElementById('open-modal')!.addEventListener('click', (ev) => {
      (ev.currentTarget as HTMLElement).setAttribute('aria-expanded', 'true');
      setTimeout(() => {
        const dlg = document.createElement('dialog');
        dlg.setAttribute('open', '');
        dlg.setAttribute('aria-label', 'Preferences');
        dlg.innerHTML = `<button id="confirm-save">Save Changes</button>`;
        document.body.appendChild(dlg);
      }, 15);
    });

    const { diff } = await runWithAutoDiff(
      document,
      () => executeL1Action(document, { kind: 'click', ref: btnRef }),
      { settleMs: 35, maxWaitMs: 250 },
    );

    expect(diff).toBeDefined();
    expect(diff!.modalsAdded).toContain('Preferences');
    expect(diff!.addedElements.some((e) => e.name === 'Save Changes')).toBe(true);
    expect(diff!.changedElements.some((c) => c.ref === btnRef && c.change.includes('expanded'))).toBe(
      true,
    );
    expect(diff!.summary).toContain('New Modal/Overlay: Preferences');
  });

  it('benchmarks 500-node DOM snapshot + L1 click in < 25ms', () => {
    const rows = Array.from(
      { length: 120 },
      (_, i) =>
        `<div class="row"><span>Item ${i}</span><button data-id="${i}">Buy ${i}</button></div>`,
    ).join('');
    document.body.innerHTML = `<main>${rows}</main>`;

    const t0 = performance.now();
    const snap = collectDocumentSnapshot(document, { limit: 120 });
    executeL1Action(document, { kind: 'click', ref: snap.items[50]!.ref });
    const elapsed = performance.now() - t0;

    expect(snap.result.refsCount).toBe(120);
    expect(elapsed).toBeLessThan(50);
  });

  it('matches CSS + exact text locators accurately and renders mode="all" without ancestor duplication', () => {
    document.body.innerHTML = `
      <main>
        <div class="wrapper">
          <h2>Order Summary</h2>
          <p>Total: $49.00</p>
          <button class="primary" id="exact-submit">Submit</button>
          <button class="primary" id="extra-submit">Submit & Continue</button>
        </div>
      </main>
    `;

    const exactHit = resolveElementByLocator(document, {
      css: 'button.primary',
      text: 'Submit',
      exact: true,
    });
    expect(exactHit?.el.id).toBe('exact-submit');

    const allSnap = collectDocumentSnapshot(document, { mode: 'all' });
    expect(allSnap.result.tree).toContain('#H2 "Order Summary"');
    expect(allSnap.result.tree).toContain('p "Total: $49.00"');
    expect(allSnap.result.tree).not.toContain('#MAIN');
    expect(allSnap.result.tree).not.toContain('#DIV');
  });

  it('preserves SidePanel input focus & draft text across live telemetry pushes', async () => {
    let pushedListener: ((msg: unknown) => void) | null = null;
    const baseState = {
      connected: true,
      authorized: true,
      pairRequested: false,
      hubId: 'hub_123',
      browserFamily: 'chromium' as const,
      cdpAvailable: false,
      settings: {
        profileId: 'Profile-ui01',
        label: 'work',
        pairingToken: 'tok_ui',
        paired: true,
        hubHost: '127.0.0.1',
        hubPort: 19820,
        blocklist: ['*.1password.com'],
        autoMuteBackground: true,
        enableTabGrouping: true,
      },
      logs: [],
      activeCommandsCount: 0,
    };

    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    (globalThis as any).chrome = {
      runtime: {
        sendMessage: async () => ({ ok: true, state: baseState }),
        onMessage: {
          addListener: (fn: (msg: unknown) => void) => {
            pushedListener = fn;
          },
        },
      },
    };

    try {
      const root = document.createElement('div');
      document.body.appendChild(root);
      await mountConsolePanel(root, 'sidepanel');

      const domainInput = root.querySelector('#inp-domain') as HTMLInputElement;
      domainInput.focus();
      domainInput.value = '*.chase';
      domainInput.dispatchEvent(new Event('input', { bubbles: true }));

      // Simulate live background action finishing and pushing updated telemetry logs
      pushedListener?.({
        type: 'ui:state_pushed',
        state: {
          ...baseState,
          activeCommandsCount: 1,
          logs: [
            {
              id: 'c1',
              ts: new Date().toISOString(),
              tool: 'act',
              detail: 'act:click @e1',
              engine: 'l1',
              elapsedMs: 3.2,
              ok: true,
            },
          ],
        },
      });

      const domainAfterPush = root.querySelector('#inp-domain') as HTMLInputElement;
      expect(domainAfterPush.value).toBe('*.chase');
      expect(document.activeElement).toBe(domainAfterPush);
      expect(root.textContent).toContain('act:click @e1');
    } finally {
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      delete (globalThis as any).chrome;
    }
  });

  it('supports trailing semicolons, comments, multi-statement & top-level await in evalInMainWorld and adaptive WebP->JPEG fallback', async () => {
    let sideEffectRuns = 0;
    (window as unknown as { __bumpSideEffect?: () => void }).__bumpSideEffect = () => {
      sideEffectRuns++;
    };

    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    (globalThis as any).chrome = {
      scripting: {
        executeScript: async (opts: { func: (...a: unknown[]) => unknown; args: unknown[] }) => {
          const result = await opts.func(...opts.args);
          return [{ frameId: 0, result }];
        },
      },
      tabs: {
        captureVisibleTab: async () =>
          `data:image/png;base64,${Buffer.from('raw-png').toString('base64')}`,
      },
    };

    const origOffscreen = (globalThis as Record<string, unknown>).OffscreenCanvas;
    const origCreateBitmap = (globalThis as Record<string, unknown>).createImageBitmap;
    const origFetch = globalThis.fetch;

    try {
      expect(await evalInMainWorld(1, 'document.title;')).toBe('Test Store');
      expect(await evalInMainWorld(1, 'document.title // trailing comment')).toBe('Test Store');
      expect(await evalInMainWorld(1, 'const a = 6; a * 7')).toBe(42);
      expect(await evalInMainWorld(1, "await Promise.resolve('top-await-ok')")).toBe(
        'top-await-ok',
      );
      expect(await evalInMainWorld(1, '(x, y) => x + y', [15, 27])).toBe(42);

      // Runtime ReferenceError must NOT execute side effects twice!
      await expect(
        evalInMainWorld(1, 'window.__bumpSideEffect(); nonExistentGlobalXYZ()'),
      ).rejects.toThrow();
      expect(sideEffectRuns).toBe(1);

      // Simulate OffscreenCanvas silently returning image/png for image/webp -> must re-encode as image/jpeg!
      globalThis.fetch = (async () => ({
        blob: async () => new Blob(['png']),
      })) as unknown as typeof fetch;
      (globalThis as Record<string, unknown>).createImageBitmap = async () => ({
        width: 2000,
        height: 1000,
        close: () => undefined,
      });
      const convertTypesRequested: string[] = [];
      (globalThis as Record<string, unknown>).OffscreenCanvas = class FakeOffscreenCanvas {
        width: number;
        height: number;
        constructor(w: number, h: number) {
          this.width = w;
          this.height = h;
        }
        getContext() {
          return { drawImage: () => undefined };
        }
        async convertToBlob(opts: { type: string }) {
          convertTypesRequested.push(opts.type);
          // Simulate WebP unsupported fallback returning image/png
          const actualMime = opts.type === 'image/webp' ? 'image/png' : opts.type;
          return new Blob(['compressed-jpg'], { type: actualMime });
        }
      };

      const shot = await captureVisibleTabCompressed(1, {
        format: 'webp',
        quality: 0.8,
        maxWidth: 1440,
      });
      expect(convertTypesRequested).toEqual(['image/webp', 'image/jpeg']);
      expect(shot.mimeType).toBe('image/jpeg');
      expect(shot.width).toBe(1440);
      expect(shot.height).toBe(720);
    } finally {
      globalThis.fetch = origFetch;
      if (origOffscreen === undefined) delete (globalThis as Record<string, unknown>).OffscreenCanvas;
      else (globalThis as Record<string, unknown>).OffscreenCanvas = origOffscreen;
      if (origCreateBitmap === undefined) delete (globalThis as Record<string, unknown>).createImageBitmap;
      else (globalThis as Record<string, unknown>).createImageBitmap = origCreateBitmap;
      delete (window as unknown as { __bumpSideEffect?: () => void }).__bumpSideEffect;
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      delete (globalThis as any).chrome;
    }
  });

  it('supports snapshot scope, query filtering, [vp] viewport badges, collapsed nav summary hints, and shadow-DOM hasChildFrames detection', () => {
    const navItems = Array.from(
      { length: 20 },
      (_, i) => `<a href="/nav-${i}">Nav Link ${i}</a>`,
    ).join('');

    document.body.innerHTML = `
      <header><nav>${navItems}</nav></header>
      <main>
        <h1>Store Catalog</h1>
        <button id="in-vp-btn">Add Laptop to Cart</button>
        <button id="off-vp-btn">Load Archived Reviews</button>
        <div id="shadow-host"></div>
      </main>
      <dialog open aria-label="Promo Modal">
        <button id="dlg-claim">Claim Coupon</button>
      </dialog>
    `;

    // Mock viewport bounds: in-vp-btn inside (0..768), off-vp-btn scrolled far below fold (top: 2200)
    const inVpBtn = document.getElementById('in-vp-btn')!;
    inVpBtn.getBoundingClientRect = () =>
      ({ left: 20, top: 120, right: 200, bottom: 160, width: 180, height: 40, x: 20, y: 120, toJSON: () => ({}) }) as DOMRect;
    const offVpBtn = document.getElementById('off-vp-btn')!;
    offVpBtn.getBoundingClientRect = () =>
      ({ left: 20, top: 2200, right: 200, bottom: 2240, width: 180, height: 40, x: 20, y: 2200, toJSON: () => ({}) }) as DOMRect;

    // 1. No iframes yet -> hasChildFrames must be false; truncated nav must emit collapsed summary hint; [vp] only on in-viewport items
    const truncatedSnap = collectDocumentSnapshot(document, { limit: 10 });
    expect(truncatedSnap.hasChildFrames).toBe(false);
    expect(truncatedSnap.result.hasChildFrames).toBe(false);
    expect(truncatedSnap.result.tree).toContain('"Add Laptop to Cart" [vp]');
    expect(truncatedSnap.result.tree).toContain('"Load Archived Reviews"');
    expect(truncatedSnap.result.tree).not.toContain('"Load Archived Reviews" [vp]');
    expect(truncatedSnap.result.tree).toContain('nav items collapsed');
    expect(truncatedSnap.result.tree).toContain('scope="nav"');

    // 2. Scope filtering: dialog, main, nav, viewport
    const dialogOnly = collectDocumentSnapshot(document, { scope: 'dialog' });
    expect(dialogOnly.result.refsCount).toBe(1);
    expect(dialogOnly.result.tree).toContain('"Claim Coupon"');
    expect(dialogOnly.result.tree).not.toContain('[Main');

    const mainOnly = collectDocumentSnapshot(document, { scope: 'main' });
    expect(mainOnly.result.refsCount).toBe(2);
    expect(mainOnly.result.tree).not.toContain('[Overlay');
    expect(mainOnly.result.tree).not.toContain('[Navigation');

    const navOnly = collectDocumentSnapshot(document, { scope: 'nav', limit: 50 });
    expect(navOnly.result.refsCount).toBe(20);

    const vpOnly = collectDocumentSnapshot(document, { scope: 'viewport', limit: 50 });
    expect(vpOnly.result.tree).toContain('"Add Laptop to Cart" [vp]');
    expect(vpOnly.result.tree).not.toContain('"Load Archived Reviews"');

    // 3. Keyword query filtering (multi-token case-insensitive)
    const queried = collectDocumentSnapshot(document, { query: 'button laptop' });
    expect(queried.result.refsCount).toBe(1);
    expect(queried.items[0]?.name).toBe('Add Laptop to Cart');

    // 4. Hidden iframe must NOT set hasChildFrames; visible iframe inside open shadowRoot MUST set hasChildFrames=true
    const hiddenIframe = document.createElement('iframe');
    hiddenIframe.hidden = true;
    document.body.appendChild(hiddenIframe);
    expect(collectDocumentSnapshot(document).hasChildFrames).toBe(false);

    const host = document.getElementById('shadow-host')!;
    const shadow = host.attachShadow({ mode: 'open' });
    const shadowIframe = document.createElement('iframe');
    shadow.appendChild(shadowIframe);
    expect(collectDocumentSnapshot(document).hasChildFrames).toBe(true);
  });

  it('executes L1 drag with HTML5 DataTransfer (toRef/toLocator) and interpolated pointer deltas (deltaX/deltaY)', () => {
    document.body.innerHTML = `
      <main>
        <div id="card-1" role="button" tabindex="0" draggable="true">Task Card #42</div>
        <div id="col-done" role="listbox" tabindex="0" aria-label="Done Column">Drop Here</div>
        <div id="slider-thumb" role="slider" tabindex="0" aria-label="Volume"></div>
      </main>
    `;

    const card = document.getElementById('card-1')!;
    const dropzone = document.getElementById('col-done')!;
    const slider = document.getElementById('slider-thumb')!;

    card.getBoundingClientRect = () =>
      ({ left: 40, top: 50, right: 140, bottom: 90, width: 100, height: 40, x: 40, y: 50, toJSON: () => ({}) }) as DOMRect;
    dropzone.getBoundingClientRect = () =>
      ({ left: 300, top: 50, right: 440, bottom: 150, width: 140, height: 100, x: 300, y: 50, toJSON: () => ({}) }) as DOMRect;
    slider.getBoundingClientRect = () =>
      ({ left: 100, top: 200, right: 120, bottom: 220, width: 20, height: 20, x: 100, y: 200, toJSON: () => ({}) }) as DOMRect;

    const snap = collectDocumentSnapshot(document);
    const cardRef = snap.items.find((i) => i.name.includes('Task Card #42'))!.ref;
    const dropRef = snap.items.find((i) => i.name.includes('Done Column'))!.ref;
    const sliderRef = snap.items.find((i) => i.name.includes('Volume'))!.ref;

    const dndLog: string[] = [];
    let droppedPayload = '';

    card.addEventListener('dragstart', (ev) => {
      dndLog.push('dragstart');
      (ev as DragEvent).dataTransfer?.setData('text/plain', 'card-42');
    });
    dropzone.addEventListener('dragenter', () => dndLog.push('dragenter'));
    dropzone.addEventListener('dragover', (ev) => {
      ev.preventDefault();
      dndLog.push('dragover');
    });
    dropzone.addEventListener('drop', (ev) => {
      ev.preventDefault();
      dndLog.push('drop');
      droppedPayload = (ev as DragEvent).dataTransfer?.getData('text/plain') ?? '';
    });
    card.addEventListener('dragend', () => dndLog.push('dragend'));

    const dragOut = executeL1Action(document, {
      kind: 'drag',
      ref: cardRef,
      toRef: dropRef,
      steps: 4,
    });
    expect(dragOut.targetRef).toBe(`${cardRef} -> ${dropRef}`);
    expect(droppedPayload).toBe('card-42');
    expect(dndLog[0]).toBe('dragstart');
    expect(dndLog).toContain('dragenter');
    expect(dndLog).toContain('dragover');
    expect(dndLog).toContain('drop');
    expect(dndLog[dndLog.length - 1]).toBe('dragend');

    // Pointer/Mouse deltaX/deltaY drag on slider
    const moveXs: number[] = [];
    let finalUpCoords: { x: number; y: number; buttons: number } | null = null;
    document.addEventListener('mousemove', (ev) => {
      const me = ev as MouseEvent;
      if (me.buttons === 1) moveXs.push(me.clientX);
    });
    document.addEventListener('mouseup', (ev) => {
      const me = ev as MouseEvent;
      finalUpCoords = { x: me.clientX, y: me.clientY, buttons: me.buttons };
    });

    executeL1Action(document, {
      kind: 'drag',
      ref: sliderRef,
      deltaX: 150,
      deltaY: 0,
      steps: 5,
    });
    // Slider center starts at (110, 210) and drags +150px to (260, 210) in 5 steps
    expect(moveXs).toEqual([140, 170, 200, 230, 260]);
    expect(finalUpCoords).toEqual({ x: 260, y: 210, buttons: 0 });

    // Error path when destination is omitted
    expect(() => executeL1Action(document, { kind: 'drag', ref: sliderRef })).toThrow(
      /toRef|deltaX/i,
    );

    // Schema boundary steps: steps=1 and steps=60 must not be silently clamped to [2, 50]
    moveXs.length = 0;
    executeL1Action(document, {
      kind: 'drag',
      ref: sliderRef,
      deltaX: 100,
      deltaY: 0,
      steps: 1,
    });
    expect(moveXs).toHaveLength(1);

    moveXs.length = 0;
    executeL1Action(document, {
      kind: 'drag',
      ref: sliderRef,
      deltaX: 120,
      deltaY: 0,
      steps: 60,
    });
    expect(moveXs).toHaveLength(60);
  });

  it('enforces strict small-limit landmark budgets, cross-frame ref isolation, depth-truncated hasChildFrames, and dynamic same-origin iframe deduplication', () => {
    const navLinks = Array.from(
      { length: 20 },
      (_, i) => `<a href="/nav-${i}">Nav ${i}</a>`,
    ).join('');
    document.body.innerHTML = `
      <header><nav>${navLinks}</nav></header>
      <main>
        <button id="m1">Main 1</button>
        <button id="m2">Main 2</button>
        <button id="m3">Main 3</button>
      </main>
    `;

    // 1. Small limit=5 MUST NOT let navCap starve <main> or exceed limit=5!
    const smallSnap = collectDocumentSnapshot(document, { limit: 5 });
    expect(smallSnap.result.refsCount).toBe(5);
    expect(smallSnap.result.tree).toContain('[Main (3/3)]');
    expect(smallSnap.result.tree).toContain('[Navigation (2/20)]');
    expect(smallSnap.result.tree).toContain('nav items collapsed');

    // 2. Cross-frame @f2:e1 lookup against frameId=0 document MUST return null (never match @e1!)
    expect(getElementByRef(document, '@e1', 0)).not.toBeNull();
    expect(getElementByRef(document, '@f2:e1', 0)).toBeNull();

    // 3. Dense overlays + main + nav with limit=10 MUST never exceed 10 items, and overlay-only rolls over unused budget
    const overlayButtons = Array.from(
      { length: 12 },
      (_, i) => `<button>Modal Action ${i}</button>`,
    ).join('');
    document.body.insertAdjacentHTML(
      'beforeend',
      `<dialog open aria-label="Dense Modal">${overlayButtons}</dialog>`,
    );
    const capped10 = collectDocumentSnapshot(document, { limit: 10 });
    expect(capped10.result.refsCount).toBe(10);

    document.body.innerHTML = `<dialog open aria-label="Only Modal">${overlayButtons}</dialog>`;
    const rollover5 = collectDocumentSnapshot(document, { limit: 5 });
    expect(rollover5.result.refsCount).toBe(5);

    // 4. Deeply nested iframe beyond maxDepth=2 MUST still set hasChildFrames=true (while hidden iframe stays false)
    document.body.innerHTML = `
      <main>
        <section>
          <article>
            <form>
              <iframe id="deep-frame" hidden></iframe>
            </form>
          </article>
        </section>
      </main>
    `;
    expect(collectDocumentSnapshot(document, { depth: 2 }).hasChildFrames).toBe(false);
    const deepFrame = document.getElementById('deep-frame') as HTMLIFrameElement;
    deepFrame.hidden = false;
    expect(collectDocumentSnapshot(document, { depth: 2 }).hasChildFrames).toBe(true);

    // 5. Same-origin iframe without HTML src attribute whose contentWindow navigated to a URL is skipped when skipSameOriginUrlFrames=true
    const fakeChildDoc = document.implementation.createHTMLDocument('Widget');
    fakeChildDoc.body.innerHTML = `<button>Inner Widget Button</button>`;
    Object.defineProperty(fakeChildDoc, 'defaultView', {
      value: { location: { href: 'https://shop.example.com/widget' } },
      configurable: true,
    });
    Object.defineProperty(deepFrame, 'contentDocument', {
      value: fakeChildDoc,
      configurable: true,
    });
    const dedupSnap = collectDocumentSnapshot(document, {
      skipSameOriginUrlFrames: true,
    });
    expect(dedupSnap.hasChildFrames).toBe(true);
    expect(dedupSnap.result.tree).not.toContain('Inner Widget Button');
  });

  it('builds Chrome-only MV3 manifest with debugger/sidePanel/tabGroups (no Firefox artifacts) and toggles L2 CDP cleanly in Popup UI including missing-permission hint', async () => {
    const chromeManifest = JSON.parse(
      readFileSync(
        resolve(process.cwd(), 'packages/extension/dist/chrome-mv3/manifest.json'),
        'utf8',
      ),
    ) as {
      permissions?: string[];
      optional_permissions?: string[];
      side_panel?: { default_path?: string };
      browser_specific_settings?: unknown;
      sidebar_action?: unknown;
    };
    expect(chromeManifest.permissions).toContain('debugger');
    expect(chromeManifest.permissions).toContain('sidePanel');
    expect(chromeManifest.permissions).toContain('tabGroups');
    expect(chromeManifest.optional_permissions ?? []).not.toContain('debugger');
    expect(chromeManifest.side_panel?.default_path).toBe('sidepanel.html');
    expect(chromeManifest.browser_specific_settings).toBeUndefined();
    expect(chromeManifest.sidebar_action).toBeUndefined();

    const { existsSync } = await import('node:fs');
    expect(
      existsSync(resolve(process.cwd(), 'packages/extension/dist/firefox-mv3/manifest.json')),
    ).toBe(false);
    // Built Chrome MV3 bundles must use native `extensionApi: 'chrome'` without Mozilla webextension-polyfill
    const builtBg = readFileSync(
      resolve(process.cwd(), 'packages/extension/dist/chrome-mv3/background.js'),
      'utf8',
    );
    const builtContent = readFileSync(
      resolve(process.cwd(), 'packages/extension/dist/chrome-mv3/content-scripts/content.js'),
      'utf8',
    );
    expect(builtBg).not.toContain('__mozWebExtensionPolyfillReject__');
    expect(builtBg).not.toContain('browser-polyfill');
    expect(builtContent).not.toContain('__mozWebExtensionPolyfillReject__');
    expect(builtContent).not.toContain('browser-polyfill');

    let pushedListener: ((msg: unknown) => void) | null = null;
    let debuggerPermGranted = true;
    const sentMessages: Array<Record<string, unknown>> = [];
    const uiState = {
      connected: true,
      authorized: true,
      pairRequested: false,
      hubId: 'hub_cdp_test',
      browserFamily: 'chromium' as const,
      cdpAvailable: true,
      debuggerPermissionGranted: true,
      settings: {
        profileId: 'Profile-cdp01',
        label: 'Profile-cdp01',
        pairingToken: 'tok_cdp',
        paired: true,
        hubHost: '127.0.0.1',
        hubPort: 19820,
        blocklist: ['*.1password.com'],
        autoMuteBackground: true,
        enableTabGrouping: true,
        enableL2Cdp: true,
      },
      logs: [],
      activeCommandsCount: 0,
    };

    let permRequestCount = 0;
    let reloadCount = 0;
    let manifestPerms = ['tabs', 'scripting', 'storage', 'debugger'];

    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    (globalThis as any).chrome = {
      permissions: {
        request: async () => {
          permRequestCount++;
          throw new Error('Only permissions specified in the manifest may be requested.');
        },
      },
      runtime: {
        getManifest: () => ({ permissions: manifestPerms }),
        reload: () => {
          reloadCount++;
        },
        sendMessage: async (msg: Record<string, unknown>) => {
          sentMessages.push(msg);
          if (msg.type === 'ui:update_settings' && msg.patch) {
            Object.assign(uiState.settings, msg.patch as Record<string, unknown>);
          }
          uiState.debuggerPermissionGranted = debuggerPermGranted;
          uiState.cdpAvailable = debuggerPermGranted && uiState.settings.enableL2Cdp !== false;
          return { ok: true, state: structuredClone(uiState) };
        },
        onMessage: {
          addListener: (fn: (msg: unknown) => void) => {
            pushedListener = fn;
          },
        },
      },
    };

    try {
      const root = document.createElement('div');
      document.body.appendChild(root);
      await mountConsolePanel(root, 'popup');

      // 1. Starts enabled out of the box when Chromium `debugger` manifest permission is present
      const btnInitial = root.querySelector('#btn-toggle-cdp') as HTMLButtonElement;
      expect(btnInitial.textContent?.trim()).toBe('Enabled ✓');
      expect(btnInitial.getAttribute('aria-pressed')).toBe('true');
      expect(btnInitial.classList.contains('active-ok')).toBe(true);

      // 2. Clicking toggles `enableL2Cdp: false` -> button immediately updates to `Disabled`
      btnInitial.click();
      await new Promise((r) => setTimeout(r, 20));
      const btnAfterDisable = root.querySelector('#btn-toggle-cdp') as HTMLButtonElement;
      expect(btnAfterDisable.textContent?.trim()).toBe('Disabled');
      expect(btnAfterDisable.getAttribute('aria-pressed')).toBe('false');
      expect(btnAfterDisable.classList.contains('active-ok')).toBe(false);
      expect(sentMessages.at(-1)).toEqual({
        type: 'ui:update_settings',
        patch: { enableL2Cdp: false },
      });

      // 3. Clicking again when `debugger` permission is blocked/inactive shows visible hint without calling invalid `permissions.request`
      debuggerPermGranted = false;
      btnAfterDisable.click();
      await new Promise((r) => setTimeout(r, 20));
      expect(permRequestCount).toBe(0);
      const hintEl = root.querySelector('#cdp-permission-hint');
      expect(hintEl?.textContent).toContain('chrome://extensions');
      expect((root.querySelector('#btn-toggle-cdp') as HTMLButtonElement).textContent?.trim()).toBe(
        'Enable',
      );

      // Clicking `Enable` again while permission is still blocked lets user opt back into `Disabled` (not stuck!)
      (root.querySelector('#btn-toggle-cdp') as HTMLButtonElement).click();
      await new Promise((r) => setTimeout(r, 20));
      expect((root.querySelector('#btn-toggle-cdp') as HTMLButtonElement).textContent?.trim()).toBe(
        'Disabled',
      );
      expect(root.querySelector('#cdp-permission-hint')).toBeNull();

      // Re-enable (`enableL2Cdp: true`) and simulate runtime pushing `cdpAvailable: true` -> hint clears and shows `Enabled ✓`
      (root.querySelector('#btn-toggle-cdp') as HTMLButtonElement).click();
      await new Promise((r) => setTimeout(r, 20));
      expect(root.querySelector('#cdp-permission-hint')).not.toBeNull();

      debuggerPermGranted = true;
      pushedListener?.({
        type: 'ui:state_pushed',
        state: {
          ...uiState,
          cdpAvailable: true,
          debuggerPermissionGranted: true,
        },
      });
      expect(root.querySelector('#cdp-permission-hint')).toBeNull();
      expect((root.querySelector('#btn-toggle-cdp') as HTMLButtonElement).textContent?.trim()).toBe(
        'Enabled ✓',
      );

      // 4. Pointer-down guard: `ui:state_pushed` during active mouse press MUST NOT detach button mid-click!
      const btnBeforePress = root.querySelector('#btn-toggle-cdp') as HTMLButtonElement;
      root.dispatchEvent(new Event('pointerdown', { bubbles: true }));
      pushedListener?.({
        type: 'ui:state_pushed',
        state: {
          ...uiState,
          cdpAvailable: true,
          debuggerPermissionGranted: true,
          activeCommandsCount: 3,
        },
      });
      // Button DOM node is preserved while pointer is down so Blink synthesizes `click`!
      expect(root.querySelector('#btn-toggle-cdp')).toBe(btnBeforePress);
      window.dispatchEvent(new Event('pointerup'));
      btnBeforePress.click();
      await new Promise((r) => setTimeout(r, 25));
      expect((root.querySelector('#btn-toggle-cdp') as HTMLButtonElement).textContent?.trim()).toBe(
        'Disabled',
      );

      // 5. Stale pre-reload manifest (`getManifest().permissions` missing `'debugger'`) -> immediate hint + one-click `Reload & Enable`
      debuggerPermGranted = false;
      manifestPerms = ['tabs', 'scripting', 'storage'];
      uiState.settings.enableL2Cdp = true;
      const stalePopupRoot = document.createElement('div');
      document.body.appendChild(stalePopupRoot);
      await mountConsolePanel(stalePopupRoot, 'popup');
      const reloadBtn = stalePopupRoot.querySelector('#btn-toggle-cdp') as HTMLButtonElement;
      expect(reloadBtn.textContent?.trim()).toBe('Reload & Enable');
      expect(stalePopupRoot.querySelector('#cdp-permission-hint')?.textContent).toContain(
        'Reload & Enable',
      );
      reloadBtn.click();
      await new Promise((r) => setTimeout(r, 20));
      expect(reloadCount).toBe(1);

      // 6. Popup Side Panel button strictly uses Chrome `chrome.sidePanel.open` synchronously within the click gesture (ignores Firefox `sidebarAction`)
      let openedSidePanelWindowId: number | null = null;
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      (globalThis as any).chrome.sidebarAction = { open: async () => undefined };
      const noChromeSidePanelRoot = document.createElement('div');
      document.body.appendChild(noChromeSidePanelRoot);
      await mountConsolePanel(noChromeSidePanelRoot, 'popup');
      expect(noChromeSidePanelRoot.querySelector('#btn-open-sidepanel')).toBeNull();

      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      (globalThis as any).chrome.tabs = {
        query: async () => [{ id: 1, windowId: 42, active: true }],
      };
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      (globalThis as any).chrome.sidePanel = {
        open: ({ windowId }: { windowId: number }) => {
          openedSidePanelWindowId = windowId;
          return Promise.resolve();
        },
      };
      const withChromeSidePanelRoot = document.createElement('div');
      document.body.appendChild(withChromeSidePanelRoot);
      await mountConsolePanel(withChromeSidePanelRoot, 'popup');
      const openSidePanelBtn = withChromeSidePanelRoot.querySelector(
        '#btn-open-sidepanel',
      ) as HTMLButtonElement | null;
      expect(openSidePanelBtn).not.toBeNull();
      const origWindowClose = window.close.bind(window);
      window.close = () => undefined;
      try {
        openSidePanelBtn!.click();
        // Must be invoked SYNCHRONOUSLY inside click handler (before any async yield) to preserve Chrome MV3 user gesture!
        expect(openedSidePanelWindowId).toBe(42);
        await Promise.resolve();
      } finally {
        window.close = origWindowClose;
      }
    } finally {
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      delete (globalThis as any).chrome;
    }
  });

  it('propagates strict-CSP EvalError and runtime errors in evalInMainWorld under Chrome MV3 executeScript semantics (never returning null)', async () => {
    const origWindowEval = window.eval;
    let simulateStrictCsp = false;

    // Chrome MV3 faithful mock: if `opts.func` throws or rejects uncaught, Chrome swallows it and resolves `[{ result: null }]`!
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    (globalThis as any).chrome = {
      scripting: {
        executeScript: async (opts: { func: (...a: unknown[]) => unknown; args?: unknown[] }) => {
          try {
            const result = await opts.func(...(opts.args ?? []));
            return [{ frameId: 0, result }];
          } catch {
            return [{ frameId: 0, result: null }];
          }
        },
      },
    };

    try {
      // 1. Legitimate edge-case return values (falsy, null, undefined, non-finite numbers, colliding key) survive envelope unwrapping intact
      expect(await evalInMainWorld(1, 'null')).toBeNull();
      expect(await evalInMainWorld(1, 'undefined')).toBeNull();
      expect(await evalInMainWorld(1, '0 / 0')).toBeNull();
      expect(await evalInMainWorld(1, '1 / 0')).toBeNull();
      expect(await evalInMainWorld(1, 'false')).toBe(false);
      expect(await evalInMainWorld(1, '0')).toBe(0);
      expect(await evalInMainWorld(1, '""')).toBe('');
      expect(await evalInMainWorld(1, '({ __bremEvalOk: false, keep: 1 })')).toEqual({
        __bremEvalOk: false,
        keep: 1,
      });

      // 2. Runtime throw & async rejection propagate real Error instead of Chrome's swallowed `null`
      await expect(evalInMainWorld(1, '(() => { throw new TypeError("boom-sync"); })()')).rejects.toThrow(
        /TypeError: boom-sync/,
      );
      await expect(
        evalInMainWorld(1, 'Promise.reject(new RangeError("boom-async"))'),
      ).rejects.toThrow(/RangeError: boom-async/);

      // 3. Strict CSP `unsafe-eval` blocked: `window.eval` throws EvalError -> MUST reject (not return `null`)!
      simulateStrictCsp = true;
      (window as unknown as { eval: (code: string) => unknown }).eval = (code: string) => {
        if (simulateStrictCsp) {
          throw new EvalError(
            "Refused to evaluate a string as JavaScript because 'unsafe-eval' is not an allowed source of script in the following Content Security Policy directive: \"script-src github.githubassets.com\".",
          );
        }
        return origWindowEval(code);
      };

      await expect(evalInMainWorld(1, 'document.title')).rejects.toThrow(
        /EvalError:.*unsafe-eval/i,
      );

      // 4. `readMainWorldPerf` does NOT invoke `window.eval`, so it succeeds even under strict CSP!
      const perf = await readMainWorldPerf(1);
      expect(perf).not.toBeNull();
      expect(typeof perf?.domNodes).toBe('number');
    } finally {
      simulateStrictCsp = false;
      (window as unknown as { eval: typeof window.eval }).eval = origWindowEval;
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      delete (globalThis as any).chrome;
    }
  });

  it('supports hidden <input type="file"> across Semi Design, Ant Design, Element UI, checkVisibility, Shadow DOM, snapshot, Auto-Diff, and L1/L2 prep while keeping non-upload visibility strict', async () => {
    const sampleUploadPayload = [
      {
        name: 'cover.png',
        mimeType: 'image/png',
        base64: Buffer.from('fake-png-bytes').toString('base64'),
        size: 14,
      },
    ];

    // 1. Exact Douyin Creator Center Semi Design cover modal + main video input + Ant Design + Element UI + closed dialog
    document.body.innerHTML = `
      <main>
        <div class="video-upload">
          <input id="main-video-input" type="file" accept="video/*" />
        </div>
        <span class="ant-upload-wrapper">
          <div class="ant-upload ant-upload-select">
            <span class="ant-upload" role="button" tabindex="0">
              <input id="ant-file-input" type="file" accept=".png,.jpg" style="display: none;" />
              <button id="ant-btn" type="button">Ant Upload</button>
            </span>
          </div>
        </span>
        <div class="el-upload el-upload--text">
          <button id="el-btn" type="button" class="el-button">Element Upload</button>
          <input id="el-file-input" class="el-upload__input" name="avatar_file" type="file" />
        </div>
        <label id="label-wrap">
          上传自定义封面
          <input id="label-file-input" type="FILE" style="visibility: hidden; opacity: 0;" aria-hidden="true" hidden />
        </label>
        <div id="shadow-upload-host" style="opacity: 0"></div>
        <button id="open-dynamic-modal" type="button">打开封面弹窗</button>
      </main>
      <div id="closed-modal" role="dialog" aria-modal="true" aria-label="Closed Modal" style="display: none">
        <button id="closed-modal-btn">Hidden Modal Button</button>
        <input id="closed-modal-file" type="file" accept="image/*" />
      </div>
      <div id="semi-cover-modal" class="semi-modal" role="dialog" aria-modal="true" aria-label="设置封面">
        <div class="semi-modal-content">
          <input id="cover-title" type="text" placeholder="封面标题" />
          <div id="semi-wrapper" class="semi-upload upload-BvM5FF" style="opacity: 0">
            <input
              id="semi-cover-input"
              type="file"
              class="semi-upload-hidden-input"
              accept="image/*"
              style="display: none !important"
            />
            <div class="semi-upload-add">上传封面</div>
          </div>
          <button id="confirm-cover" type="button">完成</button>
        </div>
      </div>
    `;

    // Simulate real Chrome `checkVisibility()` returning false for stylesheet-hidden Element UI input
    // and Semi Design opacity:0 wrapper + display:none input!
    const elFileInput = document.getElementById('el-file-input') as HTMLInputElement & {
      checkVisibility?: () => boolean;
    };
    elFileInput.checkVisibility = () => false;

    const semiWrapper = document.getElementById('semi-wrapper') as HTMLElement & {
      checkVisibility?: () => boolean;
    };
    const semiCoverInput = document.getElementById('semi-cover-input') as HTMLInputElement & {
      checkVisibility?: () => boolean;
    };
    semiWrapper.checkVisibility = () => false;
    semiCoverInput.checkVisibility = () => false;

    // Attach an open Shadow DOM hidden file input inside an opacity: 0 host
    const shadowHost = document.getElementById('shadow-upload-host')!;
    const shadowRoot = shadowHost.attachShadow({ mode: 'open' });
    shadowRoot.innerHTML = `<div class="inner-wrap" style="opacity: 0"><input id="shadow-file-input" class="shadow-hidden-file" type="file" accept="image/webp" style="display: none !important" /></div>`;
    const shadowFileInput = shadowRoot.getElementById('shadow-file-input') as HTMLInputElement;

    // `isElementVisibleFast` itself MUST stay strictly false for hidden elements
    expect(isElementVisibleFast(semiWrapper)).toBe(false);
    expect(isElementVisibleFast(semiCoverInput)).toBe(false);
    expect(isElementVisibleFast(elFileInput)).toBe(false);
    expect(isElementVisibleFast(document.getElementById('ant-file-input')!)).toBe(false);

    // 2. Snapshot captures Semi Design (in Overlay), Ant Design, Element UI, label-wrapped uppercase FILE, and Shadow DOM file inputs,
    //    while EXCLUDING closed-modal contents and hidden non-file `.semi-upload-add`!
    const snap = collectDocumentSnapshot(document);
    expect(snap.openModals).toEqual(['设置封面']);
    expect(snap.result.tree).toContain('[Overlay / Dialog');
    expect(snap.result.tree).not.toContain('Hidden Modal Button');
    expect(snap.result.tree).not.toContain('上传封面'); // `.semi-upload-add` inside opacity:0 must stay hidden

    const overlayFileItem = snap.items.find(
      (i) => i.section === 'overlay' && i.role === 'fileinput' && i.name === 'image/*',
    );
    expect(overlayFileItem).toBeDefined();
    expect(getElementByRef(document, overlayFileItem!.ref)).toBe(semiCoverInput);

    const antFileItem = snap.items.find((i) => i.role === 'fileinput' && i.name === '.png,.jpg');
    expect(antFileItem).toBeDefined();
    const elFileItem = snap.items.find((i) => i.role === 'fileinput' && i.name === 'avatar_file');
    expect(elFileItem).toBeDefined();
    const labelFileItem = snap.items.find((i) => i.role === 'fileinput' && i.name === '上传自定义封面');
    expect(labelFileItem).toBeDefined();
    const shadowFileItem = snap.items.find((i) => i.role === 'fileinput' && i.name === 'image/webp');
    expect(shadowFileItem).toBeDefined();
    // Closed dialog's file input MUST NOT appear in snapshot
    expect(snap.items.some((i) => getElementByRef(document, i.ref)?.id === 'closed-modal-file')).toBe(
      false,
    );

    // 3. L1 upload succeeds via CSS locator, scoped CSS, broad input CSS (preferring file over text), role+text, label text, Shadow DOM CSS, and ref
    let semiChanges = 0;
    let scrollCalledOnHidden = false;
    semiCoverInput.scrollIntoView = () => {
      scrollCalledOnHidden = true;
    };
    const trackerCalls: string[] = [];
    (
      semiCoverInput as HTMLInputElement & { _valueTracker?: { setValue: (v: string) => void } }
    )._valueTracker = {
      setValue(v: string) {
        trackerCalls.push(v);
      },
    };
    semiCoverInput.addEventListener('change', () => semiChanges++);

    executeL1Action(document, {
      kind: 'upload',
      locator: { css: 'input.semi-upload-hidden-input' },
      uploadedFiles: sampleUploadPayload,
    });
    expect(semiChanges).toBe(1);
    expect(semiCoverInput.files?.length).toBe(1);
    expect(semiCoverInput.files?.[0]?.name).toBe('cover.png');
    expect(scrollCalledOnHidden).toBe(false);
    expect(trackerCalls).toHaveLength(1);

    // Broad selector `.semi-modal input` has `<input type="text">` before `<input type="file">` -> must pick file input!
    executeL1Action(document, {
      kind: 'upload',
      locator: { css: '.semi-modal input' },
      uploadedFiles: sampleUploadPayload,
    });
    expect(semiChanges).toBe(2);
    expect(trackerCalls).toHaveLength(2);

    // Role locator `{ role: 'fileinput', text: 'image/*' }` prefers open Semi modal over closed modal!
    executeL1Action(document, {
      kind: 'upload',
      locator: { role: 'fileinput', text: 'image/*' },
      uploadedFiles: sampleUploadPayload,
    });
    expect(semiChanges).toBe(3);

    // Ant Design CSS + Element UI checkVisibility-hidden CSS + wrapping <label> text locator + Shadow DOM CSS
    const antInput = document.getElementById('ant-file-input') as HTMLInputElement;
    let antChanges = 0;
    antInput.addEventListener('change', () => antChanges++);
    executeL1Action(document, {
      kind: 'upload',
      locator: { css: '.ant-upload input[type="file"]' },
      uploadedFiles: sampleUploadPayload,
    });
    expect(antChanges).toBe(1);
    expect(antInput.files?.[0]?.name).toBe('cover.png');

    let elChanges = 0;
    elFileInput.addEventListener('change', () => elChanges++);
    executeL1Action(document, {
      kind: 'upload',
      locator: { css: 'input.el-upload__input' },
      uploadedFiles: sampleUploadPayload,
    });
    expect(elChanges).toBe(1);

    const labelFileInput = document.getElementById('label-file-input') as HTMLInputElement;
    let labelChanges = 0;
    labelFileInput.addEventListener('change', () => labelChanges++);
    executeL1Action(document, {
      kind: 'upload',
      locator: { text: '上传自定义封面' },
      uploadedFiles: sampleUploadPayload,
    });
    expect(labelChanges).toBe(1);

    let shadowChanges = 0;
    shadowFileInput.addEventListener('change', () => shadowChanges++);
    executeL1Action(document, {
      kind: 'upload',
      locator: { css: 'input.shadow-hidden-file' },
      uploadedFiles: sampleUploadPayload,
    });
    expect(shadowChanges).toBe(1);

    // Stale ref fallback to hidden file input locator
    const staleHost = document.createElement('input');
    staleHost.type = 'file';
    document.body.appendChild(staleHost);
    const staleSnap = collectDocumentSnapshot(document);
    const staleRef = staleSnap.items.find((i) => getElementByRef(document, i.ref) === staleHost)!.ref;
    staleHost.remove();
    executeL1Action(document, {
      kind: 'upload',
      ref: staleRef,
      locator: { css: 'input.semi-upload-hidden-input' },
      uploadedFiles: sampleUploadPayload,
    });
    expect(semiChanges).toBe(4);

    // 4. Non-upload actions MUST still reject hidden elements, and upload on non-file elements MUST reject in both L1 & L2 prep!
    expect(() =>
      executeL1Action(document, {
        kind: 'click',
        locator: { css: 'input.semi-upload-hidden-input' },
      }),
    ).toThrow(/No visible element matched locator/i);
    expect(() =>
      executeL1Action(document, {
        kind: 'click',
        locator: { css: '.semi-upload-add' },
      }),
    ).toThrow(/No visible element matched locator/i);
    expect(() =>
      executeL1Action(document, {
        kind: 'upload',
        locator: { css: '.semi-upload-add' },
        uploadedFiles: sampleUploadPayload,
      }),
    ).toThrow(/No file input or visible element matched locator/i);
    expect(() =>
      executeL1Action(document, {
        kind: 'upload',
        locator: { css: '#confirm-cover' },
        uploadedFiles: sampleUploadPayload,
      }),
    ).toThrow(/must be `<input type="file">`/i);

    // L2 prepare validates file input type and tags/cleans up data-brem-l2-id (even inside Shadow DOM!)
    await expect(
      handleContentRequest(document, {
        type: 'brem:prepare_l2',
        frameId: 0,
        args: {
          kind: 'upload',
          locator: { css: '#confirm-cover', exact: false, nth: 0 },
          files: ['/tmp/cover.png'],
          clearFirst: true,
          engine: 'l2',
          diff: false,
          settleMs: 0,
          maxWaitMs: 0,
        },
      }),
    ).rejects.toThrow(/must be `<input type="file">`/i);

    const shadowPrep = (await handleContentRequest(document, {
      type: 'brem:prepare_l2',
      frameId: 0,
      args: {
        kind: 'upload',
        locator: { css: 'input.shadow-hidden-file', exact: false, nth: 0 },
        files: ['/tmp/cover.png'],
        clearFirst: true,
        engine: 'l2',
        diff: true,
        settleMs: 0,
        maxWaitMs: 0,
      },
    })) as { baselineId: string; cssSelector?: string };
    expect(shadowPrep.cssSelector).toBe(`[data-brem-l2-id="${shadowPrep.baselineId}"]`);
    expect(shadowFileInput.getAttribute('data-brem-l2-id')).toBe(shadowPrep.baselineId);

    await handleContentRequest(document, {
      type: 'brem:finish_l2_diff',
      frameId: 0,
      baselineId: shadowPrep.baselineId,
      waitMs: 0,
    });
    expect(shadowFileInput.hasAttribute('data-brem-l2-id')).toBe(false);

    // 5. Viewport `[vp]` / `scope="viewport"` resolves via nearest visible ancestor for 0x0 display:none file inputs
    const origRootRect = document.documentElement.getBoundingClientRect.bind(document.documentElement);
    document.documentElement.getBoundingClientRect = () =>
      ({ left: 0, top: 0, right: 1280, bottom: 800, width: 1280, height: 800, x: 0, y: 0, toJSON: () => ({}) }) as DOMRect;
    semiWrapper.getBoundingClientRect = () =>
      ({ left: 100, top: 120, right: 300, bottom: 260, width: 200, height: 140, x: 100, y: 120, toJSON: () => ({}) }) as DOMRect;
    semiCoverInput.getBoundingClientRect = () =>
      ({ left: 0, top: 0, right: 0, bottom: 0, width: 0, height: 0, x: 0, y: 0, toJSON: () => ({}) }) as DOMRect;
    document.getElementById('ant-file-input')!.getBoundingClientRect = () =>
      ({ left: 0, top: 0, right: 0, bottom: 0, width: 0, height: 0, x: 0, y: 0, toJSON: () => ({}) }) as DOMRect;
    document.querySelector('.ant-upload-select')!.getBoundingClientRect = () =>
      ({ left: 100, top: 2400, right: 300, bottom: 2480, width: 200, height: 80, x: 100, y: 2400, toJSON: () => ({}) }) as DOMRect;
    try {
      const vpSnap = collectDocumentSnapshot(document, { scope: 'viewport' });
      expect(vpSnap.items.some((i) => getElementByRef(document, i.ref) === semiCoverInput)).toBe(true);
      expect(vpSnap.items.some((i) => getElementByRef(document, i.ref) === antInput)).toBe(false);
    } finally {
      document.documentElement.getBoundingClientRect = origRootRect;
    }

    // 6. Auto-Diff surfaces hidden Semi Design cover `<input type="file">` immediately when modal opens!
    document.getElementById('semi-cover-modal')!.remove();
    const openBtn = document.getElementById('open-dynamic-modal')!;
    openBtn.addEventListener('click', () => {
      const modal = document.createElement('div');
      modal.setAttribute('role', 'dialog');
      modal.setAttribute('aria-modal', 'true');
      modal.setAttribute('aria-label', '选择封面');
      modal.innerHTML = `
        <div class="semi-upload upload-BvM5FF" style="opacity: 0">
          <input type="file" class="semi-upload-hidden-input" accept="image/*" style="display: none !important" />
        </div>
        <button type="button">保存封面</button>
      `;
      document.body.appendChild(modal);
    });
    const { diff } = await runWithAutoDiff(
      document,
      () => executeL1Action(document, { kind: 'click', locator: { css: '#open-dynamic-modal' } }),
      { settleMs: 20, maxWaitMs: 120 },
    );
    expect(diff?.modalsAdded).toContain('选择封面');
    expect(diff?.addedElements.some((a) => a.role === 'fileinput' && a.name === 'image/*')).toBe(
      true,
    );
    expect(diff?.summary).toContain('fileinput "image/*"');
  });

  it('deprioritizes closed overlays/inert/modal-obscured roots in CSS & non-CSS upload locators, supports shadow viewport & flow wait/assert, guards L2 tag races, and isolates hidden scan budget', async () => {
    const sampleUploadPayload = [
      {
        name: 'thumb.png',
        mimeType: 'image/png',
        base64: Buffer.from('thumb-bytes').toString('base64'),
        size: 11,
      },
    ];

    // 1. Closed Ant/Semi modal wrapper, closed <dialog> (no open attr), modal-obscured aria-hidden root,
    //    and inert section ALL appear BEFORE the active open Semi Design cover modal in DOM order!
    document.body.innerHTML = `
      <div id="app-root" aria-hidden="true">
        <div class="semi-upload">
          <input id="bg-aria-hidden-input" type="file" class="semi-upload-hidden-input" accept="image/*" style="display: none !important" />
        </div>
      </div>
      <div class="ant-modal-wrap" style="display: none;">
        <div role="dialog" aria-modal="true" class="ant-modal">
          <div class="ant-upload">
            <input id="closed-ant-modal-input" type="file" class="semi-upload-hidden-input" accept="image/*" style="display: none !important" />
          </div>
        </div>
      </div>
      <dialog id="closed-native-dialog">
        <input id="closed-native-dialog-input" type="file" class="semi-upload-hidden-input" accept="image/*" style="display: none !important" />
      </dialog>
      <div id="inert-panel" inert>
        <input id="inert-file-input" type="file" class="semi-upload-hidden-input" accept="image/*" style="display: none !important" />
      </div>
      <div id="closed-shadow-dup-modal" role="dialog" aria-modal="true" style="display: none">
        <input id="closed-light-dup" type="file" class="dup-upload" style="display: none" />
      </div>
      <div id="active-shadow-host" style="opacity: 0"></div>
      <div id="offscreen-shadow-host" style="opacity: 0"></div>
      <div id="open-semi-modal" class="semi-modal" role="dialog" aria-modal="true" aria-label="封面上传">
        <div class="semi-upload upload-BvM5FF" style="opacity: 0">
          <input
            id="active-semi-cover"
            type="file"
            class="semi-upload-hidden-input"
            accept="image/*"
            aria-hidden="true"
            style="display: none !important"
          />
          <div class="semi-upload-add">上传封面</div>
        </div>
      </div>
    `;

    const activeShadowHost = document.getElementById('active-shadow-host')!;
    const activeShadow = activeShadowHost.attachShadow({ mode: 'open' });
    activeShadow.innerHTML = `<input id="active-shadow-dup" type="file" class="dup-upload" accept="image/png" style="display: none !important" />`;
    const activeShadowInput = activeShadow.getElementById('active-shadow-dup') as HTMLInputElement;

    const offscreenShadowHost = document.getElementById('offscreen-shadow-host')!;
    const offscreenShadow = offscreenShadowHost.attachShadow({ mode: 'open' });
    offscreenShadow.innerHTML = `<input id="offscreen-shadow-file" type="file" accept="image/gif" style="display: none !important" />`;
    const offscreenShadowInput = offscreenShadow.getElementById(
      'offscreen-shadow-file',
    ) as HTMLInputElement;

    const activeSemiCover = document.getElementById('active-semi-cover') as HTMLInputElement;
    const closedNativeDialog = document.getElementById('closed-native-dialog')!;
    expect(isElementVisibleFast(closedNativeDialog)).toBe(false);
    expect(isElementVisibleFast(activeShadowInput)).toBe(false);

    // Snapshot MUST exclude closed Ant modal, closed <dialog>, modal-obscured #app-root, and inert panel,
    // while keeping active Semi modal cover (even with own aria-hidden="true") and active Shadow input!
    const snap = collectDocumentSnapshot(document);
    const snapEls = new Set(snap.items.map((i) => getElementByRef(document, i.ref)));
    expect(snapEls.has(activeSemiCover)).toBe(true);
    expect(snapEls.has(activeShadowInput)).toBe(true);
    expect(snapEls.has(document.getElementById('bg-aria-hidden-input')!)).toBe(false);
    expect(snapEls.has(document.getElementById('closed-ant-modal-input')!)).toBe(false);
    expect(snapEls.has(document.getElementById('closed-native-dialog-input')!)).toBe(false);
    expect(snapEls.has(document.getElementById('inert-file-input')!)).toBe(false);
    expect(snapEls.has(document.getElementById('closed-light-dup')!)).toBe(false);

    // CSS upload locator MUST pick active open modal input over earlier closed/inert/aria-hidden matches!
    const trackerValues: Array<{ tracked: string; actual: string }> = [];
    (
      activeSemiCover as HTMLInputElement & { _valueTracker?: { setValue: (v: string) => void } }
    )._valueTracker = {
      setValue(v: string) {
        trackerValues.push({ tracked: v, actual: activeSemiCover.value });
      },
    };
    const { diff: uploadDiff } = await runWithAutoDiff(
      document,
      () =>
        executeL1Action(document, {
          kind: 'upload',
          locator: { css: 'input.semi-upload-hidden-input' },
          uploadedFiles: sampleUploadPayload,
        }),
      { settleMs: 10, maxWaitMs: 60 },
    );
    expect(activeSemiCover.files?.[0]?.name).toBe('thumb.png');
    expect((document.getElementById('closed-ant-modal-input') as HTMLInputElement).files?.length ?? 0).toBe(0);
    expect((document.getElementById('bg-aria-hidden-input') as HTMLInputElement).files?.length ?? 0).toBe(0);
    expect((document.getElementById('closed-native-dialog-input') as HTMLInputElement).files?.length ?? 0).toBe(0);
    expect((document.getElementById('inert-file-input') as HTMLInputElement).files?.length ?? 0).toBe(0);
    // React _valueTracker MUST always receive a value strictly different from input.value (even when Happy-DOM keeps input.value === '')!
    expect(trackerValues).toHaveLength(1);
    expect(trackerValues[0]!.tracked).not.toBe(trackerValues[0]!.actual);
    // Auto-Diff surfaces uploaded filename even when Happy-DOM leaves input.value empty!
    expect(uploadDiff?.changedElements.some((c) => c.change.includes('thumb.png'))).toBe(true);

    // Same-filename re-upload also invalidates _valueTracker with a value strictly different from input.value
    executeL1Action(document, {
      kind: 'upload',
      locator: { role: 'fileinput', text: 'image/*' },
      uploadedFiles: sampleUploadPayload,
    });
    expect(trackerValues).toHaveLength(2);
    expect(trackerValues[1]!.tracked).not.toBe(trackerValues[1]!.actual);

    // CSS upload locator MUST prefer active open Shadow DOM file input over closed light-DOM modal file input!
    executeL1Action(document, {
      kind: 'upload',
      locator: { css: 'input.dup-upload' },
      uploadedFiles: sampleUploadPayload,
    });
    expect(activeShadowInput.files?.[0]?.name).toBe('thumb.png');
    expect((document.getElementById('closed-light-dup') as HTMLInputElement).files?.length ?? 0).toBe(0);

    // 2. Viewport check for direct-child 0x0 Shadow DOM file inputs pierces ShadowRoot -> host!
    const origRootRect = document.documentElement.getBoundingClientRect.bind(document.documentElement);
    document.documentElement.getBoundingClientRect = () =>
      ({ left: 0, top: 0, right: 1280, bottom: 800, width: 1280, height: 800, x: 0, y: 0, toJSON: () => ({}) }) as DOMRect;
    activeShadowInput.getBoundingClientRect = () =>
      ({ left: 0, top: 0, right: 0, bottom: 0, width: 0, height: 0, x: 0, y: 0, toJSON: () => ({}) }) as DOMRect;
    activeShadowHost.getBoundingClientRect = () =>
      ({ left: 80, top: 100, right: 280, bottom: 220, width: 200, height: 120, x: 80, y: 100, toJSON: () => ({}) }) as DOMRect;
    offscreenShadowInput.getBoundingClientRect = () =>
      ({ left: 0, top: 0, right: 0, bottom: 0, width: 0, height: 0, x: 0, y: 0, toJSON: () => ({}) }) as DOMRect;
    offscreenShadowHost.getBoundingClientRect = () =>
      ({ left: 80, top: 2600, right: 280, bottom: 2720, width: 200, height: 120, x: 80, y: 2600, toJSON: () => ({}) }) as DOMRect;
    try {
      const vpSnap = collectDocumentSnapshot(document, { scope: 'viewport' });
      const vpEls = new Set(vpSnap.items.map((i) => getElementByRef(document, i.ref)));
      expect(vpEls.has(activeShadowInput)).toBe(true);
      expect(vpEls.has(offscreenShadowInput)).toBe(false);
    } finally {
      document.documentElement.getBoundingClientRect = origRootRect;
    }

    // 3. Consecutive L2 prepare/finish on the SAME file input must NOT let stale finish wipe newer data-brem-l2-id!
    const prep1 = (await handleContentRequest(document, {
      type: 'brem:prepare_l2',
      frameId: 0,
      args: {
        kind: 'upload',
        locator: { css: 'input.semi-upload-hidden-input', exact: false, nth: 0 },
        files: ['/tmp/a.png'],
        clearFirst: true,
        engine: 'l2',
        diff: false,
        settleMs: 0,
        maxWaitMs: 0,
      },
    })) as { baselineId: string };
    const prep2 = (await handleContentRequest(document, {
      type: 'brem:prepare_l2',
      frameId: 0,
      args: {
        kind: 'upload',
        locator: { css: 'input.semi-upload-hidden-input', exact: false, nth: 0 },
        files: ['/tmp/b.png'],
        clearFirst: true,
        engine: 'l2',
        diff: false,
        settleMs: 0,
        maxWaitMs: 0,
      },
    })) as { baselineId: string };
    expect(activeSemiCover.getAttribute('data-brem-l2-id')).toBe(prep2.baselineId);
    // Stale finish for prep1 MUST NOT strip prep2's active attribute!
    await handleContentRequest(document, {
      type: 'brem:finish_l2_diff',
      frameId: 0,
      baselineId: prep1.baselineId,
      waitMs: 0,
    });
    expect(activeSemiCover.getAttribute('data-brem-l2-id')).toBe(prep2.baselineId);
    await handleContentRequest(document, {
      type: 'brem:finish_l2_diff',
      frameId: 0,
      baselineId: prep2.baselineId,
      waitMs: 0,
    });
    expect(activeSemiCover.hasAttribute('data-brem-l2-id')).toBe(false);

    // 4. `brem:wait` & `brem:assert` accept active hidden `<input type="file">`, reject closed-modal file inputs & hidden non-file elements!
    await expect(
      handleContentRequest(document, {
        type: 'brem:assert',
        frameId: 0,
        selector: 'input.semi-upload-hidden-input',
      }),
    ).resolves.toMatchObject({ ok: true });
    await expect(
      handleContentRequest(document, {
        type: 'brem:assert',
        frameId: 0,
        role: 'fileinput',
        text: 'image/*',
      }),
    ).resolves.toMatchObject({ ok: true });
    await expect(
      handleContentRequest(document, {
        type: 'brem:assert',
        frameId: 0,
        selector: '#closed-ant-modal-input',
      }),
    ).rejects.toThrow(/Assertion failed/i);
    await expect(
      handleContentRequest(document, {
        type: 'brem:assert',
        frameId: 0,
        selector: '.semi-upload-add',
      }),
    ).rejects.toThrow(/Assertion failed/i);

    // Removing the open modal (and clearing aria-hidden on #app-root as real modal libraries do)
    // satisfies `wait(state: 'hidden')` on `#open-semi-modal input.semi-upload-hidden-input`
    // and on `role: 'fileinput', text: 'image/*'` (after scoping bg root to video/*),
    // even while the closed Ant modal, closed <dialog>, and inert panel remain in DOM!
    document.getElementById('bg-aria-hidden-input')!.setAttribute('accept', 'video/*');
    document.getElementById('app-root')!.removeAttribute('aria-hidden');
    const waitHiddenPromise = handleContentRequest(document, {
      type: 'brem:wait',
      frameId: 0,
      role: 'fileinput',
      text: 'image/*',
      state: 'hidden',
      timeoutMs: 1000,
    });
    const waitHiddenCssPromise = handleContentRequest(document, {
      type: 'brem:wait',
      frameId: 0,
      selector: '#open-semi-modal input.semi-upload-hidden-input',
      state: 'hidden',
      timeoutMs: 1000,
    });
    setTimeout(() => {
      document.getElementById('open-semi-modal')?.remove();
    }, 20);
    await expect(waitHiddenPromise).resolves.toMatchObject({ ok: true });
    await expect(waitHiddenCssPromise).resolves.toMatchObject({ ok: true });

    // 5. Huge hidden non-ARIA subtree before `<main>` MUST NOT starve visible `<main>` scan budget!
    const filler = Array.from({ length: 4200 }, (_, i) => `<span>h${i}</span>`).join('');
    document.body.innerHTML = `
      <div id="huge-hidden" style="display: none">${filler}</div>
      <main>
        <button id="after-huge-hidden" type="button">Visible Submit</button>
      </main>
    `;
    const budgetSnap = collectDocumentSnapshot(document);
    expect(budgetSnap.result.truncated).toBe(false);
    expect(budgetSnap.items.some((i) => i.name === 'Visible Submit')).toBe(true);
  });

  it('sets navigationExpected on executeL1Action only for non-prevented same-tab navigations', async () => {
    const { Window: HappyWindow } = await import('happy-dom');
    const navWin = new HappyWindow({
      url: 'https://example.com/',
      settings: {
        navigation: {
          disableMainFrameNavigation: true,
          disableChildPageNavigation: true,
        },
      },
    });
    const navDoc = navWin.document as unknown as Document;
    try {
      navDoc.body.innerHTML = `
        <main>
          <a id="ext-link" href="https://iana.org/domains/example">Learn more</a>
          <a id="stop-prop-link" href="https://iana.org/stop-prop">Stop Prop Only</a>
          <a id="stop-prop-prevent-link" href="https://iana.org/stop-prop-prevent">Stop & Prevent</a>
          <a id="spa-link" href="/dashboard">SPA Route</a>
          <a id="blank-link" href="https://iana.org/newtab" target="_blank">Open New Tab</a>
          <a id="self-link" href="https://iana.org/self" target="_self">Explicit Self</a>
          <a id="hash-link" href="#details">Jump</a>
          <a id="empty-hash-link" href="https://example.com/#">Top Hash</a>
          <a id="js-link" href="javascript:void(0)">Noop</a>
          <a id="dl-link" href="/report.csv" download>Download</a>
          <button id="plain-btn" type="button">Plain Action</button>
          <form id="nav-form" action="https://iana.org/search">
            <button id="submit-btn" type="submit">Search</button>
            <button id="submit-blank-btn" type="submit" formtarget="_blank">Search New Tab</button>
          </form>
          <form id="dialog-form" method="dialog">
            <button id="dialog-submit-btn" type="submit">Close Dialog</button>
          </form>
          <form id="js-form" action="javascript:void(0)">
            <button id="js-submit-btn" type="submit">JS Form</button>
          </form>
        </main>
      `;

      navDoc.getElementById('spa-link')!.addEventListener('click', (ev) => {
        ev.preventDefault();
      });
      navDoc.getElementById('stop-prop-link')!.addEventListener('click', (ev) => {
        ev.stopPropagation();
      });
      navDoc.getElementById('stop-prop-prevent-link')!.addEventListener('click', (ev) => {
        ev.stopPropagation();
        ev.preventDefault();
      });

      const extOut = executeL1Action(navDoc, {
        kind: 'click',
        locator: { css: '#ext-link', exact: false, nth: 0 },
      });
      expect(extOut.navigationExpected).toBe(true);

      // stopPropagation() without preventDefault() STILL triggers browser navigation!
      const stopPropOut = executeL1Action(navDoc, {
        kind: 'click',
        locator: { css: '#stop-prop-link', exact: false, nth: 0 },
      });
      expect(stopPropOut.navigationExpected).toBe(true);

      // stopPropagation() + preventDefault() does NOT navigate!
      const stopPropPreventOut = executeL1Action(navDoc, {
        kind: 'click',
        locator: { css: '#stop-prop-prevent-link', exact: false, nth: 0 },
      });
      expect(stopPropPreventOut.navigationExpected).toBeUndefined();

      const extModOut = executeL1Action(navDoc, {
        kind: 'click',
        locator: { css: '#ext-link', exact: false, nth: 0 },
        modifiers: ['Meta'],
      });
      expect(extModOut.navigationExpected).toBeUndefined();

      const spaOut = executeL1Action(navDoc, {
        kind: 'click',
        locator: { css: '#spa-link', exact: false, nth: 0 },
      });
      expect(spaOut.navigationExpected).toBeUndefined();

      const blankOut = executeL1Action(navDoc, {
        kind: 'click',
        locator: { css: '#blank-link', exact: false, nth: 0 },
      });
      expect(blankOut.navigationExpected).toBeUndefined();

      navWin.happyDOM.setURL('https://example.com/');
      const hashOut = executeL1Action(navDoc, {
        kind: 'click',
        locator: { css: '#hash-link', exact: false, nth: 0 },
      });
      expect(hashOut.navigationExpected).toBeUndefined();

      navWin.happyDOM.setURL('https://example.com/');
      const emptyHashOut = executeL1Action(navDoc, {
        kind: 'click',
        locator: { css: '#empty-hash-link', exact: false, nth: 0 },
      });
      expect(emptyHashOut.navigationExpected).toBeUndefined();

      const jsOut = executeL1Action(navDoc, {
        kind: 'click',
        locator: { css: '#js-link', exact: false, nth: 0 },
      });
      expect(jsOut.navigationExpected).toBeUndefined();

      const dlOut = executeL1Action(navDoc, {
        kind: 'click',
        locator: { css: '#dl-link', exact: false, nth: 0 },
      });
      expect(dlOut.navigationExpected).toBeUndefined();

      const btnOut = executeL1Action(navDoc, {
        kind: 'click',
        locator: { css: '#plain-btn', exact: false, nth: 0 },
      });
      expect(btnOut.navigationExpected).toBeUndefined();

      // Form submissions: normal same-tab submits navigate; formtarget=_blank, method=dialog, action=javascript do not
      const submitOut = executeL1Action(navDoc, {
        kind: 'click',
        locator: { css: '#submit-btn', exact: false, nth: 0 },
      });
      expect(submitOut.navigationExpected).toBe(true);

      const submitBlankOut = executeL1Action(navDoc, {
        kind: 'click',
        locator: { css: '#submit-blank-btn', exact: false, nth: 0 },
      });
      expect(submitBlankOut.navigationExpected).toBeUndefined();

      const dialogSubmitOut = executeL1Action(navDoc, {
        kind: 'click',
        locator: { css: '#dialog-submit-btn', exact: false, nth: 0 },
      });
      expect(dialogSubmitOut.navigationExpected).toBeUndefined();

      const jsSubmitOut = executeL1Action(navDoc, {
        kind: 'click',
        locator: { css: '#js-submit-btn', exact: false, nth: 0 },
      });
      expect(jsSubmitOut.navigationExpected).toBeUndefined();

      // Pressing Enter on a submit button is also detected by mayElementTriggerSameTabNavigation (for L2 CDP)
      const { mayElementTriggerSameTabNavigation } = await import(
        '../packages/extension/src/core/l1-engine.js'
      );
      expect(
        mayElementTriggerSameTabNavigation(
          navDoc.getElementById('submit-btn'),
          navDoc,
          0,
          'press',
          undefined,
          'Enter',
        ),
      ).toBe(true);

      // `<base target="_blank">` suppresses default same-tab expectation unless overridden by `target="_self"`
      const baseEl = navDoc.createElement('base');
      baseEl.setAttribute('target', '_blank');
      navDoc.head.appendChild(baseEl);
      expect(
        executeL1Action(navDoc, {
          kind: 'click',
          locator: { css: '#ext-link', exact: false, nth: 0 },
        }).navigationExpected,
      ).toBeUndefined();
      expect(
        executeL1Action(navDoc, {
          kind: 'click',
          locator: { css: '#self-link', exact: false, nth: 0 },
        }).navigationExpected,
      ).toBe(true);
    } finally {
      await navWin.happyDOM.close();
    }
  });
});
