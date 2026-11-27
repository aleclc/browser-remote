import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { WebSocket as WsNode } from 'ws';
import { Window } from 'happy-dom';
import { createHubServer, type HubServerInstance } from '@browser-remote/hub';
import { HubClient, isSocketReachable } from '@browser-remote/cli';
import { ExtensionBackgroundCoordinator } from '../packages/extension/src/core/coordinator.js';
import {
  handleContentRequest,
  installFrameOffsetBridge,
  type ContentScriptRequest,
} from '../packages/extension/src/core/content-handler.js';
import { mountConsolePanel } from '../packages/extension/src/ui/panel-app.js';

describe('ExtensionBackgroundCoordinator (Multi-Frame, Tab Group/Mute, L2 CDP & Cold Daemon Spawn)', () => {
  let tempHome: string;
  let hub: HubServerInstance;
  let origWebSocket: typeof globalThis.WebSocket;
  let topWin: Window;
  let subFrameWin: Window;

  beforeEach(async () => {
    tempHome = mkdtempSync(join(tmpdir(), 'brem-coord-test-'));
    hub = createHubServer({ homeDir: tempHome, port: 0 });
    await hub.start();

    origWebSocket = globalThis.WebSocket;
    // Wrap ws so browser extension Origin header is sent like real Chrome / Chromium
    class ExtWebSocket extends WsNode {
      constructor(address: string | URL) {
        super(address, { origin: 'chrome-extension://coordtestext1234' });
      }
    }
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    globalThis.WebSocket = ExtWebSocket as any;

    topWin = new Window({ url: 'https://checkout.example.com/pay' });
    topWin.document.title = 'Checkout';
    topWin.document.body.innerHTML = `<main><button id="top-btn">Apply Coupon</button></main>`;

    subFrameWin = new Window({ url: 'https://js.stripe.example/card-frame' });
    subFrameWin.document.body.innerHTML = `<button id="iframe-pay">Authorize Card</button>`;
  });

  afterEach(async () => {
    globalThis.WebSocket = origWebSocket;
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    delete (globalThis as any).chrome;
    await topWin.happyDOM.close();
    await subFrameWin.happyDOM.close();
    await hub.stop();
    rmSync(tempHome, { recursive: true, force: true });
  });

  it('handles multi-frame @f2:e1 routing, background auto-mute/grouping, dynamic script injection, and L2 CDP + Kill Switch', async () => {
    const stripeFrameEl = topWin.document.createElement('iframe');
    topWin.document.body.appendChild(stripeFrameEl);

    const storageData: Record<string, unknown> = {
      brem_settings_v1: {
        profileId: 'Profile-coord1',
        label: 'coord-chrome',
        pairingToken: 'tok_coord',
        hubHost: '127.0.0.1',
        hubPort: hub.port,
        blocklist: ['*.1password.com'],
        autoMuteBackground: true,
        enableTabGrouping: true,
      },
    };

    const tabs = [
      {
        id: 10,
        windowId: 1,
        index: 0,
        title: 'Checkout',
        url: 'https://checkout.example.com/pay',
        active: true,
        status: 'complete',
        mutedInfo: { muted: false },
        groupId: -1,
      },
      {
        id: 20,
        windowId: 1,
        index: 1,
        title: 'Background Dashboard',
        url: 'https://checkout.example.com/bg',
        active: false,
        status: 'complete',
        mutedInfo: { muted: false },
        groupId: -1,
      },
    ];

    let contentScriptInjectedOnTab10 = false;
    let iframeClicked = false;
    subFrameWin.document.getElementById('iframe-pay')!.addEventListener('click', () => {
      iframeClicked = true;
    });

    const cdpCalls: Array<{ tabId: number; method: string; params: unknown }> = [];
    const attachedDebuggerTabs = new Set<number>();
    const groupUpdates: Array<{ groupId: number; props: unknown }> = [];
    const tabGroupsList: Array<{ id: number; windowId: number; title?: string; color?: string; collapsed?: boolean }> = [];
    let tabsGroupCalls = 0;
    let badgeText = '';
    let uiMessageListener:
      | ((msg: unknown, sender: unknown, sendResponse: (res: unknown) => void) => boolean)
      | null = null;
    let onBeforeRequestListener: ((details: Record<string, unknown>) => void) | null = null;
    let onCompletedListener: ((details: Record<string, unknown>) => void) | null = null;

    const sendUiMsg = (msg: Record<string, unknown>) =>
      new Promise<Record<string, unknown>>((resolve) => {
        uiMessageListener!(msg, {}, (res) => resolve(res as Record<string, unknown>));
      });

    // Mock Chrome MV3 Extension APIs
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    (globalThis as any).chrome = {
      action: {
        setBadgeText: async ({ text }: { text: string }) => {
          badgeText = text;
        },
        setBadgeBackgroundColor: async () => undefined,
      },
      runtime: {
        getURL: () => 'chrome-extension://coordtestext1234/',
        onMessage: {
          addListener: (fn: typeof uiMessageListener) => {
            uiMessageListener = fn;
          },
        },
        sendMessage: async () => undefined,
      },
      alarms: {
        create: () => undefined,
        onAlarm: { addListener: () => undefined },
      },
      permissions: {
        contains: async () => true,
      },
      storage: {
        local: {
          get: async (k: string) => ({ [k]: storageData[k] }),
          set: async (patch: Record<string, unknown>) => Object.assign(storageData, patch),
        },
      },
      webRequest: {
        onBeforeRequest: {
          addListener: (fn: (d: Record<string, unknown>) => void) => {
            onBeforeRequestListener = fn;
          },
        },
        onCompleted: {
          addListener: (fn: (d: Record<string, unknown>) => void) => {
            onCompletedListener = fn;
          },
        },
        onErrorOccurred: { addListener: () => undefined },
      },
      tabGroups: {
        query: async () => [...tabGroupsList],
        update: async (
          groupId: number,
          props: { title?: string; color?: string; collapsed?: boolean },
        ) => {
          groupUpdates.push({ groupId, props });
          const existing = tabGroupsList.find((g) => g.id === groupId);
          if (existing) {
            Object.assign(existing, props);
          } else {
            tabGroupsList.push({ id: groupId, windowId: 1, ...props });
          }
          return { id: groupId };
        },
      },
      tabs: {
        onCreated: { addListener: () => undefined },
        onUpdated: { addListener: () => undefined, removeListener: () => undefined },
        onActivated: { addListener: () => undefined },
        onRemoved: { addListener: () => undefined },
        query: async (q: { active?: boolean }) =>
          q?.active ? tabs.filter((t) => t.active) : [...tabs],
        get: async (id: number) => tabs.find((t) => t.id === id),
        create: async ({ url, active }: { url: string; active: boolean }) => {
          const created = {
            id: 30,
            windowId: 1,
            index: tabs.length,
            title: 'New AI Tab',
            url,
            active,
            status: 'complete',
            mutedInfo: { muted: false },
            groupId: -1,
          };
          tabs.push(created);
          return created;
        },
        update: async (id: number, patch: { muted?: boolean; active?: boolean; url?: string }) => {
          const t = tabs.find((x) => x.id === id)!;
          if (patch.muted !== undefined) t.mutedInfo = { muted: patch.muted };
          if (patch.active !== undefined) t.active = patch.active;
          if (patch.url !== undefined) t.url = patch.url;
          return t;
        },
        group: async ({ tabIds }: { tabIds: number[] }) => {
          tabsGroupCalls++;
          for (const id of tabIds) {
            const t = tabs.find((x) => x.id === id);
            if (t) t.groupId = 77;
          }
          return 77;
        },
        ungroup: async (tabIds: number[]) => {
          for (const id of tabIds) {
            const t = tabs.find((x) => x.id === id);
            if (t) t.groupId = -1;
          }
        },
        sendMessage: async (tabId: number, req: ContentScriptRequest, opts?: { frameId?: number }) => {
          if (tabId === 10 && !contentScriptInjectedOnTab10) {
            throw new Error('Could not establish connection. Receiving end does not exist.');
          }
          const doc = (opts?.frameId === 2 ? subFrameWin.document : topWin.document) as unknown as Document;
          return handleContentRequest(doc, req);
        },
      },
      scripting: {
        executeScript: async (opts: { files?: string[]; func?: () => unknown }) => {
          if (opts.files?.includes('content-scripts/content.js')) {
            contentScriptInjectedOnTab10 = true;
            return [];
          }
          // Return top frame (0) + cross-origin iframe (2)
          return [
            { frameId: 0, result: 'https://checkout.example.com/pay' },
            { frameId: 2, result: 'https://js.stripe.example/card-frame' },
          ];
        },
      },
      debugger: {
        onDetach: { addListener: () => undefined },
        attach: async ({ tabId }: { tabId: number }) => {
          attachedDebuggerTabs.add(tabId);
        },
        detach: async ({ tabId }: { tabId: number }) => {
          attachedDebuggerTabs.delete(tabId);
        },
        sendCommand: async ({ tabId }: { tabId: number }, method: string, params: unknown) => {
          cdpCalls.push({ tabId, method, params });
          if (method === 'Page.captureScreenshot') {
            return { data: Buffer.from('silent-bg-webp').toString('base64') };
          }
          return {};
        },
      },
    };

    const coordinator = new ExtensionBackgroundCoordinator();
    await coordinator.init();
    await new Promise((r) => setTimeout(r, 80));

    // Security check: Hub `browsers({ action: 'pair' })` MUST NOT unilaterally authorize without browser UI click!
    const pairReq = (await hub.callTool('browsers', {
      action: 'pair',
      browser: 'Profile_coord1',
    })) as { ok: boolean; pendingApproval: boolean };
    expect(pairReq.ok).toBe(false);
    expect(pairReq.pendingApproval).toBe(true);
    await new Promise((r) => setTimeout(r, 40));
    expect(badgeText).toBe('PAIR');
    await expect(hub.callTool('snapshot', { tabId: 10 })).rejects.toThrow(/not yet paired/i);

    // User clicks "Approve & Pair Profile" in BrowserRemote extension UI -> authorizes & clears badge!
    const uiApproved = await sendUiMsg({ type: 'ui:pair_approve' });
    expect((uiApproved.state as { authorized: boolean }).authorized).toBe(true);
    expect(badgeText).toBe('');

    // 1. Snapshot automatically injects missing content script on pre-existing Tab 10 AND stitches @f2:e1!
    const snap = (await hub.callTool('snapshot', { tabId: 10 })) as {
      tree: string;
      refsCount: number;
    };
    expect(contentScriptInjectedOnTab10).toBe(true);
    expect(snap.tree).toContain('"Apply Coupon"');
    expect(snap.tree).toContain('@f2:e1 button "Authorize Card"');

    // 2. Act with cross-frame ref `@f2:e1` routes directly to frameId=2!
    await hub.callTool('act', { tabId: 10, kind: 'click', ref: '@f2:e1' });
    expect(iframeClicked).toBe(true);

    // 3. `tab:new` creates background tab (active=false), auto-mutes it, groups into orange BrowserRemote group,
    //    AND becomes the default AI target tab when `tabId` is omitted (never hijacking foreground Tab 10)!
    const newTabRes = (await hub.callTool('tab', {
      action: 'new',
      url: 'https://checkout.example.com/order',
    })) as { tabId: number; active: boolean; snapshot?: { tree: string } };
    expect(newTabRes.tabId).toBe(30);
    expect(newTabRes.active).toBe(false);
    expect(newTabRes.snapshot?.tree).toContain('"Apply Coupon"');
    expect(tabs.find((t) => t.id === 30)?.mutedInfo.muted).toBe(true);
    expect(groupUpdates.length).toBeGreaterThan(0);

    const groupCallsBefore = tabsGroupCalls;
    const groupUpdatesBefore = groupUpdates.length;
    const implicitSnap = (await hub.callTool('snapshot', {})) as { tabId: number };
    expect(implicitSnap.tabId).toBe(30);
    expect(tabs.find((t) => t.id === 10)?.active).toBe(true);
    // Tab 30 is already in the non-collapsed orange BrowserRemote group -> skip redundant tabs.group / tabGroups.update IPC!
    expect(tabsGroupCalls).toBe(groupCallsBefore);
    expect(groupUpdates.length).toBe(groupUpdatesBefore);

    // 4. Active XHR request Auto-Diff: click kicks off an 80ms XHR (> 25ms initial window) that renders a banner!
    topWin.document.getElementById('top-btn')!.addEventListener('click', () => {
      onBeforeRequestListener?.({
        requestId: 'xhr-coupon-1',
        tabId: 10,
        timeStamp: performance.now(),
        type: 'xmlhttprequest',
      });
      setTimeout(() => {
        const promo = topWin.document.createElement('button');
        promo.textContent = 'Discount Applied $10';
        topWin.document.querySelector('main')!.appendChild(promo);
        onCompletedListener?.({
          requestId: 'xhr-coupon-1',
          tabId: 10,
          timeStamp: performance.now(),
          method: 'POST',
          url: 'https://checkout.example.com/api/coupon',
          type: 'xmlhttprequest',
          statusCode: 200,
        });
      }, 75);
    });
    const xhrActRes = (await hub.callTool('act', {
      tabId: 10,
      kind: 'click',
      ref: '@e1',
      maxWaitMs: 350,
    })) as { diff?: { summary: string } };
    expect(xhrActRes.diff?.summary).toContain('Discount Applied $10');

    // 5. L2 CDP on-demand upgrade: click with `engine: 'l2'` & silent screenshot of inactive background Tab 20!
    const l2Act = (await hub.callTool('act', {
      tabId: 10,
      kind: 'click',
      ref: '@e1',
      engine: 'l2',
    })) as { engineUsed: string };
    expect(l2Act.engineUsed).toBe('l2');
    expect(cdpCalls.some((c) => c.method === 'Input.dispatchMouseEvent')).toBe(true);

    const bgShot = (await hub.callTool('inspect', {
      tabId: 20,
      kind: 'screenshot',
    })) as { engineUsed: string; base64: string };
    expect(bgShot.engineUsed).toBe('l2');
    expect(attachedDebuggerTabs.has(20)).toBe(true);

    // 6. Emergency Kill Switch immediately detaches all L2 CDP sessions and ungroups AI tabs!
    await coordinator.triggerKillSwitch('Test Emergency Stop');
    expect(attachedDebuggerTabs.size).toBe(0);
    expect(tabs.find((t) => t.id === 30)?.groupId).toBe(-1);

    await coordinator.dispose();
  });

  it('handles scrolled cross-origin iframe L2 coordinates, navigation port-close races, non-groupable Chrome window safety, CSP L2 fallback & flow redirect blocklist', async () => {
    // Wire parent <-> cross-origin subframe postMessage coordinate bridge with parent offset (200, 450)
    installFrameOffsetBridge(topWin as unknown as Window);
    installFrameOffsetBridge(subFrameWin as unknown as Window);

    const iframeEl = topWin.document.createElement('iframe');
    Object.defineProperty(iframeEl, 'contentWindow', {
      value: subFrameWin,
      configurable: true,
    });
    iframeEl.getBoundingClientRect = () =>
      ({ left: 200, top: 450, width: 300, height: 100, right: 500, bottom: 550, x: 200, y: 450, toJSON: () => ({}) }) as DOMRect;
    topWin.document.body.appendChild(iframeEl);

    Object.defineProperty(subFrameWin, 'parent', {
      value: {
        postMessage: (data: unknown) => {
          const ev = new topWin.MessageEvent('message', {
            data,
            source: subFrameWin as unknown as Window,
          });
          topWin.dispatchEvent(ev);
        },
      },
      configurable: true,
    });

    const iframeBtn = subFrameWin.document.getElementById('iframe-pay')!;
    iframeBtn.getBoundingClientRect = () =>
      ({ left: 50, top: 10, width: 20, height: 20, right: 70, bottom: 30, x: 50, y: 10, toJSON: () => ({}) }) as DOMRect;

    let untrustedHoverFiredOnIframeBtn = false;
    iframeBtn.addEventListener('mouseover', () => {
      untrustedHoverFiredOnIframeBtn = true;
    });

    // Two file inputs without IDs on topWin to verify exact L2 selector targeting
    const file1 = topWin.document.createElement('input');
    file1.setAttribute('type', 'file');
    const file2 = topWin.document.createElement('input');
    file2.setAttribute('type', 'file');
    topWin.document.querySelector('main')!.append(file1, file2);

    const storageData: Record<string, unknown> = {
      brem_settings_v1: {
        profileId: 'Profile-edge2',
        label: 'edge-cases',
        pairingToken: 'tok_edge2',
        paired: false,
        hubHost: '127.0.0.1',
        hubPort: hub.port,
        blocklist: ['*.1password.com'],
        autoMuteBackground: true,
        enableTabGrouping: true,
      },
    };

    const tabs = [
      {
        id: 10,
        windowId: 1,
        index: 0,
        title: 'Checkout',
        url: 'https://checkout.example.com/pay',
        active: true,
        status: 'complete',
        mutedInfo: { muted: false },
      },
    ];

    let uiListener:
      | ((msg: unknown, sender: unknown, sendResponse: (res: unknown) => void) => boolean)
      | null = null;
    let simulatePortClosedOnNextClick = false;
    let simulateRedirectToBlockedInFlow = false;
    let simulateCspBlockedEval = false;
    const cdpCalls: Array<{ method: string; params: Record<string, unknown> }> = [];

    // Mock Chrome popup/app window where tabs.group throws -> must degrade gracefully without throwing or mutating document.title!
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    (globalThis as any).chrome = {
      runtime: {
        getURL: () => 'chrome-extension://coordtestext1234/',
        onMessage: {
          addListener: (fn: typeof uiListener) => {
            uiListener = fn;
          },
        },
        sendMessage: async () => undefined,
      },
      alarms: { create: () => undefined, onAlarm: { addListener: () => undefined } },
      permissions: { contains: async () => true },
      storage: {
        local: {
          get: async (k: string) => ({ [k]: storageData[k] }),
          set: async (patch: Record<string, unknown>) => Object.assign(storageData, patch),
        },
      },
      webRequest: {
        onBeforeRequest: { addListener: () => undefined },
        onCompleted: { addListener: () => undefined },
        onErrorOccurred: { addListener: () => undefined },
      },
      tabs: {
        onCreated: { addListener: () => undefined },
        onUpdated: { addListener: () => undefined, removeListener: () => undefined },
        onActivated: { addListener: () => undefined },
        onRemoved: { addListener: () => undefined },
        query: async () => [...tabs],
        get: async (id: number) => tabs.find((t) => t.id === id),
        update: async (id: number, patch: { url?: string; muted?: boolean }) => {
          const t = tabs.find((x) => x.id === id)!;
          if (patch.url) t.url = patch.url;
          if (patch.muted !== undefined) t.mutedInfo = { muted: patch.muted };
          return t;
        },
        // Simulate Chrome popup/app window where tab grouping is disallowed
        group: async () => {
          throw new Error('Tabs cannot be grouped right now');
        },
        sendMessage: async (_tabId: number, req: ContentScriptRequest, opts?: { frameId?: number }) => {
          if (req.type === 'brem:act_l1' && simulatePortClosedOnNextClick) {
            simulatePortClosedOnNextClick = false;
            tabs[0]!.url = 'https://checkout.example.com/receipt';
            tabs[0]!.title = 'Order Receipt';
            topWin.happyDOM.setURL('https://checkout.example.com/receipt');
            topWin.document.title = 'Order Receipt';
            throw new Error('The message port closed before a response was received.');
          }
          if (req.type === 'brem:act_l1' && simulateRedirectToBlockedInFlow) {
            simulateRedirectToBlockedInFlow = false;
            tabs[0]!.url = 'https://my.1password.com/vault';
          }
          const doc = (opts?.frameId === 2 ? subFrameWin.document : topWin.document) as unknown as Document;
          return handleContentRequest(doc, req);
        },
      },
      scripting: {
        executeScript: async (opts: { func?: (...args: unknown[]) => unknown; args?: unknown[]; world?: string }) => {
          if (opts.world === 'MAIN' && simulateCspBlockedEval) {
            throw new Error(
              "EvalError: Refused to evaluate a string as JavaScript because 'unsafe-eval' is not an allowed source of script in the following Content Security Policy directive",
            );
          }
          if (opts.func) {
            const fnStr = opts.func.toString();
            if (fnStr.includes('window.location.href')) {
              return [
                { frameId: 0, result: tabs[0]!.url },
                { frameId: 2, result: 'https://js.stripe.example/card-frame' },
              ];
            }
          }
          return [{ frameId: 0, result: null }];
        },
      },
      debugger: {
        onDetach: { addListener: () => undefined },
        attach: async () => undefined,
        detach: async () => undefined,
        sendCommand: async (_target: unknown, method: string, params: Record<string, unknown>) => {
          cdpCalls.push({ method, params });
          if (method === 'DOM.getDocument') return { root: { nodeId: 1 } };
          if (method === 'DOM.querySelector') {
            const sel = String(params.selector || '');
            const matched = topWin.document.querySelector(sel);
            return { nodeId: matched === file2 ? 222 : matched === file1 ? 111 : 0 };
          }
          if (method === 'Runtime.evaluate') {
            return { result: { value: 'evaluated-via-cdp-bypassing-csp' } };
          }
          return {};
        },
      },
    };

    const coordinator = new ExtensionBackgroundCoordinator();
    await coordinator.init();
    await new Promise((r) => setTimeout(r, 60));

    // Approve pairing via UI
    await new Promise<void>((resolve) => {
      uiListener!({ type: 'ui:pair_approve' }, {}, () => resolve());
    });

    // 1. Snapshot succeeds cleanly even when tabs.group rejects (never throws or mutates document.title)!
    const snap = (await hub.callTool('snapshot', { tabId: 10 })) as { tree: string };
    expect(topWin.document.title).toBe('Checkout');
    expect(snap.tree).toContain('@f2:e1 button "Authorize Card"');

    // 2. Scrolled cross-origin iframe L2 click adds parent iframe offset (200, 450) + inner button center (60, 20) = (260, 470)!
    await hub.callTool('act', {
      tabId: 10,
      kind: 'click',
      ref: '@f2:e1',
      engine: 'l2',
    });
    expect(untrustedHoverFiredOnIframeBtn).toBe(false);
    const mousePressed = cdpCalls.find(
      (c) => c.method === 'Input.dispatchMouseEvent' && c.params.type === 'mousePressed',
    );
    expect(mousePressed?.params).toMatchObject({ x: 260, y: 470 });

    // 3. Exact L2 upload targeting on 2nd <input type="file"> without ID!
    const tmpUpload = join(tempHome, 'doc.pdf');
    const { writeFileSync } = await import('node:fs');
    writeFileSync(tmpUpload, 'pdf-bytes');
    await hub.callTool('act', {
      tabId: 10,
      kind: 'upload',
      ref: '@e3',
      files: [tmpUpload],
      engine: 'l2',
    });
    const setFilesCall = cdpCalls.find((c) => c.method === 'DOM.setFileInputFiles');
    expect(setFilesCall?.params.nodeId).toBe(222);

    // 4. Navigation mid-click closing content-script message port recovers cleanly instead of throwing!
    simulatePortClosedOnNextClick = true;
    const navClickRes = (await hub.callTool('act', {
      tabId: 10,
      kind: 'click',
      ref: '@e1',
    })) as { ok: boolean; url: string; diff?: { urlChanged: boolean } };
    expect(navClickRes.ok).toBe(true);
    expect(navClickRes.url).toBe('https://checkout.example.com/receipt');
    expect(navClickRes.diff?.urlChanged).toBe(true);

    // 5. Strict CSP `EvalError` automatically falls back to L2 CDP when engine='auto'!
    simulateCspBlockedEval = true;
    const cspEvalRes = (await hub.callTool('eval', {
      tabId: 10,
      expression: 'window.secretCspValue',
    })) as { ok: boolean; engineUsed: string; value: string };
    expect(cspEvalRes.ok).toBe(true);
    expect(cspEvalRes.engineUsed).toBe('l2');
    expect(cspEvalRes.value).toBe('evaluated-via-cdp-bypassing-csp');
    simulateCspBlockedEval = false;

    // 6. Mid-flow redirect to sensitive blocklist domain (`*.1password.com`) blocks subsequent `eval` step!
    simulateRedirectToBlockedInFlow = true;
    const blockedFlow = (await hub.callTool('flow', {
      tabId: 10,
      steps: [
        { op: 'act', kind: 'click', locator: { role: 'button' } },
        { op: 'eval', expression: 'document.cookie' },
      ],
    })) as { ok: boolean; error: string };
    expect(blockedFlow.ok).toBe(false);
    expect(blockedFlow.error).toMatch(/blocklist/i);

    // 7. Kill Switch cleans up cleanly without altering page title!
    tabs[0]!.url = 'https://checkout.example.com/receipt';
    topWin.document.title = 'Order Receipt';
    await coordinator.triggerKillSwitch('Cleanup test');
    expect(topWin.document.title).toBe('Order Receipt');

    await coordinator.dispose();
  });

  it('auto-spawns Singleton Hub daemon from cold start and shuts it down cleanly', async () => {
    const coldHome = mkdtempSync(join(tmpdir(), 'brem-cold-spawn-'));
    const prevPort = process.env.BROWSER_REMOTE_PORT;
    process.env.BROWSER_REMOTE_PORT = '0';

    const client = new HubClient({ homeDir: coldHome, autoStart: true });
    try {
      const status = await client.status();
      expect(status.ok).toBe(true);

      const hubInfo = status.hub as { socketPath: string; port: number };
      expect(hubInfo.port).toBeGreaterThan(0);
      expect(await isSocketReachable(hubInfo.socketPath)).toBe(true);

      await client.shutdownHub();
      await new Promise((r) => setTimeout(r, 150));
      expect(await isSocketReachable(hubInfo.socketPath)).toBe(false);
    } finally {
      client.close();
      if (prevPort === undefined) delete process.env.BROWSER_REMOTE_PORT;
      else process.env.BROWSER_REMOTE_PORT = prevPort;
      rmSync(coldHome, { recursive: true, force: true });
    }
  });

  it('verifies MV3 cold-wake listener sync registration, slow-nav race protection, tab:new load/redirect/snapshot, iframe-free IPC skip, flow snapshot/urlContains, and L2 focus/buttons/drag', async () => {
    // Start with an iframe-free topWin!
    topWin.document.body.innerHTML = `
      <main>
        <h1>Kanban Board</h1>
        <div id="src-card" role="button" tabindex="0">Card Alpha</div>
        <div id="dst-col" role="listbox" tabindex="0" aria-label="In Progress">Drop Target</div>
      </main>
    `;
    const srcCard = topWin.document.getElementById('src-card')!;
    const dstCol = topWin.document.getElementById('dst-col')!;
    srcCard.getBoundingClientRect = () =>
      ({ left: 40, top: 80, right: 140, bottom: 120, width: 100, height: 40, x: 40, y: 80, toJSON: () => ({}) }) as DOMRect;
    dstCol.getBoundingClientRect = () =>
      ({ left: 240, top: 180, right: 360, bottom: 260, width: 120, height: 80, x: 240, y: 180, toJSON: () => ({}) }) as DOMRect;

    const storageData: Record<string, unknown> = {
      brem_settings_v1: {
        profileId: 'Profile-coldwake',
        label: 'coldwake-chrome',
        pairingToken: 'tok_coldwake',
        paired: false,
        hubHost: '127.0.0.1',
        hubPort: hub.port,
        blocklist: ['*.1password.com'],
        autoMuteBackground: true,
        enableTabGrouping: true,
      },
    };

    const tabs: Array<{
      id: number;
      windowId: number;
      index: number;
      title: string;
      url: string;
      active: boolean;
      status: 'loading' | 'complete';
      mutedInfo: { muted: boolean };
    }> = [
      {
        id: 10,
        windowId: 1,
        index: 0,
        title: 'Kanban Board',
        url: 'https://board.example.com/sprint-1',
        active: true,
        status: 'complete',
        mutedInfo: { muted: false },
      },
    ];

    let alarmListener: ((alarm: { name: string }) => void) | null = null;
    let uiListener:
      | ((msg: unknown, sender: unknown, sendResponse: (res: unknown) => void) => boolean)
      | null = null;
    let webReqListenerInstalled = false;
    const onUpdatedListeners = new Set<
      (tabId: number, info: Record<string, unknown>, tab?: unknown) => void
    >();
    const emitTabUpdated = (tabId: number, info: Record<string, unknown>) => {
      const tab = tabs.find((t) => t.id === tabId);
      for (const fn of [...onUpdatedListeners]) {
        fn(tabId, info, tab);
      }
    };

    let wsConstructCount = 0;
    const BaseExtWs = globalThis.WebSocket;
    class CountingExtWs extends BaseExtWs {
      constructor(url: string | URL) {
        wsConstructCount++;
        super(url as string);
      }
    }
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    globalThis.WebSocket = CountingExtWs as any;

    let allFramesExecuteScriptCalls = 0;
    const cdpLog: Array<{ event: string; method?: string; params?: Record<string, unknown> }> = [];
    let nextTabId = 40;

    // Simulate slow 70ms storage.local.get on cold MV3 Service Worker wakeup
    let storageResolvedOnce = false;
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    (globalThis as any).chrome = {
      runtime: {
        getURL: () => 'chrome-extension://coordtestext1234/',
        onMessage: {
          addListener: (fn: typeof uiListener) => {
            uiListener = fn;
          },
        },
        sendMessage: async () => undefined,
      },
      alarms: {
        create: () => undefined,
        onAlarm: {
          addListener: (fn: typeof alarmListener) => {
            alarmListener = fn;
          },
        },
      },
      permissions: { contains: async () => true },
      storage: {
        local: {
          get: async (k: string) => {
            if (!storageResolvedOnce) {
              await new Promise((r) => setTimeout(r, 70));
              storageResolvedOnce = true;
            }
            return { [k]: storageData[k] };
          },
          set: async (patch: Record<string, unknown>) => Object.assign(storageData, patch),
        },
      },
      webRequest: {
        onBeforeRequest: {
          addListener: () => {
            webReqListenerInstalled = true;
          },
        },
        onCompleted: { addListener: () => undefined },
        onErrorOccurred: { addListener: () => undefined },
      },
      tabs: {
        onCreated: { addListener: () => undefined },
        onUpdated: {
          addListener: (fn: (tabId: number, info: Record<string, unknown>, tab?: unknown) => void) =>
            onUpdatedListeners.add(fn),
          removeListener: (
            fn: (tabId: number, info: Record<string, unknown>, tab?: unknown) => void,
          ) => onUpdatedListeners.delete(fn),
        },
        onActivated: { addListener: () => undefined },
        onRemoved: { addListener: () => undefined },
        query: async () => [...tabs],
        get: async (id: number) => tabs.find((t) => t.id === id),
        create: async ({ url, active }: { url: string; active: boolean }) => {
          const id = nextTabId++;
          if (url === 'about:blank') {
            const blankTab = {
              id,
              windowId: 1,
              index: tabs.length,
              title: '',
              url: 'about:blank',
              active,
              status: 'complete' as const,
              mutedInfo: { muted: false },
            };
            tabs.push(blankTab);
            return blankTab;
          }
          // Real browser behavior: starts at about:blank + status='loading', commits after 180ms
          const pendingTab = {
            id,
            windowId: 1,
            index: tabs.length,
            title: '',
            url: 'about:blank',
            active,
            status: 'loading' as const,
            mutedInfo: { muted: false },
          };
          tabs.push(pendingTab);
          setTimeout(() => {
            const finalDest = url.includes('redirect-to-1p')
              ? 'https://vault.1password.com/signin'
              : url;
            pendingTab.url = finalDest;
            pendingTab.title = 'Loaded Landing';
            pendingTab.status = 'complete';
            emitTabUpdated(id, { status: 'complete', url: finalDest });
          }, 180);
          return pendingTab;
        },
        remove: async (id: number) => {
          const idx = tabs.findIndex((x) => x.id === id);
          if (idx >= 0) tabs.splice(idx, 1);
        },
        update: async (id: number, patch: { url?: string; muted?: boolean; active?: boolean }) => {
          const t = tabs.find((x) => x.id === id)!;
          if (patch.muted !== undefined) t.mutedInfo = { muted: patch.muted };
          if (patch.active !== undefined) t.active = patch.active;
          if (patch.url !== undefined) {
            // Simulate slow TTFB navigation on an ALREADY-'complete' tab:
            // stays status='complete' on OLD url past 120ms (until 190ms!), then 'loading' -> 'complete' at 340ms!
            const targetUrl = patch.url;
            setTimeout(() => {
              t.status = 'loading';
              emitTabUpdated(id, { status: 'loading' });
            }, 190);
            setTimeout(() => {
              t.url = targetUrl;
              t.title = 'Slow Destination Ready';
              topWin.happyDOM.setURL(targetUrl);
              topWin.document.title = 'Slow Destination Ready';
              t.status = 'complete';
              emitTabUpdated(id, { status: 'complete', url: targetUrl });
            }, 340);
          }
          return t;
        },
        sendMessage: async (_tabId: number, req: ContentScriptRequest, opts?: { frameId?: number }) => {
          const doc = (opts?.frameId === 2 ? subFrameWin.document : topWin.document) as unknown as Document;
          return handleContentRequest(doc, req);
        },
      },
      scripting: {
        executeScript: async (opts: { target?: { allFrames?: boolean }; func?: () => unknown }) => {
          if (opts.target?.allFrames && opts.func) {
            allFramesExecuteScriptCalls++;
            return [
              { frameId: 0, result: tabs[0]!.url },
              { frameId: 2, result: 'https://js.stripe.example/card-frame' },
            ];
          }
          return [{ frameId: 0, result: null }];
        },
      },
      debugger: {
        onDetach: { addListener: () => undefined },
        attach: async () => {
          cdpLog.push({ event: 'attach' });
        },
        detach: async () => {
          cdpLog.push({ event: 'detach' });
        },
        sendCommand: async (_target: unknown, method: string, params: Record<string, unknown>) => {
          cdpLog.push({ event: 'cmd', method, params });
          return {};
        },
      },
    };

    const coordinator = new ExtensionBackgroundCoordinator();
    const initPromise = coordinator.init();

    // 1. Cold-Wake check: ALL listeners MUST be registered synchronously BEFORE `await storage.local.get` resolves!
    expect(storageResolvedOnce).toBe(false);
    expect(alarmListener).toBeTypeOf('function');
    expect(uiListener).toBeTypeOf('function');
    expect(webReqListenerInstalled).toBe(true);
    expect(onUpdatedListeners.size).toBeGreaterThan(0);

    // Fire wakeup `onAlarm` AND Popup `ui:pair_approve` WHILE storage is still loading!
    alarmListener!({ name: 'brem-keepalive' });
    const coldPairPromise = new Promise<Record<string, unknown>>((resolve) => {
      const keepOpen = uiListener!({ type: 'ui:pair_approve' }, {}, (res) =>
        resolve(res as Record<string, unknown>),
      );
      expect(keepOpen).toBe(true);
    });

    const [, coldPairRes] = await Promise.all([initPromise, coldPairPromise]);
    expect(coldPairRes.ok).toBe(true);
    expect((coldPairRes.state as { authorized: boolean }).authorized).toBe(true);
    // Deduplication check: concurrent `init()` + `onAlarm` + `ui:pair_approve` opened ONLY 1 WebSocket!
    expect(wsConstructCount).toBe(1);

    // 2. Iframe-free page MUST NOT invoke `scripting.executeScript(allFrames: true)`!
    const noIframeSnap = (await hub.callTool('snapshot', { tabId: 10 })) as {
      tree: string;
      hasChildFrames?: boolean;
    };
    expect(noIframeSnap.hasChildFrames).toBe(false);
    expect(allFramesExecuteScriptCalls).toBe(0);

    // Mounting an iframe inside an open Shadow Root MUST set hasChildFrames=true & aggregate @f2:e1!
    const shadowHost = topWin.document.createElement('div');
    const shadowRoot = shadowHost.attachShadow({ mode: 'open' });
    const shadowFrame = topWin.document.createElement('iframe');
    shadowRoot.appendChild(shadowFrame);
    topWin.document.querySelector('main')!.appendChild(shadowHost);

    const withShadowFrameSnap = (await hub.callTool('snapshot', { tabId: 10 })) as {
      tree: string;
      hasChildFrames?: boolean;
    };
    expect(withShadowFrameSnap.hasChildFrames).toBe(true);
    expect(allFramesExecuteScriptCalls).toBe(1);
    expect(withShadowFrameSnap.tree).toContain('@f2:e1 button "Authorize Card"');

    // Remove shadowHost so remaining checks run on clean iframe-free DOM
    shadowHost.remove();

    // 3. Slow navigation on an already-'complete' tab MUST NOT resolve prematurely at 120ms on old URL!
    const navT0 = performance.now();
    const slowNavRes = (await hub.callTool('navigate', {
      tabId: 10,
      url: 'https://board.example.com/sprint-2?view=active',
    })) as { url: string; title: string; tree: string };
    const navElapsed = performance.now() - navT0;
    expect(navElapsed).toBeGreaterThanOrEqual(300);
    expect(slowNavRes.url).toBe('https://board.example.com/sprint-2?view=active');
    expect(slowNavRes.title).toBe('Slow Destination Ready');

    // 4. `flow` supports `{ op: "snapshot" }` step AND `urlContains` alias in `wait` & `assert`!
    const flowRes = (await hub.callTool('flow', {
      tabId: 10,
      steps: [
        { op: 'wait', urlContains: 'sprint-2' },
        { op: 'snapshot', scope: 'main', query: 'Card Alpha' },
        { op: 'assert', urlContains: 'view=active', text: 'Kanban Board' },
      ],
    })) as {
      ok: boolean;
      completedSteps: number;
      steps: Array<{ op: string; result?: { refsCount?: number; tree?: string } }>;
    };
    expect(flowRes.ok).toBe(true);
    expect(flowRes.completedSteps).toBe(3);
    expect(flowRes.steps[1]?.op).toBe('snapshot');
    expect(flowRes.steps[1]?.result?.refsCount).toBe(1);
    expect(flowRes.steps[1]?.result?.tree).toContain('"Card Alpha"');

    // 5. `tab:new` waits for load + returns initial landmark snapshot; blank tab returns immediately; post-load redirect to blocked domain throws!
    const blankTabRes = (await hub.callTool('tab', { action: 'new' })) as {
      url: string;
      snapshot?: unknown;
    };
    expect(blankTabRes.url).toBe('about:blank');
    expect(blankTabRes.snapshot).toBeUndefined();

    const loadedTabRes = (await hub.callTool('tab', {
      action: 'new',
      url: 'https://board.example.com/welcome',
    })) as { tabId: number; url: string; snapshot?: { tree: string } };
    expect(loadedTabRes.url).toBe('https://board.example.com/welcome');
    expect(loadedTabRes.snapshot?.tree).toContain('"Card Alpha"');

    await expect(
      hub.callTool('tab', {
        action: 'new',
        url: 'https://board.example.com/redirect-to-1p',
      }),
    ).rejects.toThrow(/blocklist/i);
    // Redirected sensitive tab MUST be closed immediately and MUST NOT poison default operating tab!
    expect(tabs.some((t) => t.url.includes('1password.com'))).toBe(false);
    const postRejectImplicitSnap = (await hub.callTool('snapshot', {})) as { tabId: number };
    expect(postRejectImplicitSnap.tabId).toBe(loadedTabRes.tabId);

    // 6. L2 CDP Focus Emulation (enabled on attach, disabled before detach), mouse `buttons` bitmask (1 left / 2 right), and interpolated L2 `drag`!
    cdpLog.length = 0;
    await hub.callTool('act', {
      tabId: 10,
      kind: 'rightclick',
      ref: '@e1',
      engine: 'l2',
    });
    await hub.callTool('act', {
      tabId: 10,
      kind: 'drag',
      ref: '@e1',
      toRef: '@e2',
      steps: 4,
      engine: 'l2',
    });
    await coordinator.triggerKillSwitch('Detach L2 check');

    expect(cdpLog[0]).toEqual({ event: 'attach' });
    expect(cdpLog[1]).toEqual({
      event: 'cmd',
      method: 'Emulation.setFocusEmulationEnabled',
      params: { enabled: true },
    });

    const rightPress = cdpLog.find(
      (e) =>
        e.method === 'Input.dispatchMouseEvent' &&
        e.params?.type === 'mousePressed' &&
        e.params?.button === 'right',
    );
    expect(rightPress?.params?.buttons).toBe(2);

    const dragMoves = cdpLog.filter(
      (e) =>
        e.method === 'Input.dispatchMouseEvent' &&
        e.params?.type === 'mouseMoved' &&
        e.params?.buttons === 1,
    );
    // 4 interpolated move steps from srcCard center (90, 100) to dstCol center (300, 220)
    expect(dragMoves).toHaveLength(4);
    expect(dragMoves[3]?.params).toMatchObject({ x: 300, y: 220, button: 'left', buttons: 1 });

    const disableFocusIdx = cdpLog.findIndex(
      (e) =>
        e.method === 'Emulation.setFocusEmulationEnabled' && e.params?.enabled === false,
    );
    const detachIdx = cdpLog.findIndex((e) => e.event === 'detach');
    expect(disableFocusIdx).toBeGreaterThan(0);
    expect(detachIdx).toBeGreaterThan(disableFocusIdx);

    await coordinator.dispose();
  });

  it('handles first-boot cold-wake hello/pair ordering, cross-frame L1/L2 drag with parent scroll, pre-loading nav race, same-hash goto, domcontentloaded vs load, and lazy debugger grant', async () => {
    installFrameOffsetBridge(topWin as unknown as Window);
    installFrameOffsetBridge(subFrameWin as unknown as Window);

    topWin.document.body.innerHTML = `
      <main>
        <div id="top-draggable" role="button" tabindex="0" draggable="true">Draggable Ticket</div>
        <iframe id="board-iframe" src="https://sub.board.example/lane"></iframe>
      </main>
    `;
    subFrameWin.document.body.innerHTML = `
      <div id="sub-dropzone" role="listbox" tabindex="0" aria-label="Subframe Done">Empty Lane</div>
    `;

    let topScrollY = 0;
    const topDraggable = topWin.document.getElementById('top-draggable')!;
    const iframeEl = topWin.document.getElementById('board-iframe') as unknown as HTMLIFrameElement;
    const subDropzone = subFrameWin.document.getElementById('sub-dropzone')!;

    Object.defineProperty(iframeEl, 'contentWindow', {
      value: subFrameWin,
      configurable: true,
    });
    // Simulate scrolling the off-screen iframe into view shifting topScrollY by +300px!
    iframeEl.scrollIntoView = () => {
      topScrollY = 300;
    };
    topDraggable.scrollIntoView = () => {
      // Already visible at topScrollY=300 (y = 420 - 300 = 120)
    };
    topDraggable.getBoundingClientRect = () =>
      ({
        left: 50,
        top: 420 - topScrollY,
        right: 150,
        bottom: 460 - topScrollY,
        width: 100,
        height: 40,
        x: 50,
        y: 420 - topScrollY,
        toJSON: () => ({}),
      }) as DOMRect;
    iframeEl.getBoundingClientRect = () =>
      ({
        left: 200,
        top: 600 - topScrollY,
        right: 500,
        bottom: 800 - topScrollY,
        width: 300,
        height: 200,
        x: 200,
        y: 600 - topScrollY,
        toJSON: () => ({}),
      }) as DOMRect;
    subDropzone.getBoundingClientRect = () =>
      ({
        left: 30,
        top: 20,
        right: 130,
        bottom: 80,
        width: 100,
        height: 60,
        x: 30,
        y: 20,
        toJSON: () => ({}),
      }) as DOMRect;

    Object.defineProperty(subFrameWin, 'parent', {
      value: {
        postMessage: (data: unknown) => {
          const ev = new topWin.MessageEvent('message', {
            data,
            source: subFrameWin as unknown as Window,
          });
          topWin.dispatchEvent(ev);
        },
      },
      configurable: true,
    });

    let crossFrameDragEndedOnSource = false;
    let crossFrameDroppedData = '';
    topDraggable.addEventListener('dragstart', (ev) => {
      (ev as DragEvent).dataTransfer?.setData('text/plain', 'ticket-99');
    });
    topDraggable.addEventListener('dragend', () => {
      crossFrameDragEndedOnSource = true;
    });
    subDropzone.addEventListener('drop', (ev) => {
      ev.preventDefault();
      crossFrameDroppedData = (ev as DragEvent).dataTransfer?.getData('text/plain') ?? '';
      const badge = subFrameWin.document.createElement('button');
      badge.textContent = 'Ticket 99 Dropped';
      subDropzone.appendChild(badge);
    });

    // Omit profileId & pairingToken to simulate brand-new first boot while targeting ephemeral hub.port!
    const storageData: Record<string, unknown> = {
      brem_settings_v1: {
        hubHost: '127.0.0.1',
        hubPort: hub.port,
        blocklist: ['*.1password.com'],
      },
    };
    const tabs: Array<{
      id: number;
      windowId: number;
      index: number;
      title: string;
      url: string;
      active: boolean;
      status: 'loading' | 'complete';
      mutedInfo: { muted: boolean };
    }> = [
      {
        id: 10,
        windowId: 1,
        index: 0,
        title: 'Sprint',
        url: 'https://checkout.example.com/pay#card-1',
        active: true,
        status: 'complete',
        mutedInfo: { muted: false },
      },
    ];
    topWin.happyDOM.setURL('https://checkout.example.com/pay#card-1');

    let uiListener:
      | ((msg: unknown, sender: unknown, sendResponse: (res: unknown) => void) => boolean)
      | null = null;
    const onUpdatedListeners = new Set<
      (tabId: number, info: Record<string, unknown>, tab?: unknown) => void
    >();
    const emitTabUpdated = (tabId: number, info: Record<string, unknown>) => {
      const tab = tabs.find((t) => t.id === tabId);
      for (const fn of [...onUpdatedListeners]) {
        fn(tabId, info, tab);
      }
    };

    let navMode: 'same-hash' | 'pre-loading-race' | 'dcl-while-loading' = 'same-hash';
    let slowTabsQueryFirstOpen = true;
    let detachListeners: Array<(source: { tabId?: number }) => void> = [];
    let attachCount = 0;
    const cdpEvents: Array<{ method: string; params: Record<string, unknown> }> = [];

    // Start WITHOUT `chrome.debugger` (optional permission not yet granted!)
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const mockChrome: Record<string, any> = {
      runtime: {
        getURL: () => 'chrome-extension://coordtestext1234/',
        onMessage: {
          addListener: (fn: typeof uiListener) => {
            uiListener = fn;
          },
        },
        sendMessage: async () => undefined,
      },
      alarms: { create: () => undefined, onAlarm: { addListener: () => undefined } },
      permissions: {
        contains: async () => Boolean(mockChrome.debugger),
      },
      storage: {
        local: {
          get: async (k: string) => {
            await new Promise((r) => setTimeout(r, 25));
            return { [k]: storageData[k] };
          },
          set: async (patch: Record<string, unknown>) => {
            await new Promise((r) => setTimeout(r, 10));
            Object.assign(storageData, patch);
          },
        },
      },
      webRequest: {
        onBeforeRequest: { addListener: () => undefined },
        onCompleted: { addListener: () => undefined },
        onErrorOccurred: { addListener: () => undefined },
      },
      tabs: {
        onCreated: { addListener: () => undefined },
        onUpdated: {
          addListener: (fn: (tabId: number, info: Record<string, unknown>, tab?: unknown) => void) =>
            onUpdatedListeners.add(fn),
          removeListener: (
            fn: (tabId: number, info: Record<string, unknown>, tab?: unknown) => void,
          ) => onUpdatedListeners.delete(fn),
        },
        onActivated: { addListener: () => undefined },
        onRemoved: { addListener: () => undefined },
        query: async () => {
          if (slowTabsQueryFirstOpen) {
            slowTabsQueryFirstOpen = false;
            // Delay inside socket.onopen so socket.readyState===OPEN long before hello finishes!
            await new Promise((r) => setTimeout(r, 60));
          }
          return [...tabs];
        },
        get: async (id: number) => tabs.find((t) => t.id === id),
        update: async (id: number, patch: { url?: string; muted?: boolean }) => {
          const t = tabs.find((x) => x.id === id)!;
          if (patch.muted !== undefined) t.mutedInfo = { muted: patch.muted };
          if (patch.url !== undefined) {
            const targetUrl = patch.url;
            if (navMode === 'same-hash') {
              // Browser suppresses loading/url change on identical #fragment navigation!
              t.url = targetUrl;
            } else if (navMode === 'pre-loading-race') {
              // Old page (already status='loading') finishes at 25ms BEFORE new nav starts at 110ms!
              setTimeout(() => {
                t.status = 'complete';
                emitTabUpdated(id, { status: 'complete' });
              }, 25);
              setTimeout(() => {
                t.status = 'loading';
                emitTabUpdated(id, { status: 'loading' });
              }, 110);
              setTimeout(() => {
                t.url = targetUrl;
                t.title = 'New Nav Committed';
                topWin.happyDOM.setURL(targetUrl);
                t.status = 'complete';
                emitTabUpdated(id, { status: 'complete', url: targetUrl });
              }, 220);
            } else if (navMode === 'dcl-while-loading') {
              // URL commits & DOM becomes interactive at 40ms, while slow image keeps status='loading' until 450ms!
              setTimeout(() => {
                t.status = 'loading';
                t.url = targetUrl;
                topWin.happyDOM.setURL(targetUrl);
                emitTabUpdated(id, { status: 'loading', url: targetUrl });
              }, 40);
              setTimeout(() => {
                t.status = 'complete';
                emitTabUpdated(id, { status: 'complete', url: targetUrl });
              }, 450);
            }
          }
          return t;
        },
        sendMessage: async (_tabId: number, req: ContentScriptRequest, opts?: { frameId?: number }) => {
          const doc = (opts?.frameId === 2 ? subFrameWin.document : topWin.document) as unknown as Document;
          return handleContentRequest(doc, req);
        },
      },
      scripting: {
        executeScript: async () => [
          { frameId: 0, result: tabs[0]!.url },
          { frameId: 2, result: 'https://sub.board.example/lane' },
        ],
      },
    };
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    (globalThis as any).chrome = mockChrome;

    const coordinator = new ExtensionBackgroundCoordinator();
    const initP = coordinator.init();

    // Immediately click Approve & Pair on fresh first-boot while storage is empty AND socket.onopen tabs.query takes 60ms!
    const approveRes = await new Promise<Record<string, unknown>>((resolve) => {
      uiListener!({ type: 'ui:pair_approve' }, {}, (res) =>
        resolve(res as Record<string, unknown>),
      );
    });
    await initP;
    expect(approveRes.ok).toBe(true);
    expect((approveRes.state as { authorized: boolean }).authorized).toBe(true);

    // 1. Multi-frame snapshot assigns @e1 in top frame and @f2:e1 in subframe; small limit=1 caps total refsCount to 1!
    const cappedSnap = (await hub.callTool('snapshot', { tabId: 10, limit: 1 })) as {
      refsCount: number;
      truncated: boolean;
    };
    expect(cappedSnap.refsCount).toBe(1);
    expect(cappedSnap.truncated).toBe(true);

    const fullSnap = (await hub.callTool('snapshot', { tabId: 10 })) as { tree: string };
    expect(fullSnap.tree).toContain('@e1 button "Draggable Ticket"');
    expect(fullSnap.tree).toContain('@f2:e1 listbox "Subframe Done"');

    // 2. Cross-frame L1 drag (@e1 -> @f2:e1) transfers DataTransfer across frames, fires dragend on source, and returns destination diff!
    const l1CrossDrag = (await hub.callTool('act', {
      tabId: 10,
      kind: 'drag',
      ref: '@e1',
      toRef: '@f2:e1',
    })) as { target: string; engineUsed: string; diff?: { summary: string } };
    expect(l1CrossDrag.engineUsed).toBe('l1');
    expect(l1CrossDrag.target).toBe('@e1 -> @f2:e1');
    expect(crossFrameDroppedData).toBe('ticket-99');
    expect(crossFrameDragEndedOnSource).toBe(true);
    expect(l1CrossDrag.diff?.summary).toContain('Ticket 99 Dropped');

    // 3. Grant optional `debugger` permission dynamically AFTER startup, verify cross-frame L2 drag with parent scroll, AND external detach recovery!
    topScrollY = 0; // Reset scroll to 0 so scrolling destination iframe shifts topScrollY to 300!
    mockChrome.debugger = {
      onDetach: {
        addListener: (fn: (source: { tabId?: number }) => void) => {
          detachListeners.push(fn);
        },
      },
      attach: async () => {
        attachCount++;
      },
      detach: async () => undefined,
      sendCommand: async (_target: unknown, method: string, params: Record<string, unknown>) => {
        cdpEvents.push({ method, params });
        return {};
      },
    };

    await hub.callTool('act', {
      tabId: 10,
      kind: 'drag',
      ref: '@e1',
      toRef: '@f2:e1',
      steps: 2,
      engine: 'l2',
    });
    expect(attachCount).toBe(1);
    expect(detachListeners.length).toBe(1);
    // After scrolling iframe into view (topScrollY=300):
    // - topDraggable center is (50 + 50 = 100, (420 - 300) + 20 = 140) — NOT stale (100, 440)!
    // - iframe top-left is (200, 600 - 300 = 300) + subDropzone center (80, 50) = (280, 350)!
    const l2Press = cdpEvents.find(
      (e) => e.method === 'Input.dispatchMouseEvent' && e.params.type === 'mousePressed',
    );
    const l2Release = cdpEvents.find(
      (e) => e.method === 'Input.dispatchMouseEvent' && e.params.type === 'mouseReleased',
    );
    expect(l2Press?.params).toMatchObject({ x: 100, y: 140, buttons: 1 });
    expect(l2Release?.params).toMatchObject({ x: 280, y: 350, buttons: 0 });

    // Simulate user closing yellow debugger bar externally -> lazy onDetach listener clears session and next L2 call re-attaches!
    detachListeners[0]!({ tabId: 10 });
    await hub.callTool('act', { tabId: 10, kind: 'hover', ref: '@e1', engine: 'l2' });
    expect(attachCount).toBe(2);

    // 4. Same-document #hash navigation to exact same URL resolves promptly (< 250ms) instead of hanging 15s!
    navMode = 'same-hash';
    const hashT0 = performance.now();
    await hub.callTool('navigate', {
      tabId: 10,
      url: 'https://checkout.example.com/pay#card-1',
      timeoutMs: 2000,
    });
    expect(performance.now() - hashT0).toBeLessThan(300);

    // 5. Navigating a tab that was ALREADY status='loading' does NOT resolve prematurely when old load finishes!
    tabs[0]!.status = 'loading';
    navMode = 'pre-loading-race';
    const preLoadT0 = performance.now();
    const preLoadNav = (await hub.callTool('navigate', {
      tabId: 10,
      url: 'https://checkout.example.com/final-step',
    })) as { url: string };
    expect(performance.now() - preLoadT0).toBeGreaterThanOrEqual(180);
    expect(preLoadNav.url).toBe('https://checkout.example.com/final-step');

    // 6. `waitUntil: "domcontentloaded"` resolves as soon as new URL commits & DOM is interactive (< 250ms),
    //    whereas `waitUntil: "load"` waits for full `status === "complete"` (>= 400ms)!
    navMode = 'dcl-while-loading';
    const dclT0 = performance.now();
    await hub.callTool('navigate', {
      tabId: 10,
      url: 'https://checkout.example.com/dcl-fast',
      waitUntil: 'domcontentloaded',
    });
    expect(performance.now() - dclT0).toBeLessThan(260);

    tabs[0]!.status = 'complete';
    const loadT0 = performance.now();
    await hub.callTool('navigate', {
      tabId: 10,
      url: 'https://checkout.example.com/full-load-wait',
      waitUntil: 'load',
    });
    expect(performance.now() - loadT0).toBeGreaterThanOrEqual(400);

    await coordinator.dispose();
  });

  it('toggles L2 CDP on/off from Popup UI, immediately detaches active debugger sessions, and syncs cdpAvailable to Hub', async () => {
    const storageData: Record<string, unknown> = {
      brem_settings_v1: {
        profileId: 'Profile-toggle1',
        label: 'Profile-toggle1',
        pairingToken: 'tok_popup_toggle',
        hubHost: '127.0.0.1',
        hubPort: hub.port,
        blocklist: ['*.1password.com'],
      },
    };
    const tabs = [
      {
        id: 10,
        windowId: 1,
        index: 0,
        title: 'Checkout',
        url: 'https://checkout.example.com/pay',
        active: true,
        status: 'complete',
        mutedInfo: { muted: false },
      },
      {
        id: 20,
        windowId: 1,
        index: 1,
        title: 'Inactive Tab',
        url: 'https://checkout.example.com/bg',
        active: false,
        status: 'complete',
        mutedInfo: { muted: false },
      },
    ];

    const attachedTabs = new Set<number>();
    const attachingNow = new Set<number>();
    const attachCounts = new Map<number, number>();
    const detachListeners: Array<(src: { tabId?: number }) => void> = [];
    let attachDelayMs = 0;
    let prepareL2Count = 0;
    let sendCommandHook: ((tabId: number, method: string) => Promise<void>) | null = null;
    const onMessageListeners = new Set<
      (msg: unknown, sender: unknown, sendResponse: (res: unknown) => void) => boolean | void
    >();

    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    (globalThis as any).chrome = {
      runtime: {
        getURL: () => 'chrome-extension://coordtestext1234/',
        onMessage: {
          addListener: (
            fn: (msg: unknown, sender: unknown, sendResponse: (res: unknown) => void) => boolean | void,
          ) => {
            onMessageListeners.add(fn);
          },
        },
        sendMessage: (msg: unknown) =>
          new Promise((resolve) => {
            let handledAsync = false;
            for (const fn of [...onMessageListeners]) {
              const ret = fn(msg, {}, (res) => resolve(res));
              if (ret === true) handledAsync = true;
            }
            if (!handledAsync) resolve(undefined);
          }),
      },
      alarms: { create: () => undefined, onAlarm: { addListener: () => undefined } },
      permissions: {
        contains: async () => true,
        request: async () => {
          throw new Error('Only permissions specified in the manifest may be requested.');
        },
      },
      storage: {
        local: {
          get: async (k: string) => ({ [k]: storageData[k] }),
          set: async (patch: Record<string, unknown>) => Object.assign(storageData, patch),
        },
      },
      webRequest: {
        onBeforeRequest: { addListener: () => undefined },
        onCompleted: { addListener: () => undefined },
        onErrorOccurred: { addListener: () => undefined },
      },
      tabs: {
        onCreated: { addListener: () => undefined },
        onUpdated: { addListener: () => undefined, removeListener: () => undefined },
        onActivated: { addListener: () => undefined },
        onRemoved: { addListener: () => undefined },
        query: async () => [...tabs],
        get: async (id: number) => tabs.find((t) => t.id === id),
        update: async (id: number, patch: { muted?: boolean }) => {
          const t = tabs.find((x) => x.id === id)!;
          if (patch.muted !== undefined) t.mutedInfo = { muted: patch.muted };
          return t;
        },
        sendMessage: async (_tabId: number, req: ContentScriptRequest) => {
          if (req.type === 'brem:prepare_l2') prepareL2Count++;
          return handleContentRequest(topWin.document as unknown as Document, req);
        },
      },
      scripting: {
        executeScript: async () => [{ frameId: 0, result: tabs[0]!.url }],
      },
      debugger: {
        onDetach: {
          addListener: (fn: (src: { tabId?: number }) => void) => {
            detachListeners.push(fn);
          },
        },
        attach: async ({ tabId }: { tabId: number }) => {
          if (attachedTabs.has(tabId) || attachingNow.has(tabId)) {
            throw new Error(`Another debugger is already attached to the tab with id: ${tabId}.`);
          }
          attachingNow.add(tabId);
          attachCounts.set(tabId, (attachCounts.get(tabId) ?? 0) + 1);
          try {
            if (attachDelayMs > 0) {
              await new Promise((r) => setTimeout(r, attachDelayMs));
            }
            attachedTabs.add(tabId);
          } finally {
            attachingNow.delete(tabId);
          }
        },
        detach: async ({ tabId }: { tabId: number }) => {
          attachedTabs.delete(tabId);
        },
        sendCommand: async ({ tabId }: { tabId: number }, method: string) => {
          if (sendCommandHook) {
            await sendCommandHook(tabId, method);
          }
          if (!attachedTabs.has(tabId)) {
            throw new Error(`Detached while handling command: ${method}`);
          }
          return { data: Buffer.from('bg-shot').toString('base64') };
        },
      },
    };

    const coordinator = new ExtensionBackgroundCoordinator();
    await coordinator.init();
    await new Promise((r) => setTimeout(r, 60));

    // Mount BOTH Popup and SidePanel simultaneously in happy-dom!
    const popupRoot = topWin.document.createElement('div') as unknown as HTMLElement;
    const sidepanelRoot = topWin.document.createElement('div') as unknown as HTMLElement;
    topWin.document.body.appendChild(popupRoot as unknown as Node);
    topWin.document.body.appendChild(sidepanelRoot as unknown as Node);
    await mountConsolePanel(popupRoot, 'popup');
    await mountConsolePanel(sidepanelRoot, 'sidepanel');

    (popupRoot.querySelector('#btn-pair-approve') as HTMLButtonElement).click();
    await new Promise((r) => setTimeout(r, 80));

    const getBrowsers = async () =>
      (await hub.callTool('browsers', {})) as {
        browsers: Array<{ profileId: string; cdpAvailable: boolean }>;
      };

    // 1. Both Popup & SidePanel display `Paired & Ready` and `Enabled ✓`, and Hub sees `cdpAvailable: true`
    expect(popupRoot.querySelector('#btn-toggle-cdp')?.textContent?.trim()).toBe('Enabled ✓');
    expect(sidepanelRoot.querySelector('#btn-toggle-cdp')?.textContent?.trim()).toBe('Enabled ✓');
    expect(sidepanelRoot.textContent).toContain('Paired & Ready');
    expect((await getBrowsers()).browsers[0]?.cdpAvailable).toBe(true);

    // Focus `#inp-label` in SidePanel with a draft edit & cursor selection while toggling CDP in Popup!
    const sideLabelInp = sidepanelRoot.querySelector('#inp-label') as HTMLInputElement;
    sideLabelInp.focus();
    sideLabelInp.value = 'work_draft';
    sideLabelInp.dispatchEvent(new topWin.Event('input') as unknown as Event);
    sideLabelInp.setSelectionRange(2, 6);

    // Attach L2 debugger via `engine: 'l2'` click on Tab 10
    await hub.callTool('snapshot', { tabId: 10 });
    await hub.callTool('act', { tabId: 10, kind: 'click', ref: '@e1', engine: 'l2' });
    expect(attachedTabs.has(10)).toBe(true);

    // 2. Click `#btn-toggle-cdp` in Popup -> detaches debugger, syncs BOTH Popup & SidePanel to `Disabled`
    //    while preserving SidePanel `#inp-label` draft + focus + selection range!
    (popupRoot.querySelector('#btn-toggle-cdp') as HTMLButtonElement).click();
    await new Promise((r) => setTimeout(r, 50));

    expect(attachedTabs.size).toBe(0);
    expect(popupRoot.querySelector('#btn-toggle-cdp')?.textContent?.trim()).toBe('Disabled');
    expect(sidepanelRoot.querySelector('#btn-toggle-cdp')?.textContent?.trim()).toBe('Disabled');
    const sideLabelAfter = sidepanelRoot.querySelector('#inp-label') as HTMLInputElement;
    expect(sideLabelAfter.value).toBe('work_draft');
    expect(topWin.document.activeElement).toBe(sideLabelAfter);
    expect(sideLabelAfter.selectionStart).toBe(2);
    expect(sideLabelAfter.selectionEnd).toBe(6);
    expect((await getBrowsers()).browsers[0]?.cdpAvailable).toBe(false);

    // Fail-fast check: calling `act --engine l2` when Disabled MUST NOT run `brem:prepare_l2` or auto-mute Tab 20!
    const prepBeforeDisabledAct = prepareL2Count;
    await expect(
      hub.callTool('act', { tabId: 20, kind: 'click', ref: '@e1', engine: 'l2' }),
    ).rejects.toThrow(/L2 CDP is disabled/i);
    expect(prepareL2Count).toBe(prepBeforeDisabledAct);
    expect(tabs[1]!.mutedInfo.muted).toBe(false);

    await expect(
      hub.callTool('inspect', { tabId: 20, kind: 'screenshot' }),
    ).rejects.toThrow(/inactive background tab/i);

    // 3. Re-enable L2 CDP -> verify concurrent parallel `inspect` read-lock background screenshots deduplicate `attach`!
    (popupRoot.querySelector('#btn-toggle-cdp') as HTMLButtonElement).click();
    await new Promise((r) => setTimeout(r, 50));

    expect(popupRoot.querySelector('#btn-toggle-cdp')?.textContent?.trim()).toBe('Enabled ✓');
    expect(sidepanelRoot.querySelector('#btn-toggle-cdp')?.textContent?.trim()).toBe('Enabled ✓');
    expect((await getBrowsers()).browsers[0]?.cdpAvailable).toBe(true);

    attachDelayMs = 35;
    const [shotA, shotB] = (await Promise.all([
      hub.callTool('inspect', { tabId: 20, kind: 'screenshot' }),
      hub.callTool('inspect', { tabId: 20, kind: 'screenshot' }),
    ])) as Array<{ engineUsed: string }>;
    expect(shotA.engineUsed).toBe('l2');
    expect(shotB.engineUsed).toBe('l2');
    expect(attachCounts.get(20)).toBe(1);

    // 4. Mid-attach disable race: disabling L2 CDP while `debugger.attach` is in flight MUST immediately detach (zero zombie session)!
    (popupRoot.querySelector('#btn-toggle-cdp') as HTMLButtonElement).click();
    await new Promise((r) => setTimeout(r, 40));
    expect(attachedTabs.size).toBe(0);
    // Re-enable, start slow 60ms attach on Tab 10, then click Disable at 15ms mid-attach!
    (popupRoot.querySelector('#btn-toggle-cdp') as HTMLButtonElement).click();
    await new Promise((r) => setTimeout(r, 40));
    attachDelayMs = 60;
    const midAttachPromise = hub.callTool('act', {
      tabId: 10,
      kind: 'click',
      ref: '@e1',
      engine: 'l2',
    });
    await new Promise((r) => setTimeout(r, 15));
    (popupRoot.querySelector('#btn-toggle-cdp') as HTMLButtonElement).click();
    await expect(midAttachPromise).rejects.toThrow(/detached|disabled/i);
    await new Promise((r) => setTimeout(r, 40));
    expect(attachedTabs.size).toBe(0);

    // 5. Mid-flow L2 disable & mid-command external detach MUST NOT re-attach debugger!
    attachDelayMs = 0;
    (popupRoot.querySelector('#btn-toggle-cdp') as HTMLButtonElement).click();
    await new Promise((r) => setTimeout(r, 40));
    const tab10AttachBeforeCancel = attachCounts.get(10) ?? 0;
    sendCommandHook = async (tId, method) => {
      if (method === 'Input.dispatchMouseEvent') {
        attachedTabs.delete(tId);
        detachListeners.forEach((fn) => fn({ tabId: tId }));
      }
    };
    const cancelledFlow = (await hub.callTool('flow', {
      tabId: 10,
      steps: [
        { op: 'act', kind: 'click', ref: '@e1', engine: 'l2' },
        { op: 'act', kind: 'hover', ref: '@e1', engine: 'l2' },
      ],
    })) as { ok: boolean; failedStepIndex: number; error: string };
    expect(cancelledFlow.ok).toBe(false);
    expect(cancelledFlow.failedStepIndex).toBe(0);
    expect(cancelledFlow.error).toMatch(/detached/i);
    // Only attached once for step 0; did NOT silently re-attach inside `sendCdp` catch block!
    expect(attachCounts.get(10)).toBe(tab10AttachBeforeCancel + 1);
    expect(attachedTabs.size).toBe(0);
    sendCommandHook = null;

    // 6. Clearing logs in Popup immediately syncs SidePanel log count to 0!
    expect(sidepanelRoot.textContent).not.toContain('Live Action Log (0)');
    (popupRoot.querySelector('#btn-clear-logs') as HTMLButtonElement).click();
    await new Promise((r) => setTimeout(r, 40));
    expect(sidepanelRoot.textContent).toContain('Live Action Log (0)');

    await coordinator.dispose();
  });

  it('auto-falls back to L2 CDP on strict CSP eval under real Chrome MV3 executeScript semantics, and waits for cross-origin <a href> navigation commit in L1, L2 & flow', async () => {
    // Prevent happy-dom from performing real network fetches when clicking `<a href="https://iana.org/...">`
    topWin.happyDOM.settings.navigation.disableMainFrameNavigation = true;
    topWin.happyDOM.settings.navigation.disableChildPageNavigation = true;
    const resetExamplePage = () => {
      topWin.happyDOM.setURL('https://example.com/');
      topWin.document.title = 'Example Domain';
      topWin.document.body.innerHTML = `
        <main>
          <h1>Example Domain</h1>
          <p>This domain is for use in illustrative examples.</p>
          <a id="iana-link" href="https://iana.org/domains/example">Learn more</a>
          <a id="spa-link" href="/spa-route">SPA Route</a>
          <a id="blank-link" href="https://iana.org/newtab" target="_blank">New Tab</a>
          <a id="hash-link" href="#details">Jump Details</a>
        </main>
      `;
    };
    resetExamplePage();

    const storageData: Record<string, unknown> = {
      brem_settings_v1: {
        profileId: 'Profile-cspnav1',
        label: 'Profile-cspnav1',
        pairingToken: 'tok_csp_nav_reg',
        paired: false,
        hubHost: '127.0.0.1',
        hubPort: hub.port,
        blocklist: ['*.1password.com'],
        autoMuteBackground: true,
        enableTabGrouping: true,
        enableL2Cdp: true,
      },
    };

    const tabs: Array<{
      id: number;
      windowId: number;
      index: number;
      title: string;
      url: string;
      pendingUrl?: string;
      active: boolean;
      status: 'loading' | 'complete';
      mutedInfo: { muted: boolean };
    }> = [
      {
        id: 10,
        windowId: 1,
        index: 0,
        title: 'Example Domain',
        url: 'https://example.com/',
        active: true,
        status: 'complete',
        mutedInfo: { muted: false },
      },
    ];

    let uiListener:
      | ((msg: unknown, sender: unknown, sendResponse: (res: unknown) => void) => boolean)
      | null = null;
    const onUpdatedListeners = new Set<
      (tabId: number, info: Record<string, unknown>, tab?: unknown) => void
    >();
    const emitTabUpdated = (tabId: number, info: Record<string, unknown>) => {
      const tab = tabs.find((t) => t.id === tabId);
      for (const fn of [...onUpdatedListeners]) {
        fn(tabId, info, tab ? { ...tab } : undefined);
      }
    };

    let onBeforeRequestListener: ((d: Record<string, unknown>) => void) | null = null;
    let onCompletedListener: ((d: Record<string, unknown>) => void) | null = null;
    let navSeq = 0;

    // Simulates real Chrome cross-origin navigation + 301 redirect:
    // example.com stays alive past BOTH the 25ms Auto-Diff AND 300ms maxWaitMs until commit at 420ms!
    const scheduleCrossOriginNav = (opts: {
      startDelayMs?: number;
      delayTabLoadingMs?: number;
      commitDelayMs?: number;
    } = {}) => {
      const reqId = `main-nav-${++navSeq}`;
      const startDelay = opts.startDelayMs ?? 5;
      const tabLoadingDelay = opts.delayTabLoadingMs ?? startDelay;
      const commitDelay = opts.commitDelayMs ?? 420;
      const t = tabs[0]!;

      setTimeout(() => {
        onBeforeRequestListener?.({
          requestId: reqId,
          tabId: 10,
          timeStamp: performance.now(),
          method: 'GET',
          url: 'https://iana.org/domains/example',
          type: 'main_frame',
        });
      }, startDelay);

      setTimeout(() => {
        t.status = 'loading';
        t.pendingUrl = 'https://iana.org/domains/example';
        emitTabUpdated(10, { status: 'loading' });
      }, tabLoadingDelay);

      // 301 redirect mid-flight: URL is STILL example.com, pendingUrl updates to www.iana.org
      setTimeout(() => {
        t.pendingUrl = 'https://www.iana.org/help/example-domains';
      }, Math.min(200, Math.floor(commitDelay / 2)));

      // New page commits & reaches domcontentloaded!
      setTimeout(() => {
        t.url = 'https://www.iana.org/help/example-domains';
        t.pendingUrl = undefined;
        t.title = 'Example Domains';
        topWin.happyDOM.setURL('https://www.iana.org/help/example-domains');
        topWin.document.title = 'Example Domains';
        topWin.document.body.innerHTML = `
          <main>
            <h1>Example Domains</h1>
            <a id="iana-domains" href="/domains">Domains</a>
          </main>
        `;
        onCompletedListener?.({
          requestId: reqId,
          tabId: 10,
          timeStamp: performance.now(),
          method: 'GET',
          url: 'https://www.iana.org/help/example-domains',
          type: 'main_frame',
          statusCode: 200,
        });
        emitTabUpdated(10, { url: 'https://www.iana.org/help/example-domains' });
      }, commitDelay);

      setTimeout(() => {
        t.status = 'complete';
        emitTabUpdated(10, { status: 'complete' });
      }, commitDelay + 40);
    };

    const wireExamplePageHandlers = (navOpts?: {
      startDelayMs?: number;
      delayTabLoadingMs?: number;
      commitDelayMs?: number;
    }) => {
      topWin.document.getElementById('iana-link')!.addEventListener('click', () => {
        scheduleCrossOriginNav(navOpts);
      });
      topWin.document.getElementById('spa-link')!.addEventListener('click', (ev) => {
        ev.preventDefault();
        topWin.happyDOM.setURL('https://example.com/spa-route');
        tabs[0]!.url = 'https://example.com/spa-route';
        const btn = topWin.document.createElement('button');
        btn.textContent = 'SPA Loaded';
        topWin.document.querySelector('main')!.appendChild(btn);
        emitTabUpdated(10, { url: 'https://example.com/spa-route' });
      });
      topWin.document.getElementById('hash-link')!.addEventListener('click', () => {
        topWin.happyDOM.setURL('https://example.com/#details');
        tabs[0]!.url = 'https://example.com/#details';
        emitTabUpdated(10, { url: 'https://example.com/#details' });
      });
    };
    wireExamplePageHandlers();

    let strictCspActive = false;
    let cdpEvalCount = 0;

    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    (globalThis as any).chrome = {
      runtime: {
        getURL: () => 'chrome-extension://coordtestext1234/',
        onMessage: {
          addListener: (fn: typeof uiListener) => {
            uiListener = fn;
          },
        },
        sendMessage: async () => undefined,
      },
      alarms: { create: () => undefined, onAlarm: { addListener: () => undefined } },
      permissions: { contains: async () => true },
      storage: {
        local: {
          get: async (k: string) => ({ [k]: storageData[k] }),
          set: async (patch: Record<string, unknown>) => Object.assign(storageData, patch),
        },
      },
      webRequest: {
        onBeforeRequest: {
          addListener: (fn: (d: Record<string, unknown>) => void) => {
            onBeforeRequestListener = fn;
          },
        },
        onCompleted: {
          addListener: (fn: (d: Record<string, unknown>) => void) => {
            onCompletedListener = fn;
          },
        },
        onErrorOccurred: { addListener: () => undefined },
      },
      tabs: {
        onCreated: { addListener: () => undefined },
        onUpdated: {
          addListener: (fn: (tabId: number, info: Record<string, unknown>, tab?: unknown) => void) =>
            onUpdatedListeners.add(fn),
          removeListener: (
            fn: (tabId: number, info: Record<string, unknown>, tab?: unknown) => void,
          ) => onUpdatedListeners.delete(fn),
        },
        onActivated: { addListener: () => undefined },
        onRemoved: { addListener: () => undefined },
        query: async () => [...tabs],
        get: async (id: number) => {
          const t = tabs.find((x) => x.id === id);
          return t ? { ...t } : undefined;
        },
        update: async (id: number, patch: { url?: string; muted?: boolean }) => {
          const t = tabs.find((x) => x.id === id)!;
          if (patch.url) t.url = patch.url;
          if (patch.muted !== undefined) t.mutedInfo = { muted: patch.muted };
          return t;
        },
        sendMessage: async (_tabId: number, req: ContentScriptRequest) =>
          handleContentRequest(topWin.document as unknown as Document, req),
      },
      scripting: {
        // Real Chrome MV3 executeScript semantics: executes `opts.func`, and if `opts.func` throws or rejects uncaught,
        // Chrome resolves `[{ frameId: 0, result: null }]` instead of rejecting!
        executeScript: async (opts: {
          func?: (...a: unknown[]) => unknown;
          args?: unknown[];
          world?: string;
        }) => {
          if (!opts.func) return [{ frameId: 0, result: null }];
          const g = globalThis as Record<string, unknown>;
          const prevWindow = g.window;
          const prevDocument = g.document;
          const prevElement = g.Element;
          const prevNodeList = g.NodeList;
          const prevHtmlCollection = g.HTMLCollection;
          const fakeWindow = {
            document: topWin.document,
            location: topWin.location,
            eval: (code: string) => {
              if (strictCspActive) {
                throw new EvalError(
                  "Refused to evaluate a string as JavaScript because 'unsafe-eval' is not an allowed source of script in the following Content Security Policy directive: \"script-src github.githubassets.com\".",
                );
              }
              return (topWin as unknown as { eval: (s: string) => unknown }).eval(code);
            },
          };
          g.window = fakeWindow;
          g.document = topWin.document;
          g.Element = topWin.Element;
          g.NodeList = topWin.NodeList;
          g.HTMLCollection = topWin.HTMLCollection;
          try {
            const result = await opts.func(...(opts.args ?? []));
            return [{ frameId: 0, result }];
          } catch {
            // Exact Chrome MV3 behavior: swallowed exception returns null!
            return [{ frameId: 0, result: null }];
          } finally {
            g.window = prevWindow;
            g.document = prevDocument;
            g.Element = prevElement;
            g.NodeList = prevNodeList;
            g.HTMLCollection = prevHtmlCollection;
          }
        },
      },
      debugger: {
        onDetach: { addListener: () => undefined },
        attach: async () => undefined,
        detach: async () => undefined,
        sendCommand: async (_target: unknown, method: string, params: Record<string, unknown>) => {
          if (method === 'Runtime.evaluate') {
            cdpEvalCount++;
            const expr = String(params.expression || '');
            // Evaluate expression against topWin directly (CDP bypasses page CSP)
            const val = (topWin as unknown as { eval: (s: string) => unknown }).eval(expr);
            return { result: { value: val } };
          }
          if (method === 'Input.dispatchMouseEvent' && params.type === 'mouseReleased') {
            // Simulate trusted CDP click hitting <a href="https://iana.org/domains/example">
            scheduleCrossOriginNav({ startDelayMs: 12, commitDelayMs: 380 });
          }
          return {};
        },
      },
    };

    const coordinator = new ExtensionBackgroundCoordinator();
    await coordinator.init();
    await new Promise((r) => setTimeout(r, 60));
    await new Promise<void>((resolve) => {
      uiListener!({ type: 'ui:pair_approve' }, {}, () => resolve());
    });

    // ── Regression 1: Strict CSP `eval` (`engine: 'auto'`) MUST auto-fallback to L2 CDP (never return l1 + null)! ──
    tabs[0]!.url = 'https://github.com/trending';
    tabs[0]!.title = 'Trending repositories on GitHub today · GitHub';
    topWin.happyDOM.setURL('https://github.com/trending');
    topWin.document.title = 'Trending repositories on GitHub today · GitHub';
    strictCspActive = true;

    const autoCspEval = (await hub.callTool('eval', {
      tabId: 10,
      expression: 'document.title',
    })) as { ok: boolean; engineUsed: string; value: unknown };
    expect(autoCspEval.ok).toBe(true);
    expect(autoCspEval.engineUsed).toBe('l2');
    expect(autoCspEval.value).toBe('Trending repositories on GitHub today · GitHub');
    expect(cdpEvalCount).toBe(1);

    // Function + args also work across strict CSP L2 fallback!
    const argsCspEval = (await hub.callTool('eval', {
      tabId: 10,
      expression: '(a, b) => a + b',
      args: [19, 23],
    })) as { ok: boolean; engineUsed: string; value: unknown };
    expect(argsCspEval.engineUsed).toBe('l2');
    expect(argsCspEval.value).toBe(42);

    // Explicit `engine: 'l1'` on strict CSP MUST reject with EvalError instead of silently returning null!
    await expect(
      hub.callTool('eval', {
        tabId: 10,
        expression: 'document.title',
        engine: 'l1',
      }),
    ).rejects.toThrow(/EvalError.*unsafe-eval/i);

    // `inspect:perf` MUST succeed on strict CSP site in L1 without hitting eval or CDP!
    const perfRes = (await hub.callTool('inspect', {
      tabId: 10,
      kind: 'perf',
    })) as { ok: boolean; perf: { domNodes: number } };
    expect(perfRes.ok).toBe(true);
    expect(perfRes.perf.domNodes).toBeGreaterThan(0);

    // Disabling L2 CDP on strict CSP MUST reject `engine: 'auto'` with EvalError (never silent null)!
    await new Promise<void>((resolve) => {
      uiListener!({ type: 'ui:update_settings', patch: { enableL2Cdp: false } }, {}, () => resolve());
    });
    await expect(
      hub.callTool('eval', {
        tabId: 10,
        expression: 'document.title',
      }),
    ).rejects.toThrow(/EvalError.*unsafe-eval/i);

    // Re-enable L2 CDP for subsequent L2 navigation test
    await new Promise<void>((resolve) => {
      uiListener!({ type: 'ui:update_settings', patch: { enableL2Cdp: true } }, {}, () => resolve());
    });
    strictCspActive = false;

    // ── Regression 2a: L1 click on cross-origin `<a href>` MUST wait past 25ms/300ms for new page commit! ──
    resetExamplePage();
    wireExamplePageHandlers();
    tabs[0]!.url = 'https://example.com/';
    tabs[0]!.title = 'Example Domain';
    tabs[0]!.status = 'complete';

    const l1NavT0 = performance.now();
    const l1LinkRes = (await hub.callTool('act', {
      tabId: 10,
      kind: 'click',
      locator: { role: 'link', text: 'Learn more' },
    })) as {
      ok: boolean;
      url: string;
      title: string;
      engineUsed: string;
      _baselineId?: unknown;
      _navigationExpected?: unknown;
      diff?: { urlChanged: boolean; previousUrl: string; currentUrl: string; summary: string };
    };
    expect(performance.now() - l1NavT0).toBeGreaterThanOrEqual(380);
    expect(l1LinkRes.ok).toBe(true);
    expect(l1LinkRes.engineUsed).toBe('l1');
    expect(l1LinkRes.url).toBe('https://www.iana.org/help/example-domains');
    expect(l1LinkRes.title).toBe('Example Domains');
    expect(l1LinkRes.diff?.urlChanged).toBe(true);
    expect(l1LinkRes.diff?.previousUrl).toBe('https://example.com/');
    expect(l1LinkRes.diff?.currentUrl).toBe('https://www.iana.org/help/example-domains');
    expect(l1LinkRes.diff?.summary).toContain('URL -> https://www.iana.org/help/example-domains');
    expect(l1LinkRes.diff?.summary).toContain('Domains');
    expect(l1LinkRes.diff?.summary).not.toContain('DOM stable');
    expect(l1LinkRes._baselineId).toBeUndefined();
    expect(l1LinkRes._navigationExpected).toBeUndefined();

    // ── Regression 2b: L2 click on cross-origin `<a href>` MUST also wait for commit! ──
    resetExamplePage();
    wireExamplePageHandlers();
    tabs[0]!.url = 'https://example.com/';
    tabs[0]!.title = 'Example Domain';
    tabs[0]!.status = 'complete';

    const l2LinkRes = (await hub.callTool('act', {
      tabId: 10,
      kind: 'click',
      locator: { role: 'link', text: 'Learn more' },
      engine: 'l2',
    })) as { ok: boolean; url: string; engineUsed: string; diff?: { urlChanged: boolean } };
    expect(l2LinkRes.ok).toBe(true);
    expect(l2LinkRes.engineUsed).toBe('l2');
    expect(l2LinkRes.url).toBe('https://www.iana.org/help/example-domains');
    expect(l2LinkRes.diff?.urlChanged).toBe(true);

    // ── Regression 2c: `flow` (`diff: false`) click on `<a href>` with delayed browser signal + `main_frame`-before-`loading` race! ──
    resetExamplePage();
    // Simulate `diff: false` returning immediately while `main_frame` arrives at 15ms and `tab.status='loading'` lags until 70ms!
    wireExamplePageHandlers({ startDelayMs: 15, delayTabLoadingMs: 70, commitDelayMs: 360 });
    tabs[0]!.url = 'https://example.com/';
    tabs[0]!.title = 'Example Domain';
    tabs[0]!.status = 'complete';

    const navFlowRes = (await hub.callTool('flow', {
      tabId: 10,
      steps: [
        { op: 'act', kind: 'click', locator: { role: 'link', text: 'Learn more' } },
        { op: 'assert', urlContains: 'iana.org/help/example-domains', text: 'Example Domains' },
      ],
    })) as { ok: boolean; completedSteps: number; error?: string };
    expect(navFlowRes.ok).toBe(true);
    expect(navFlowRes.completedSteps).toBe(2);

    // ── Regression 2d: Non-navigating links (SPA preventDefault, target=_blank, #hash) stay fast & preserve rich SPA diff! ──
    resetExamplePage();
    wireExamplePageHandlers();
    tabs[0]!.url = 'https://example.com/';
    tabs[0]!.title = 'Example Domain';
    tabs[0]!.status = 'complete';

    const spaT0 = performance.now();
    const spaRes = (await hub.callTool('act', {
      tabId: 10,
      kind: 'click',
      locator: { css: '#spa-link' },
    })) as { url: string; diff?: { urlChanged: boolean; summary: string } };
    expect(performance.now() - spaT0).toBeLessThan(200);
    expect(spaRes.url).toBe('https://example.com/spa-route');
    expect(spaRes.diff?.urlChanged).toBe(true);
    expect(spaRes.diff?.summary).toContain('SPA Loaded');

    const blankT0 = performance.now();
    const blankRes = (await hub.callTool('act', {
      tabId: 10,
      kind: 'click',
      locator: { css: '#blank-link' },
    })) as { url: string };
    expect(performance.now() - blankT0).toBeLessThan(150);
    expect(blankRes.url).toBe('https://example.com/spa-route');

    resetExamplePage();
    wireExamplePageHandlers();
    tabs[0]!.url = 'https://example.com/';
    const hashT0 = performance.now();
    const hashRes = (await hub.callTool('act', {
      tabId: 10,
      kind: 'click',
      locator: { css: '#hash-link' },
    })) as { url: string; diff?: { urlChanged: boolean } };
    expect(performance.now() - hashT0).toBeLessThan(150);
    expect(hashRes.url).toBe('https://example.com/#details');
    expect(hashRes.diff?.urlChanged).toBe(true);

    await coordinator.dispose();
  });

  it('enforces full L2 CDP eval parity on strict CSP/Trusted Types, fast message-channel-closed unload recovery, non-committing download/204 exit, stale main_frame & sub_frame isolation, scheme-less tab.title refresh, and stopPropagation links', async () => {
    topWin.happyDOM.settings.navigation.disableMainFrameNavigation = true;
    topWin.happyDOM.settings.navigation.disableChildPageNavigation = true;

    const resetPage = () => {
      topWin.happyDOM.setURL('https://example.com/');
      topWin.document.title = 'Example Domain';
      topWin.document.body.innerHTML = `
        <main>
          <h1 id="main-heading">Example Domain</h1>
          <a id="stop-prop-link" href="https://iana.org/domains/example">Learn more</a>
          <a id="dl-link" href="https://example.com/export.csv">Export CSV</a>
          <a id="no-content-link" href="https://example.com/ping">Ping 204</a>
          <a id="fast-unload-link" href="https://iana.org/fast">Fast Nav</a>
          <button id="plain-btn" type="button">Mutate DOM</button>
          <button id="iframe-btn" type="button">Load Iframe</button>
        </main>
      `;
    };
    resetPage();

    const storageData: Record<string, unknown> = {
      brem_settings_v1: {
        profileId: 'Profile-harden1',
        label: 'Profile-harden1',
        pairingToken: 'tok_hardening_reg',
        paired: false,
        hubHost: '127.0.0.1',
        hubPort: hub.port,
        blocklist: ['*.1password.com'],
        autoMuteBackground: true,
        enableTabGrouping: true,
        enableL2Cdp: true,
      },
    };

    const tabs: Array<{
      id: number;
      windowId: number;
      index: number;
      title: string;
      url: string;
      pendingUrl?: string;
      active: boolean;
      status: 'loading' | 'complete';
      mutedInfo: { muted: boolean };
    }> = [
      {
        id: 10,
        windowId: 1,
        index: 0,
        title: 'Example Domain',
        url: 'https://example.com/',
        active: true,
        status: 'complete',
        mutedInfo: { muted: false },
      },
    ];

    let uiListener:
      | ((msg: unknown, sender: unknown, sendResponse: (res: unknown) => void) => boolean)
      | null = null;
    const onUpdatedListeners = new Set<
      (tabId: number, info: Record<string, unknown>, tab?: unknown) => void
    >();
    const emitTabUpdated = (tabId: number, info: Record<string, unknown>) => {
      const tab = tabs.find((t) => t.id === tabId);
      for (const fn of [...onUpdatedListeners]) {
        fn(tabId, info, tab ? { ...tab } : undefined);
      }
    };

    let onBeforeRequestListener: ((d: Record<string, unknown>) => void) | null = null;
    let onHeadersReceivedListener: ((d: Record<string, unknown>) => void) | null = null;
    let onCompletedListener: ((d: Record<string, unknown>) => void) | null = null;
    let onErrorOccurredListener: ((d: Record<string, unknown>) => void) | null = null;
    let cspMode: 'none' | 'unsafe-eval' | 'trusted-types' = 'none';
    let simulateChannelClosedOnAct = false;
    let cdpEvalCalls = 0;

    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    (globalThis as any).chrome = {
      runtime: {
        getURL: () => 'chrome-extension://coordtestext1234/',
        onMessage: {
          addListener: (fn: typeof uiListener) => {
            uiListener = fn;
          },
        },
        sendMessage: async () => undefined,
      },
      alarms: { create: () => undefined, onAlarm: { addListener: () => undefined } },
      permissions: { contains: async () => true },
      storage: {
        local: {
          get: async (k: string) => ({ [k]: storageData[k] }),
          set: async (patch: Record<string, unknown>) => Object.assign(storageData, patch),
        },
      },
      webRequest: {
        onBeforeRequest: {
          addListener: (fn: (d: Record<string, unknown>) => void) => {
            onBeforeRequestListener = fn;
          },
        },
        onHeadersReceived: {
          addListener: (fn: (d: Record<string, unknown>) => void) => {
            onHeadersReceivedListener = fn;
          },
        },
        onCompleted: {
          addListener: (fn: (d: Record<string, unknown>) => void) => {
            onCompletedListener = fn;
          },
        },
        onErrorOccurred: {
          addListener: (fn: (d: Record<string, unknown>) => void) => {
            onErrorOccurredListener = fn;
          },
        },
      },
      tabs: {
        onCreated: { addListener: () => undefined },
        onUpdated: {
          addListener: (fn: (tabId: number, info: Record<string, unknown>, tab?: unknown) => void) =>
            onUpdatedListeners.add(fn),
          removeListener: (
            fn: (tabId: number, info: Record<string, unknown>, tab?: unknown) => void,
          ) => onUpdatedListeners.delete(fn),
        },
        onActivated: { addListener: () => undefined },
        onRemoved: { addListener: () => undefined },
        query: async () => [...tabs],
        get: async (id: number) => {
          const t = tabs.find((x) => x.id === id);
          return t ? { ...t } : undefined;
        },
        update: async (id: number, patch: { url?: string; muted?: boolean }) => {
          const t = tabs.find((x) => x.id === id)!;
          if (patch.url) t.url = patch.url;
          if (patch.muted !== undefined) t.mutedInfo = { muted: patch.muted };
          return t;
        },
        sendMessage: async (_tabId: number, req: ContentScriptRequest) => {
          if (req.type === 'brem:act_l1' && simulateChannelClosedOnAct) {
            simulateChannelClosedOnAct = false;
            // Exact Chrome MV3 async sendMessage error when page navigates during 25ms Auto-Diff!
            tabs[0]!.status = 'loading';
            tabs[0]!.pendingUrl = 'https://www.iana.org/fast-dest';
            emitTabUpdated(10, { status: 'loading' });
            setTimeout(() => {
              tabs[0]!.url = 'https://www.iana.org/fast-dest';
              tabs[0]!.pendingUrl = undefined;
              // Real Chrome transient scheme-less tab.title before title sync!
              tabs[0]!.title = 'www.iana.org/fast-dest';
              topWin.happyDOM.setURL('https://www.iana.org/fast-dest');
              topWin.document.title = 'Fast Destination Title';
              topWin.document.body.innerHTML = '<main><h1>Arrived</h1><a href="/next">Next</a></main>';
              tabs[0]!.status = 'complete';
              emitTabUpdated(10, { url: 'https://www.iana.org/fast-dest', status: 'complete' });
            }, 60);
            throw new Error(
              'A listener indicated an asynchronous response by returning true, but the message channel closed before a response was received',
            );
          }
          return handleContentRequest(topWin.document as unknown as Document, req);
        },
      },
      scripting: {
        executeScript: async (opts: { func?: (...a: unknown[]) => unknown; args?: unknown[] }) => {
          if (!opts.func) return [{ frameId: 0, result: null }];
          const g = globalThis as Record<string, unknown>;
          const prevWindow = g.window;
          const prevDocument = g.document;
          const prevElement = g.Element;
          const prevNodeList = g.NodeList;
          const prevHtmlCollection = g.HTMLCollection;
          const fakeWindow = {
            document: topWin.document,
            location: topWin.location,
            eval: (code: string) => {
              if (cspMode === 'unsafe-eval') {
                throw new EvalError(
                  "Refused to evaluate a string as JavaScript because 'unsafe-eval' is not an allowed source of script in the following Content Security Policy directive: \"script-src 'self'\".",
                );
              }
              if (cspMode === 'trusted-types') {
                throw new TypeError(
                  "Failed to execute 'eval' on 'Window': This document requires 'TrustedScript' assignment.",
                );
              }
              return (topWin as unknown as { eval: (s: string) => unknown }).eval(code);
            },
          };
          g.window = fakeWindow;
          g.document = topWin.document;
          g.Element = topWin.Element;
          g.NodeList = topWin.NodeList;
          g.HTMLCollection = topWin.HTMLCollection;
          try {
            const result = await opts.func(...(opts.args ?? []));
            return [{ frameId: 0, result }];
          } catch {
            return [{ frameId: 0, result: null }];
          } finally {
            g.window = prevWindow;
            g.document = prevDocument;
            g.Element = prevElement;
            g.NodeList = prevNodeList;
            g.HTMLCollection = prevHtmlCollection;
          }
        },
      },
      debugger: {
        onDetach: { addListener: () => undefined },
        attach: async () => undefined,
        detach: async () => undefined,
        sendCommand: async (_target: unknown, method: string, params: Record<string, unknown>) => {
          if (method === 'Runtime.evaluate') {
            cdpEvalCalls++;
            const expr = String(params.expression || '');
            try {
              let val = (topWin as unknown as { eval: (s: string) => unknown }).eval(expr);
              if (params.awaitPromise && val && typeof (val as PromiseLike<unknown>).then === 'function') {
                val = await val;
              }
              if (val === undefined) {
                return { result: { type: 'undefined' } };
              }
              if (typeof val === 'function') {
                // Real Chrome CDP returns function description with NO `value`!
                return { result: { type: 'function', description: String(val) } };
              }
              if (params.returnByValue) {
                try {
                  return { result: { value: JSON.parse(JSON.stringify(val)) } };
                } catch {
                  throw new Error('Object reference chain is too long');
                }
              }
              return { result: { value: val } };
            } catch (err) {
              if (err instanceof Error && err.message === 'Object reference chain is too long') {
                throw err;
              }
              const name = err instanceof Error ? err.name : 'Error';
              const desc = err instanceof Error ? `${name}: ${err.message}` : String(err);
              return {
                exceptionDetails: {
                  text: `Uncaught ${desc}`,
                  exception: { className: name, description: desc },
                },
              };
            }
          }
          return {};
        },
      },
    };

    const coordinator = new ExtensionBackgroundCoordinator();
    await coordinator.init();
    await new Promise((r) => setTimeout(r, 60));
    await new Promise<void>((resolve) => {
      uiListener!({ type: 'ui:pair_approve' }, {}, () => resolve());
    });

    // ── 1. Strict CSP + Trusted Types L2 CDP eval FULL parity ──
    cspMode = 'unsafe-eval';
    const fnNoArgs = (await hub.callTool('eval', {
      tabId: 10,
      expression: '() => document.title',
    })) as { engineUsed: string; value: unknown };
    expect(fnNoArgs.engineUsed).toBe('l2');
    expect(fnNoArgs.value).toBe('Example Domain');

    const asyncFnNoArgs = (await hub.callTool('eval', {
      tabId: 10,
      expression: 'async () => Promise.resolve(document.title)',
    })) as { engineUsed: string; value: unknown };
    expect(asyncFnNoArgs.engineUsed).toBe('l2');
    expect(asyncFnNoArgs.value).toBe('Example Domain');

    const topAwait = (await hub.callTool('eval', {
      tabId: 10,
      expression: "await Promise.resolve('top-await-csp')",
    })) as { engineUsed: string; value: unknown };
    expect(topAwait.engineUsed).toBe('l2');
    expect(topAwait.value).toBe('top-await-csp');

    // Repeated multi-statement `const a = 6; a * 7` MUST work twice (block-scoped, no global const clash!)
    const multi1 = (await hub.callTool('eval', {
      tabId: 10,
      expression: 'const a = 6; a * 7',
    })) as { value: unknown };
    const multi2 = (await hub.callTool('eval', {
      tabId: 10,
      expression: 'const a = 6; a * 7',
    })) as { value: unknown };
    expect(multi1.value).toBe(42);
    expect(multi2.value).toBe(42);

    // Function body with `return` + `args` + `brem` scratchpad
    const returnBody = (await hub.callTool('eval', {
      tabId: 10,
      expression: 'const x = await Promise.resolve(args[0]); brem.state.n = (brem.state.n || 0) + x; return brem.state.n;',
      args: [21],
    })) as { value: unknown };
    expect(returnBody.value).toBe(21);
    const scratchRead = (await hub.callTool('eval', {
      tabId: 10,
      expression: 'window.__brem.state.n * 2',
    })) as { value: unknown };
    expect(scratchRead.value).toBe(42);

    // Object literal, DOM Element, cyclic `window`, and colliding `__bremCdpOk` key
    expect(((await hub.callTool('eval', { tabId: 10, expression: '{ a: 1, b: 2 }' })) as { value: unknown }).value).toEqual({
      a: 1,
      b: 2,
    });
    expect(
      ((await hub.callTool('eval', { tabId: 10, expression: "document.querySelector('#main-heading')" })) as { value: unknown }).value,
    ).toEqual({ __element: 'h1', id: 'main-heading', text: 'Example Domain' });
    expect(
      ((await hub.callTool('eval', { tabId: 10, expression: 'window' })) as { value: unknown }).value,
    ).toBe(String(topWin));
    expect(
      (
        (await hub.callTool('eval', {
          tabId: 10,
          expression: '(() => { const o = {}; o.self = o; return o; })()',
        })) as { value: unknown }
      ).value,
    ).toBe('[object Object]');
    expect(
      ((await hub.callTool('eval', { tabId: 10, expression: '({ __bremCdpOk: false, keep: 1 })' })) as { value: unknown }).value,
    ).toEqual({ __bremCdpOk: false, keep: 1 });

    // Runtime errors & runtime SyntaxError (JSON.parse) execute ONCE without retrying!
    let cdpSideEffects = 0;
    (topWin as unknown as { __bumpCdp?: () => void }).__bumpCdp = () => {
      cdpSideEffects++;
    };
    await expect(
      hub.callTool('eval', { tabId: 10, expression: 'window.__bumpCdp(); nonExistentXYZ()' }),
    ).rejects.toThrow(/nonExistentXYZ/);
    expect(cdpSideEffects).toBe(1);

    cdpSideEffects = 0;
    await expect(
      hub.callTool('eval', { tabId: 10, expression: "(() => { window.__bumpCdp(); return JSON.parse('{bad'); })()" }),
    ).rejects.toThrow(/SyntaxError/);
    expect(cdpSideEffects).toBe(1);

    // Trusted Types `TypeError` also triggers auto-fallback to L2 CDP!
    cspMode = 'trusted-types';
    const ttRes = (await hub.callTool('eval', {
      tabId: 10,
      expression: 'document.title',
    })) as { engineUsed: string; value: unknown };
    expect(ttRes.engineUsed).toBe('l2');
    expect(ttRes.value).toBe('Example Domain');

    // Non-CSP custom `EvalError` on normal page MUST NOT fall back to L2 CDP (no duplicate execution!)
    cspMode = 'none';
    const cdpCallsBeforeCustomEvalErr = cdpEvalCalls;
    cdpSideEffects = 0;
    await expect(
      hub.callTool('eval', {
        tabId: 10,
        expression: '(() => { window.__bumpCdp(); throw new EvalError("custom app error"); })()',
      }),
    ).rejects.toThrow(/EvalError: custom app error/);
    expect(cdpSideEffects).toBe(1);
    expect(cdpEvalCalls).toBe(cdpCallsBeforeCustomEvalErr);

    // ── 2. Chrome MV3 `"message channel closed"` fast-unload recovery + scheme-less tab.title refresh ──
    simulateChannelClosedOnAct = true;
    const fastUnloadRes = (await hub.callTool('act', {
      tabId: 10,
      kind: 'click',
      locator: { css: '#fast-unload-link' },
    })) as { ok: boolean; url: string; title: string; diff?: { urlChanged: boolean } };
    expect(fastUnloadRes.ok).toBe(true);
    expect(fastUnloadRes.url).toBe('https://www.iana.org/fast-dest');
    // Live `snap.title` replaces Chrome's scheme-less transient `www.iana.org/fast-dest`!
    expect(fastUnloadRes.title).toBe('Fast Destination Title');
    expect(fastUnloadRes.diff?.urlChanged).toBe(true);

    // ── 3. Non-committing download (`Content-Disposition: attachment` + `ERR_ABORTED`) & HTTP 204 exit fast (<400ms, NOT 10s!) ──
    resetPage();
    tabs[0]!.url = 'https://example.com/';
    tabs[0]!.title = 'Example Domain';
    tabs[0]!.status = 'complete';
    tabs[0]!.pendingUrl = undefined;

    topWin.document.getElementById('dl-link')!.addEventListener('click', () => {
      setTimeout(() => {
        onBeforeRequestListener?.({
          requestId: 'dl-req-1',
          tabId: 10,
          timeStamp: performance.now(),
          method: 'GET',
          url: 'https://example.com/export.csv',
          type: 'main_frame',
        });
      }, 5);
      setTimeout(() => {
        onHeadersReceivedListener?.({
          requestId: 'dl-req-1',
          tabId: 10,
          statusCode: 200,
          type: 'main_frame',
          responseHeaders: [{ name: 'Content-Disposition', value: 'attachment; filename="export.csv"' }],
        });
        onErrorOccurredListener?.({
          requestId: 'dl-req-1',
          tabId: 10,
          timeStamp: performance.now(),
          method: 'GET',
          url: 'https://example.com/export.csv',
          type: 'main_frame',
          error: 'net::ERR_ABORTED',
        });
      }, 30);
    });

    const dlT0 = performance.now();
    const dlRes = (await hub.callTool('act', {
      tabId: 10,
      kind: 'click',
      locator: { css: '#dl-link' },
    })) as {
      ok: boolean;
      url: string;
      diff?: { urlChanged: boolean; addedElements: unknown[]; summary: string };
    };
    expect(performance.now() - dlT0).toBeLessThan(500);
    expect(dlRes.ok).toBe(true);
    expect(dlRes.url).toBe('https://example.com/');
    expect(dlRes.diff?.urlChanged).toBe(false);
    expect(dlRes.diff?.addedElements).toEqual([]);
    expect(dlRes.diff?.summary).toMatch(/did not commit|download|204|aborted/i);

    // HTTP 204 No Content also exits fast without hanging 10s
    topWin.document.getElementById('no-content-link')!.addEventListener('click', () => {
      setTimeout(() => {
        onBeforeRequestListener?.({
          requestId: 'req-204',
          tabId: 10,
          timeStamp: performance.now(),
          method: 'GET',
          url: 'https://example.com/ping',
          type: 'main_frame',
        });
      }, 5);
      setTimeout(() => {
        onCompletedListener?.({
          requestId: 'req-204',
          tabId: 10,
          timeStamp: performance.now(),
          method: 'GET',
          url: 'https://example.com/ping',
          type: 'main_frame',
          statusCode: 204,
        });
      }, 30);
    });

    const t204 = performance.now();
    const res204 = (await hub.callTool('act', {
      tabId: 10,
      kind: 'click',
      locator: { css: '#no-content-link' },
    })) as { ok: boolean; url: string; diff?: { urlChanged: boolean; summary: string } };
    expect(performance.now() - t204).toBeLessThan(500);
    expect(res204.ok).toBe(true);
    expect(res204.url).toBe('https://example.com/');
    expect(res204.diff?.urlChanged).toBe(false);
    expect(res204.diff?.summary).toMatch(/did not commit/i);

    // ── 4. Pre-existing streaming/stale `main_frame` does NOT poison subsequent non-navigating clicks ──
    onBeforeRequestListener?.({
      requestId: 'stale-streaming-main-1',
      tabId: 10,
      timeStamp: performance.now(),
      method: 'GET',
      url: 'https://example.com/',
      type: 'main_frame',
    });
    topWin.document.getElementById('plain-btn')!.addEventListener('click', () => {
      const done = topWin.document.createElement('button');
      done.textContent = 'Clicked Plain';
      topWin.document.querySelector('main')!.appendChild(done);
    });

    const staleT0 = performance.now();
    const staleClickRes = (await hub.callTool('act', {
      tabId: 10,
      kind: 'click',
      locator: { css: '#plain-btn' },
    })) as { ok: boolean; diff?: { urlChanged: boolean; summary: string } };
    expect(performance.now() - staleT0).toBeLessThan(300);
    expect(staleClickRes.ok).toBe(true);
    expect(staleClickRes.diff?.urlChanged).toBe(false);
    expect(staleClickRes.diff?.summary).toContain('Clicked Plain');

    // Clean up stale streaming request before next scenario
    onCompletedListener?.({
      requestId: 'stale-streaming-main-1',
      tabId: 10,
      timeStamp: performance.now(),
      method: 'GET',
      url: 'https://example.com/',
      type: 'main_frame',
      statusCode: 200,
    });

    // ── 5. Subframe (`<iframe>`) load does NOT falsely trigger main-frame navigation recovery ──
    topWin.document.getElementById('iframe-btn')!.addEventListener('click', () => {
      const tag = topWin.document.createElement('button');
      tag.textContent = 'Iframe Triggered';
      topWin.document.querySelector('main')!.appendChild(tag);
      onBeforeRequestListener?.({
        requestId: 'subframe-req-1',
        tabId: 10,
        timeStamp: performance.now(),
        method: 'GET',
        url: 'https://widget.example.com/embed',
        type: 'sub_frame',
      });
      tabs[0]!.status = 'loading';
      emitTabUpdated(10, { status: 'loading' });
      setTimeout(() => {
        onCompletedListener?.({
          requestId: 'subframe-req-1',
          tabId: 10,
          timeStamp: performance.now(),
          method: 'GET',
          url: 'https://widget.example.com/embed',
          type: 'sub_frame',
          statusCode: 200,
        });
        tabs[0]!.status = 'complete';
        emitTabUpdated(10, { status: 'complete' });
      }, 60);
    });

    const subRes = (await hub.callTool('act', {
      tabId: 10,
      kind: 'click',
      locator: { css: '#iframe-btn' },
    })) as { ok: boolean; diff?: { urlChanged: boolean; summary: string } };
    expect(subRes.ok).toBe(true);
    expect(subRes.diff?.urlChanged).toBe(false);
    expect(subRes.diff?.summary).toContain('Iframe Triggered');
    expect(subRes.diff?.summary).not.toContain('Reloaded');

    // ── 6. `<a href>` with `event.stopPropagation()` (without `preventDefault()`) in `flow` (`diff: false`) still waits for delayed nav! ──
    topWin.document.getElementById('stop-prop-link')!.addEventListener('click', (ev) => {
      ev.stopPropagation();
      setTimeout(() => {
        onBeforeRequestListener?.({
          requestId: 'stop-prop-nav-1',
          tabId: 10,
          timeStamp: performance.now(),
          method: 'GET',
          url: 'https://iana.org/domains/example',
          type: 'main_frame',
        });
        tabs[0]!.status = 'loading';
        tabs[0]!.pendingUrl = 'https://iana.org/domains/example';
        emitTabUpdated(10, { status: 'loading' });
      }, 25);
      setTimeout(() => {
        tabs[0]!.url = 'https://www.iana.org/help/example-domains';
        tabs[0]!.pendingUrl = undefined;
        tabs[0]!.title = 'Example Domains';
        topWin.happyDOM.setURL('https://www.iana.org/help/example-domains');
        topWin.document.title = 'Example Domains';
        topWin.document.body.innerHTML = '<main><h1>Example Domains</h1></main>';
        onCompletedListener?.({
          requestId: 'stop-prop-nav-1',
          tabId: 10,
          timeStamp: performance.now(),
          method: 'GET',
          url: 'https://www.iana.org/help/example-domains',
          type: 'main_frame',
          statusCode: 200,
        });
        tabs[0]!.status = 'complete';
        emitTabUpdated(10, { url: 'https://www.iana.org/help/example-domains', status: 'complete' });
      }, 180);
    });

    const stopPropFlow = (await hub.callTool('flow', {
      tabId: 10,
      steps: [
        { op: 'act', kind: 'click', locator: { css: '#stop-prop-link' } },
        { op: 'assert', urlContains: 'iana.org/help/example-domains', text: 'Example Domains' },
      ],
    })) as { ok: boolean; completedSteps: number };
    expect(stopPropFlow.ok).toBe(true);
    expect(stopPropFlow.completedSteps).toBe(2);

    await coordinator.dispose();
  });

  it('uploads to hidden Semi Design / Ant Design / Element UI & Shadow DOM <input type="file"> across L1, L2 CDP, and flow', async () => {
    const { realpathSync, writeFileSync } = await import('node:fs');
    const coverFile = join(tempHome, 'thumb-cover.png');
    writeFileSync(coverFile, 'png-cover-bytes');
    const canonicalCoverFile = realpathSync(coverFile);

    topWin.happyDOM.setURL('https://creator.douyin.example/creator-micro/content/post/video');
    topWin.document.title = '抖音创作者中心';
    topWin.document.body.innerHTML = `
      <main>
        <input id="main-video-file" type="file" accept="video/*" />
        <button id="open-cover-btn" type="button">设置封面</button>
        <div class="ant-upload">
          <input id="ant-hidden-input" type="file" accept="image/*" style="display: none;" />
          <button id="ant-trigger" type="button">Ant Upload</button>
        </div>
        <div class="el-upload">
          <input id="el-hidden-input" class="el-upload__input" type="file" name="el_cover" />
          <button id="el-trigger" type="button">Element Upload</button>
        </div>
        <div id="shadow-uploader" style="opacity: 0"></div>
        <div id="backend-shadow-uploader" style="opacity: 0"></div>
      </main>
      <div class="semi-modal-wrap" style="display: none">
        <div role="dialog" aria-modal="true" class="semi-modal">
          <div class="semi-upload" style="opacity: 0">
            <input id="closed-semi-input" type="file" class="semi-upload-hidden-input" accept="image/*" style="display: none !important" />
          </div>
        </div>
      </div>
    `;

    // Element UI stylesheet-hidden input simulated via checkVisibility() => false
    const elHiddenInput = topWin.document.getElementById('el-hidden-input') as HTMLInputElement & {
      checkVisibility?: () => boolean;
    };
    elHiddenInput.checkVisibility = () => false;

    const antHiddenInput = topWin.document.getElementById('ant-hidden-input') as HTMLInputElement;
    let antUploadedName = '';
    antHiddenInput.addEventListener('change', () => {
      antUploadedName = antHiddenInput.files?.[0]?.name ?? '';
    });

    let elUploadedName = '';
    elHiddenInput.addEventListener('change', () => {
      elUploadedName = elHiddenInput.files?.[0]?.name ?? '';
    });

    // Shadow DOM hidden file input
    const shadowHost = topWin.document.getElementById('shadow-uploader')!;
    const shadowRoot = shadowHost.attachShadow({ mode: 'open' });
    shadowRoot.innerHTML = `<input id="shadow-cover-input" class="shadow-cover-file" type="file" style="display: none !important" />`;
    const shadowCoverInput = shadowRoot.getElementById('shadow-cover-input') as HTMLInputElement;

    // Second Shadow DOM hidden file input simulating CDP pierced node returning nodeId: 0 + backendNodeId
    const backendShadowHost = topWin.document.getElementById('backend-shadow-uploader')!;
    const backendShadowRoot = backendShadowHost.attachShadow({ mode: 'open' });
    backendShadowRoot.innerHTML = `<input id="backend-shadow-input" class="backend-shadow-file" type="file" style="display: none !important" />`;
    const backendShadowInput = backendShadowRoot.getElementById(
      'backend-shadow-input',
    ) as HTMLInputElement;

    // Clicking "设置封面" opens the Semi Design cover modal dynamically!
    let semiCoverInput: (HTMLInputElement & { checkVisibility?: () => boolean }) | null = null;
    topWin.document.getElementById('open-cover-btn')!.addEventListener('click', () => {
      const modal = topWin.document.createElement('div');
      modal.className = 'semi-modal';
      modal.setAttribute('role', 'dialog');
      modal.setAttribute('aria-modal', 'true');
      modal.setAttribute('aria-label', '设置封面');
      modal.innerHTML = `
        <div class="semi-modal-content">
          <div class="semi-upload upload-BvM5FF" style="opacity: 0">
            <input
              id="semi-cover-input"
              type="file"
              class="semi-upload-hidden-input"
              accept="image/*"
              style="display: none !important"
            />
            <div class="semi-upload-add">上传封面</div>
          </div>
          <button id="cover-done-btn" type="button">完成</button>
        </div>
      `;
      topWin.document.body.appendChild(modal);
      const wrap = modal.querySelector('.semi-upload') as HTMLElement & {
        checkVisibility?: () => boolean;
      };
      semiCoverInput = modal.querySelector('.semi-upload-hidden-input') as HTMLInputElement & {
        checkVisibility?: () => boolean;
      };
      wrap.checkVisibility = () => false;
      semiCoverInput.checkVisibility = () => false;
    });

    const storageData: Record<string, unknown> = {
      brem_settings_v1: {
        profileId: 'Profile-upload1',
        label: 'upload-chrome',
        pairingToken: 'tok_upload',
        paired: true,
        hubHost: '127.0.0.1',
        hubPort: hub.port,
        blocklist: ['*.1password.com'],
        autoMuteBackground: true,
        enableTabGrouping: false,
        enableL2Cdp: true,
      },
    };

    const tabs = [
      {
        id: 10,
        windowId: 1,
        index: 0,
        title: '抖音创作者中心',
        url: 'https://creator.douyin.example/creator-micro/content/post/video',
        active: true,
        status: 'complete',
        mutedInfo: { muted: false },
        groupId: -1,
      },
    ];

    const cdpCalls: Array<{ method: string; params: Record<string, unknown> }> = [];
    const mainVideoInput = topWin.document.getElementById('main-video-file')!;
    let uiListener:
      | ((msg: unknown, sender: unknown, sendResponse: (res: unknown) => void) => boolean)
      | null = null;

    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    (globalThis as any).chrome = {
      runtime: {
        getManifest: () => ({ permissions: ['tabs', 'scripting', 'storage', 'debugger'] }),
        onMessage: {
          addListener: (
            fn: (msg: unknown, sender: unknown, sendResponse: (res: unknown) => void) => boolean,
          ) => {
            uiListener = fn;
          },
        },
        sendMessage: async () => undefined,
      },
      storage: {
        local: {
          get: async (k: string) => ({ [k]: storageData[k] }),
          set: async (obj: Record<string, unknown>) => Object.assign(storageData, obj),
        },
      },
      permissions: {
        contains: async () => true,
      },
      tabs: {
        query: async () => tabs,
        get: async () => tabs[0],
        update: async () => tabs[0],
        onCreated: { addListener: () => undefined },
        onActivated: { addListener: () => undefined },
        onRemoved: { addListener: () => undefined },
        onUpdated: { addListener: () => undefined },
        sendMessage: async (_tabId: number, req: ContentScriptRequest) =>
          handleContentRequest(topWin.document as unknown as Document, req),
      },
      scripting: {
        executeScript: async () => [{ frameId: 0, result: null }],
      },
      debugger: {
        onDetach: { addListener: () => undefined },
        attach: async () => undefined,
        detach: async () => undefined,
        sendCommand: async (_target: unknown, method: string, params: Record<string, unknown>) => {
          cdpCalls.push({ method, params });
          if (method === 'DOM.getDocument') {
            if (params.pierce) {
              const shadowTag = shadowCoverInput.getAttribute('data-brem-l2-id');
              const backendShadowTag = backendShadowInput.getAttribute('data-brem-l2-id');
              return {
                root: {
                  nodeId: 1,
                  nodeName: '#document',
                  children: [
                    {
                      nodeId: 2,
                      nodeName: 'DIV',
                      shadowRoots: [
                        {
                          nodeId: 3,
                          nodeName: '#document-fragment',
                          children: [
                            {
                              nodeId: 555,
                              nodeName: 'INPUT',
                              attributes: [
                                'type',
                                'file',
                                ...(shadowTag ? ['data-brem-l2-id', shadowTag] : []),
                              ],
                            },
                            {
                              nodeId: 0,
                              backendNodeId: 777,
                              nodeName: 'INPUT',
                              attributes: [
                                'TYPE',
                                'file',
                                ...(backendShadowTag ? ['data-brem-l2-id', backendShadowTag] : []),
                              ],
                            },
                          ],
                        },
                      ],
                    },
                  ],
                },
              };
            }
            return { root: { nodeId: 1 } };
          }
          if (method === 'DOM.querySelector') {
            const sel = String(params.selector || '');
            const matched = topWin.document.querySelector(sel);
            if (matched === semiCoverInput && semiCoverInput) return { nodeId: 333 };
            if (matched === mainVideoInput) return { nodeId: 111 };
            return { nodeId: 0 };
          }
          return {};
        },
      },
    };

    const coordinator = new ExtensionBackgroundCoordinator();
    await coordinator.init();
    await new Promise((r) => setTimeout(r, 60));

    await new Promise<void>((resolve) => {
      uiListener!({ type: 'ui:pair_approve' }, {}, () => resolve());
    });

    // 1. Flow: click "设置封面" -> wait directly on hidden Semi Design file input (ignoring earlier closed modal!)
    //    -> assert fileinput role -> L2 upload to hidden Semi Design cover input
    //    -> L1 upload to hidden Ant Design & Element UI inputs -> snapshot verifies overlay fileinput!
    const flowRes = (await hub.callTool('flow', {
      tabId: 10,
      steps: [
        { op: 'act', kind: 'click', locator: { css: '#open-cover-btn' } },
        { op: 'wait', selector: 'input.semi-upload-hidden-input' },
        { op: 'assert', role: 'fileinput', text: 'image/*' },
        {
          op: 'act',
          kind: 'upload',
          engine: 'l2',
          locator: { css: 'input.semi-upload-hidden-input' },
          files: [coverFile],
        },
        {
          op: 'act',
          kind: 'upload',
          engine: 'l1',
          locator: { css: '.ant-upload input[type="file"]' },
          files: [coverFile],
        },
        {
          op: 'act',
          kind: 'upload',
          engine: 'l1',
          locator: { css: 'input.el-upload__input' },
          files: [coverFile],
        },
      ],
      finalSnapshot: true,
    })) as { ok: boolean; completedSteps: number; snapshot?: { tree: string } };

    expect(flowRes.ok).toBe(true);
    expect(flowRes.completedSteps).toBe(6);
    expect(flowRes.snapshot?.tree).toContain('[Overlay / Dialog');
    expect(flowRes.snapshot?.tree).toContain('fileinput "image/*"');

    // L2 CDP targeted the hidden Semi Design cover input (nodeId 333), NOT main video input (111), and cleaned up data-brem-l2-id!
    const semiSetFiles = cdpCalls.find(
      (c) => c.method === 'DOM.setFileInputFiles' && c.params.nodeId === 333,
    );
    expect(semiSetFiles?.params.files).toEqual([canonicalCoverFile]);
    expect(semiCoverInput!.hasAttribute('data-brem-l2-id')).toBe(false);

    // L1 uploads hydrated base64 via Hub and populated Ant Design & Element UI hidden inputs!
    expect(antUploadedName).toBe('thumb-cover.png');
    expect(elUploadedName).toBe('thumb-cover.png');

    // 2. Direct L2 act upload targeting hidden file input inside open Shadow DOM falls back to DOM.getDocument({ depth: -1, pierce: true })!
    const shadowUploadRes = (await hub.callTool('act', {
      tabId: 10,
      kind: 'upload',
      engine: 'l2',
      locator: { css: 'input.shadow-cover-file' },
      files: [coverFile],
    })) as { ok: boolean; engineUsed: string };
    expect(shadowUploadRes.ok).toBe(true);
    expect(shadowUploadRes.engineUsed).toBe('l2');
    const shadowSetFiles = cdpCalls.find(
      (c) => c.method === 'DOM.setFileInputFiles' && c.params.nodeId === 555,
    );
    expect(shadowSetFiles?.params.files).toEqual([canonicalCoverFile]);
    expect(shadowCoverInput.hasAttribute('data-brem-l2-id')).toBe(false);

    // 2b. L2 CDP pierced upload also succeeds via backendNodeId when pierced DOM node has nodeId === 0!
    const backendShadowRes = (await hub.callTool('act', {
      tabId: 10,
      kind: 'upload',
      engine: 'l2',
      locator: { css: 'input.backend-shadow-file' },
      files: [coverFile],
    })) as { ok: boolean; engineUsed: string };
    expect(backendShadowRes.ok).toBe(true);
    expect(backendShadowRes.engineUsed).toBe('l2');
    const backendSetFiles = cdpCalls.find(
      (c) => c.method === 'DOM.setFileInputFiles' && c.params.backendNodeId === 777,
    );
    expect(backendSetFiles?.params.files).toEqual([canonicalCoverFile]);
    expect(backendShadowInput.hasAttribute('data-brem-l2-id')).toBe(false);

    // 3. Direct L2 act upload targeting a visible non-file button fails cleanly before DOM.setFileInputFiles!
    const setFilesBefore = cdpCalls.filter((c) => c.method === 'DOM.setFileInputFiles').length;
    await expect(
      hub.callTool('act', {
        tabId: 10,
        kind: 'upload',
        engine: 'l2',
        locator: { css: '#cover-done-btn' },
        files: [coverFile],
      }),
    ).rejects.toThrow(/must be `<input type="file">`/i);
    expect(cdpCalls.filter((c) => c.method === 'DOM.setFileInputFiles').length).toBe(setFilesBefore);

    await coordinator.dispose();
  });

  it('auto-prefers L2 CDP for file uploads (act & flow), falls back to L1 on disabled/restricted CDP, and respects strict l1/l2 modes', async () => {
    const { realpathSync, writeFileSync } = await import('node:fs');
    const sizedHome = mkdtempSync(join(tmpdir(), 'brem-coord-upload-auto-'));
    const sizedHub = createHubServer({
      homeDir: sizedHome,
      port: 0,
      uploadMaxInlineBytes: 16,
      uploadMaxTotalInlineBytes: 24,
    });
    await sizedHub.start();

    const smallCover = join(sizedHome, 'cover.png');
    const largeVideo = join(sizedHome, 'douyin-main.mp4');
    writeFileSync(smallCover, 'png-bytes'); // 9 bytes (<= 16)
    writeFileSync(largeVideo, '0123456789abcdef0123456789abcdef'); // 32 bytes (> 16)
    const canonicalCover = realpathSync(smallCover);
    const canonicalVideo = realpathSync(largeVideo);

    topWin.happyDOM.setURL('https://creator.douyin.example/creator-micro/content/upload');
    topWin.document.title = '发布视频';
    topWin.document.body.innerHTML = `
      <main>
        <input id="video-input" type="file" accept="video/*" style="display: none" />
        <input id="cover-input" type="file" accept="image/*" style="display: none" />
        <button id="plain-btn" type="button">发布</button>
      </main>
    `;
    subFrameWin.document.body.innerHTML = `
      <input id="oopif-file" type="file" accept="image/*" style="display: none" />
    `;

    const videoInput = topWin.document.getElementById('video-input') as HTMLInputElement;
    const coverInput = topWin.document.getElementById('cover-input') as HTMLInputElement;
    const oopifInput = subFrameWin.document.getElementById('oopif-file') as HTMLInputElement;

    let videoL1Events = 0;
    let videoL1Name = '';
    videoInput.addEventListener('change', () => {
      videoL1Events++;
      videoL1Name = videoInput.files?.[0]?.name ?? '';
    });

    let coverL1Events = 0;
    let coverL1Name = '';
    coverInput.addEventListener('change', () => {
      coverL1Events++;
      coverL1Name = coverInput.files?.[0]?.name ?? '';
    });

    let oopifL1Name = '';
    oopifInput.addEventListener('change', () => {
      oopifL1Name = oopifInput.files?.[0]?.name ?? '';
    });

    const storageData: Record<string, unknown> = {
      brem_settings_v1: {
        profileId: 'Profile-autol2',
        label: 'auto-l2-upload',
        pairingToken: 'tok_autol2',
        paired: true,
        hubHost: '127.0.0.1',
        hubPort: sizedHub.port,
        blocklist: [],
        autoMuteBackground: true,
        enableTabGrouping: false,
        enableL2Cdp: true,
      },
    };

    const tabs = [
      {
        id: 10,
        windowId: 1,
        index: 0,
        title: '发布视频',
        url: 'https://creator.douyin.example/creator-micro/content/upload',
        active: true,
        status: 'complete',
        mutedInfo: { muted: false },
        groupId: -1,
      },
    ];

    let uiListener:
      | ((msg: unknown, sender: unknown, sendResponse: (res: unknown) => void) => boolean)
      | null = null;
    const sendUi = (msg: Record<string, unknown>) =>
      new Promise<Record<string, unknown>>((resolve) => {
        uiListener!(msg, {}, (res) => resolve(res as Record<string, unknown>));
      });

    let attachCalls = 0;
    let attachFailure: Error | null = null;
    let setFilesFailure: Error | null = null;
    let onDetachListener: ((source: { tabId?: number }, reason: string) => void) | null = null;
    const cdpCalls: Array<{ method: string; params: Record<string, unknown> }> = [];
    const prepareL2Payloads: Array<Record<string, unknown>> = [];
    let frameProbeCalls = 0;

    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    (globalThis as any).chrome = {
      runtime: {
        getURL: () => 'chrome-extension://coordtestext1234/',
        getManifest: () => ({ permissions: ['tabs', 'scripting', 'storage', 'debugger'] }),
        onMessage: {
          addListener: (fn: typeof uiListener) => {
            uiListener = fn;
          },
        },
        sendMessage: async () => undefined,
      },
      alarms: { create: () => undefined, onAlarm: { addListener: () => undefined } },
      permissions: { contains: async () => true },
      storage: {
        local: {
          get: async (k: string) => ({ [k]: storageData[k] }),
          set: async (obj: Record<string, unknown>) => Object.assign(storageData, obj),
        },
      },
      webRequest: {
        onBeforeRequest: { addListener: () => undefined },
        onCompleted: { addListener: () => undefined },
        onErrorOccurred: { addListener: () => undefined },
      },
      tabs: {
        query: async () => tabs,
        get: async () => tabs[0],
        update: async () => tabs[0],
        onCreated: { addListener: () => undefined },
        onActivated: { addListener: () => undefined },
        onRemoved: { addListener: () => undefined },
        onUpdated: { addListener: () => undefined, removeListener: () => undefined },
        sendMessage: async (_tabId: number, req: ContentScriptRequest, opts?: { frameId?: number }) => {
          if (req.type === 'brem:prepare_l2') {
            prepareL2Payloads.push(req.args as unknown as Record<string, unknown>);
          }
          if (req.type === 'brem:emit_frame_probe' || req.type === 'brem:read_frame_probe') {
            frameProbeCalls++;
          }
          const doc = (opts?.frameId === 2 ? subFrameWin.document : topWin.document) as unknown as Document;
          return handleContentRequest(doc, req);
        },
      },
      scripting: {
        executeScript: async () => [
          { frameId: 0, result: tabs[0]!.url },
          { frameId: 2, result: 'https://upload-widget.other-origin.example/frame' },
        ],
      },
      debugger: {
        onDetach: {
          addListener: (fn: (source: { tabId?: number }, reason: string) => void) => {
            onDetachListener = fn;
          },
        },
        attach: async () => {
          attachCalls++;
          if (attachFailure) {
            throw attachFailure;
          }
        },
        detach: async () => undefined,
        sendCommand: async (_target: unknown, method: string, params: Record<string, unknown>) => {
          cdpCalls.push({ method, params });
          if (method === 'DOM.getDocument') {
            return { root: { nodeId: 1 } };
          }
          if (method === 'DOM.querySelector') {
            const sel = String(params.selector || '');
            const matched = topWin.document.querySelector(sel);
            if (matched === videoInput) return { nodeId: 101 };
            if (matched === coverInput) return { nodeId: 202 };
            return { nodeId: 0 };
          }
          if (method === 'DOM.setFileInputFiles' && setFilesFailure) {
            throw setFilesFailure;
          }
          return {};
        },
      },
    };

    const coordinator = new ExtensionBackgroundCoordinator();
    try {
      await coordinator.init();
      await new Promise((r) => setTimeout(r, 60));
      await sendUi({ type: 'ui:pair_approve' });

      // 1. Default (omitted engine) + enableL2Cdp=true -> automatically prefers L2 CDP!
      //    Also verifies `brem:prepare_l2` strips `uploadedFiles` so base64 isn't redundantly sent to content script.
      const defaultAutoRes = (await sizedHub.callTool('act', {
        tabId: 10,
        kind: 'upload',
        locator: { css: '#cover-input' },
        files: [smallCover],
      })) as { ok: boolean; engineUsed: string };
      expect(defaultAutoRes.ok).toBe(true);
      expect(defaultAutoRes.engineUsed).toBe('l2');
      expect(coverL1Events).toBe(0);
      expect(coverInput.hasAttribute('data-brem-l2-id')).toBe(false);
      expect(prepareL2Payloads.at(-1)?.uploadedFiles).toBeUndefined();
      expect(cdpCalls.at(-1)).toMatchObject({
        method: 'DOM.setFileInputFiles',
        params: { nodeId: 202, files: [canonicalCover] },
      });

      // 2. Explicit engine="auto" + large video (> L1 inline cap) + enableL2Cdp=true -> succeeds via L2 CDP without hitting L1 cap!
      const largeAutoRes = (await sizedHub.callTool('act', {
        tabId: 10,
        kind: 'upload',
        engine: 'auto',
        locator: { css: '#video-input' },
        files: [largeVideo],
      })) as { ok: boolean; engineUsed: string };
      expect(largeAutoRes.ok).toBe(true);
      expect(largeAutoRes.engineUsed).toBe('l2');
      expect(videoL1Events).toBe(0);
      expect(videoInput.hasAttribute('data-brem-l2-id')).toBe(false);
      expect(cdpCalls.at(-1)).toMatchObject({
        method: 'DOM.setFileInputFiles',
        params: { nodeId: 101, files: [canonicalVideo] },
      });

      // 3. Explicit engine="l1" + enableL2Cdp=true -> strictly stays on L1 (zero new CDP calls!)
      const cdpBeforeStrictL1 = cdpCalls.length;
      const strictL1Res = (await sizedHub.callTool('act', {
        tabId: 10,
        kind: 'upload',
        engine: 'l1',
        locator: { css: '#cover-input' },
        files: [smallCover],
      })) as { ok: boolean; engineUsed: string };
      expect(strictL1Res.ok).toBe(true);
      expect(strictL1Res.engineUsed).toBe('l1');
      expect(cdpCalls.length).toBe(cdpBeforeStrictL1);
      expect(coverL1Events).toBe(1);
      expect(coverL1Name).toBe('cover.png');

      // 4. Non-upload act (click) with omitted engine + enableL2Cdp=true -> STILL strictly L1 (zero new CDP calls!)
      const cdpBeforeClick = cdpCalls.length;
      const clickRes = (await sizedHub.callTool('act', {
        tabId: 10,
        kind: 'click',
        locator: { css: '#plain-btn' },
      })) as { ok: boolean; engineUsed: string };
      expect(clickRes.ok).toBe(true);
      expect(clickRes.engineUsed).toBe('l1');
      expect(cdpCalls.length).toBe(cdpBeforeClick);

      // 5. Missing/non-matching locator, non-file element, AND omitted ref+locator in auto/l2/l1 -> fail cleanly BEFORE CDP attach (never masked!)
      const cdpBeforeMissing = cdpCalls.length;
      const attachBeforeMissing = attachCalls;
      await expect(
        sizedHub.callTool('act', {
          tabId: 10,
          kind: 'upload',
          engine: 'auto',
          locator: { css: '#does-not-exist' },
          files: [smallCover],
        }),
      ).rejects.toThrow(/matched locator/i);
      await expect(
        sizedHub.callTool('act', {
          tabId: 10,
          kind: 'upload',
          engine: 'auto',
          locator: { css: '#plain-btn' },
          files: [smallCover],
        }),
      ).rejects.toThrow(/must be `<input type="file">`/i);
      for (const eng of [undefined, 'auto', 'l1', 'l2'] as const) {
        await expect(
          sizedHub.callTool('act', {
            tabId: 10,
            kind: 'upload',
            ...(eng ? { engine: eng } : {}),
            files: [smallCover],
          }),
        ).rejects.toThrow(/requires either `ref`.*or `locator`/i);
      }
      expect(cdpCalls.length).toBe(cdpBeforeMissing);
      expect(attachCalls).toBe(attachBeforeMissing);

      // 6. CDP attach failure in engine="auto" (e.g. DevTools detached session & another debugger is attached) -> cleans up data-brem-l2-id & falls back to L1!
      onDetachListener?.({ tabId: 10 }, 'replaced_with_devtools');
      attachFailure = new Error('Another debugger is already attached to the tab with id: 10.');
      const fallbackAttachRes = (await sizedHub.callTool('act', {
        tabId: 10,
        kind: 'upload',
        engine: 'auto',
        locator: { css: '#cover-input' },
        files: [smallCover],
      })) as { ok: boolean; engineUsed: string };
      expect(fallbackAttachRes.ok).toBe(true);
      expect(fallbackAttachRes.engineUsed).toBe('l1');
      expect(coverL1Events).toBe(2);
      expect(coverInput.hasAttribute('data-brem-l2-id')).toBe(false);

      // 6a. Same attach failure inside a `flow` upload step (engine="auto") -> falls back cleanly to L1 AND logs 'l1' telemetry (NOT 'l2')!
      const fallbackFlowRes = (await sizedHub.callTool('flow', {
        tabId: 10,
        steps: [
          { op: 'act', kind: 'upload', engine: 'auto', locator: { css: '#cover-input' }, files: [smallCover] },
        ],
        finalSnapshot: false,
      })) as { ok: boolean; steps: Array<{ engineUsed?: string }> };
      expect(fallbackFlowRes.ok).toBe(true);
      expect(fallbackFlowRes.steps[0]?.engineUsed).toBe('l1');
      expect(coverL1Events).toBe(3);
      const uiAfterFallbackFlow = await coordinator.getUiState();
      expect(uiAfterFallbackFlow.logs[0]?.tool).toBe('flow');
      expect(uiAfterFallbackFlow.logs[0]?.engine).toBe('l1');

      // 6b. Same attach failure on a LARGE video (no uploadedFiles available) -> surfaces real CDP attach error cleanly!
      await expect(
        sizedHub.callTool('act', {
          tabId: 10,
          kind: 'upload',
          engine: 'auto',
          locator: { css: '#video-input' },
          files: [largeVideo],
        }),
      ).rejects.toThrow(/Another debugger is already attached/i);
      expect(videoInput.hasAttribute('data-brem-l2-id')).toBe(false);

      // 6c. Same attach failure with strict engine="l2" -> MUST NOT downgrade to L1!
      await expect(
        sizedHub.callTool('act', {
          tabId: 10,
          kind: 'upload',
          engine: 'l2',
          locator: { css: '#cover-input' },
          files: [smallCover],
        }),
      ).rejects.toThrow(/Another debugger is already attached/i);
      expect(coverL1Events).toBe(3);

      // 6d. Dead-target attach error ("No target with given id") MUST NOT attempt L1 fallback!
      attachFailure = new Error('No target with given id');
      await expect(
        sizedHub.callTool('act', {
          tabId: 10,
          kind: 'upload',
          engine: 'auto',
          locator: { css: '#cover-input' },
          files: [smallCover],
        }),
      ).rejects.toThrow(/No target with given id/i);
      expect(coverL1Events).toBe(3);
      attachFailure = null;

      // 7. CDP restriction during DOM.setFileInputFiles in engine="auto" -> falls back to L1!
      setFilesFailure = new Error('Not allowed: restricted target');
      const fallbackSetFilesRes = (await sizedHub.callTool('act', {
        tabId: 10,
        kind: 'upload',
        engine: 'auto',
        locator: { css: '#cover-input' },
        files: [smallCover],
      })) as { ok: boolean; engineUsed: string };
      expect(fallbackSetFilesRes.ok).toBe(true);
      expect(fallbackSetFilesRes.engineUsed).toBe('l1');
      expect(coverL1Events).toBe(4);
      expect(coverInput.hasAttribute('data-brem-l2-id')).toBe(false);
      setFilesFailure = null;

      // 8. Cross-origin OOPIF upload (`@f2:e1`) with engine="auto": skips unnecessary coordinate frame probe,
      //    and since top-level CDP cannot pierce OOPIF -> falls back cleanly to L1 in frameId=2!
      const oopifSnap = (await handleContentRequest(subFrameWin.document as unknown as Document, {
        type: 'brem:snapshot',
        frameId: 2,
        tabId: 10,
        args: { mode: 'interactive', scope: 'all', limit: 20, depth: 10, includeFrames: false },
      })) as { tree: string };
      expect(oopifSnap.tree).toContain('@f2:e1');
      const probesBeforeOopif = frameProbeCalls;
      const oopifRes = (await sizedHub.callTool('act', {
        tabId: 10,
        kind: 'upload',
        ref: '@f2:e1',
        files: [smallCover],
      })) as { ok: boolean; engineUsed: string };
      expect(oopifRes.ok).toBe(true);
      expect(oopifRes.engineUsed).toBe('l1');
      expect(oopifL1Name).toBe('cover.png');
      expect(oopifInput.hasAttribute('data-brem-l2-id')).toBe(false);
      expect(frameProbeCalls).toBe(probesBeforeOopif);

      // 9. `flow` with upload steps when L2 is enabled: default/auto uses L2 (including large video!), strict l1 uses L1!
      const flowL2Res = (await sizedHub.callTool('flow', {
        tabId: 10,
        steps: [
          { op: 'act', kind: 'upload', locator: { css: '#video-input' }, files: [largeVideo] },
          { op: 'act', kind: 'upload', engine: 'auto', locator: { css: '#cover-input' }, files: [smallCover] },
          { op: 'act', kind: 'upload', engine: 'l1', locator: { css: '#cover-input' }, files: [smallCover] },
        ],
        finalSnapshot: false,
      })) as {
        ok: boolean;
        completedSteps: number;
        steps: Array<{ op: string; kind?: string; engineUsed?: string }>;
      };
      expect(flowL2Res.ok).toBe(true);
      expect(flowL2Res.completedSteps).toBe(3);
      expect(flowL2Res.steps[0]?.engineUsed).toBe('l2');
      expect(flowL2Res.steps[1]?.engineUsed).toBe('l2');
      expect(flowL2Res.steps[2]?.engineUsed).toBe('l1');
      expect(coverL1Events).toBe(5);
      const uiAfterL2Flow = await coordinator.getUiState();
      expect(uiAfterL2Flow.logs[0]?.tool).toBe('flow');
      expect(uiAfterL2Flow.logs[0]?.engine).toBe('l2');

      // 10. Toggle L2 CDP OFF via UI -> syncs cdpAvailable=false to Hub -> auto uploads use L1 & strict l2 throws!
      await sendUi({ type: 'ui:update_settings', patch: { enableL2Cdp: false } });
      await new Promise((r) => setTimeout(r, 40));

      const attachBeforeDisabled = attachCalls;
      const cdpBeforeDisabled = cdpCalls.length;

      // 10a. act upload with omitted engine & engine="auto" -> falls back to L1!
      const disabledDefaultRes = (await sizedHub.callTool('act', {
        tabId: 10,
        kind: 'upload',
        locator: { css: '#cover-input' },
        files: [smallCover],
      })) as { ok: boolean; engineUsed: string };
      expect(disabledDefaultRes.ok).toBe(true);
      expect(disabledDefaultRes.engineUsed).toBe('l1');
      expect(coverL1Events).toBe(6);

      const disabledAutoRes = (await sizedHub.callTool('act', {
        tabId: 10,
        kind: 'upload',
        engine: 'auto',
        locator: { css: '#cover-input' },
        files: [smallCover],
      })) as { ok: boolean; engineUsed: string };
      expect(disabledAutoRes.ok).toBe(true);
      expect(disabledAutoRes.engineUsed).toBe('l1');
      expect(coverL1Events).toBe(7);

      // 10b. flow upload with omitted engine -> uses L1!
      const flowL1Res = (await sizedHub.callTool('flow', {
        tabId: 10,
        steps: [{ op: 'act', kind: 'upload', locator: { css: '#cover-input' }, files: [smallCover] }],
        finalSnapshot: false,
      })) as {
        ok: boolean;
        steps: Array<{ engineUsed?: string }>;
      };
      expect(flowL1Res.ok).toBe(true);
      expect(flowL1Res.steps[0]?.engineUsed).toBe('l1');
      expect(coverL1Events).toBe(8);

      // 10c. strict engine="l2" when L2 is disabled -> throws clear error (no silent downgrade to L1!)
      await expect(
        sizedHub.callTool('act', {
          tabId: 10,
          kind: 'upload',
          engine: 'l2',
          locator: { css: '#cover-input' },
          files: [smallCover],
        }),
      ).rejects.toThrow(/L2 CDP engine is unavailable/i);
      const flowStrictL2Fail = (await sizedHub.callTool('flow', {
        tabId: 10,
        steps: [
          { op: 'act', kind: 'upload', engine: 'l2', locator: { css: '#cover-input' }, files: [smallCover] },
        ],
        finalSnapshot: false,
      })) as { ok: boolean; error?: string };
      expect(flowStrictL2Fail.ok).toBe(false);
      expect(flowStrictL2Fail.error).toMatch(/L2 CDP engine is unavailable/i);

      // Zero debugger attach / CDP commands occurred while L2 was disabled!
      expect(attachCalls).toBe(attachBeforeDisabled);
      expect(cdpCalls.length).toBe(cdpBeforeDisabled);
      expect(coverL1Events).toBe(8);
      expect(videoL1Name).toBe('');
    } finally {
      await coordinator.dispose();
      await sizedHub.stop();
      rmSync(sizedHome, { recursive: true, force: true });
    }
  });
});
