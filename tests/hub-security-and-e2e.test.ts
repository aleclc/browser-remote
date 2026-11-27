import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { connect as netConnect } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { WebSocket } from 'ws';
import { Window } from 'happy-dom';
import { TrustStore, createHubServer, type HubServerInstance } from '@browser-remote/hub';
import { HubClient } from '@browser-remote/cli';
import { handleContentRequest } from '../packages/extension/src/core/content-handler.js';
import type { HubToExtensionFrame } from '@browser-remote/protocol';

interface SimulatedBrowserExt {
  ws: WebSocket;
  win: Window;
  close(): Promise<void>;
  triggerKillSwitch(): void;
}

async function connectSimulatedExtension(params: {
  port: number;
  origin: string;
  profileId: string;
  label: string;
  pairingToken: string;
  autoApprovePair?: boolean;
  cdpAvailable?: boolean;
  blocklist?: string[];
  initialHtml?: string;
  initialUrl?: string;
}): Promise<SimulatedBrowserExt> {
  const win = new Window({ url: params.initialUrl ?? 'https://shop.example.com/products' });
  win.document.title = 'Example Shop';
  win.document.body.innerHTML =
    params.initialHtml ??
    `
    <main>
      <h1>Products</h1>
      <input id="q" placeholder="Search items" value="" />
      <input id="avatar" type="file" />
      <button id="search-btn">Search</button>
    </main>
  `;

  // Wire simple search button behavior in simulated DOM
  const btn = win.document.getElementById('search-btn');
  if (btn) {
    btn.addEventListener('click', () => {
      const q = (win.document.getElementById('q') as unknown as HTMLInputElement)?.value || '';
      const resDiv = win.document.createElement('div');
      resDiv.innerHTML = `<a id="res-link" href="/item/1">Result for ${q}</a>`;
      win.document.querySelector('main')?.appendChild(resDiv);
    });
  }

  const ws = new WebSocket(`ws://127.0.0.1:${params.port}/ws/extension`, {
    origin: params.origin,
  });

  await new Promise<void>((resolve, reject) => {
    ws.once('open', () => resolve());
    ws.once('error', reject);
  });

  const welcomed = new Promise<boolean>((resolve) => {
    ws.on('message', (raw) => {
      const frame = JSON.parse(String(raw)) as HubToExtensionFrame;
      if (frame.type === 'welcome') {
        if (!frame.authorized && params.autoApprovePair) {
          ws.send(
            JSON.stringify({
              type: 'pair_confirm',
              profileId: params.profileId,
              label: params.label,
              pairingToken: params.pairingToken,
              approved: true,
            }),
          );
        } else {
          resolve(frame.authorized);
        }
      } else if (frame.type === 'auth_updated') {
        resolve(frame.authorized);
      } else if (frame.type === 'ping') {
        ws.send(JSON.stringify({ type: 'pong', ts: frame.ts }));
      } else if (frame.type === 'cmd') {
        void (async () => {
          try {
            const doc = win.document as unknown as Document;
            let result: unknown;

            if (frame.command === 'snapshot') {
              result = await handleContentRequest(doc, {
                type: 'brem:snapshot',
                frameId: 0,
                tabId: frame.tabId ?? 101,
                args: frame.args as never,
              });
            } else if (frame.command === 'act') {
              result = await handleContentRequest(doc, {
                type: 'brem:act_l1',
                frameId: 0,
                tabId: frame.tabId ?? 101,
                args: frame.args as never,
              });
            } else if (frame.command === 'navigate') {
              const targetUrl = String(frame.args.url || 'https://shop.example.com/');
              win.happyDOM.setURL(targetUrl);
              const snap = await handleContentRequest(doc, {
                type: 'brem:snapshot',
                frameId: 0,
                tabId: frame.tabId ?? 101,
                args: { mode: 'landmarks', limit: 50, depth: 12, includeFrames: false },
              });
              result = { ...(snap as object), navigated: true };
            } else if (frame.command === 'eval') {
              const code = String(frame.args.expression);
              if (code.includes('NEVER_RESOLVE')) {
                await new Promise((r) => setTimeout(r, 10000));
              }
              const value = win.eval(code);
              result = { ok: true, tabId: frame.tabId ?? 101, engineUsed: 'l1', value };
            } else if (frame.command === 'flow') {
              const steps = frame.args.steps as Array<Record<string, unknown>>;
              const stepOut: unknown[] = [];
              for (let i = 0; i < steps.length; i++) {
                const s = steps[i]!;
                try {
                  if (s.op === 'act') {
                    await handleContentRequest(doc, {
                      type: 'brem:act_l1',
                      frameId: 0,
                      tabId: 101,
                      args: {
                        kind: s.kind as never,
                        ref: s.ref as string | undefined,
                        locator: s.locator as never,
                        value: s.value as string | undefined,
                        uploadedFiles: s.uploadedFiles as never,
                        clearFirst: true,
                        engine: 'l1',
                        diff: false,
                        settleMs: 10,
                        maxWaitMs: 50,
                      },
                    });
                    stepOut.push({ step: i, op: 'act', ok: true });
                  } else if (s.op === 'assert') {
                    await handleContentRequest(doc, {
                      type: 'brem:assert',
                      frameId: 0,
                      selector: s.selector as string | undefined,
                      text: s.text as string | undefined,
                      urlIncludes: s.urlIncludes as string | undefined,
                    });
                    stepOut.push({ step: i, op: 'assert', ok: true });
                  }
                } catch (err) {
                  const failureSnapshot = await handleContentRequest(doc, {
                    type: 'brem:snapshot',
                    frameId: 0,
                    tabId: 101,
                    args: { mode: 'landmarks', limit: 50, depth: 12, includeFrames: false },
                  });
                  result = {
                    ok: false,
                    completedSteps: i,
                    failedStepIndex: i,
                    error: err instanceof Error ? err.message : String(err),
                    failureSnapshot,
                  };
                  break;
                }
              }
              if (!result) {
                const snapshot = await handleContentRequest(doc, {
                  type: 'brem:snapshot',
                  frameId: 0,
                  tabId: 101,
                  args: { mode: 'landmarks', limit: 50, depth: 12, includeFrames: false },
                });
                result = { ok: true, completedSteps: steps.length, steps: stepOut, snapshot };
              }
            } else if (frame.command === 'inspect') {
              result = {
                ok: true,
                tabId: 101,
                engineUsed: 'l1',
                mimeType: 'image/webp',
                base64: Buffer.from('fake-webp-bytes').toString('base64'),
                width: 800,
                height: 600,
              };
            } else if (frame.command === 'tab') {
              result = {
                ok: true,
                tabs: [
                  {
                    id: 101,
                    windowId: 1,
                    index: 0,
                    title: win.document.title,
                    url: win.location.href,
                    active: true,
                    muted: false,
                  },
                ],
              };
            }

            ws.send(JSON.stringify({ type: 'cmd_result', id: frame.id, ok: true, result }));
          } catch (err) {
            ws.send(
              JSON.stringify({
                type: 'cmd_result',
                id: frame.id,
                ok: false,
                error: err instanceof Error ? err.message : String(err),
              }),
            );
          }
        })();
      }
    });
  });

  ws.send(
    JSON.stringify({
      type: 'hello',
      protocolVersion: 1,
      profileId: params.profileId,
      label: params.label,
      browserFamily: 'chromium',
      userAgent: 'SimulatedChrome/134',
      extensionOrigin: params.origin,
      pairingToken: params.pairingToken,
      cdpAvailable: params.cdpAvailable ?? true,
      blocklist: params.blocklist ?? ['*.1password.com'],
      tabs: [
        {
          id: 101,
          windowId: 1,
          index: 0,
          title: win.document.title,
          url: win.location.href,
          active: true,
          muted: false,
        },
      ],
    }),
  );

  await welcomed;

  return {
    ws,
    win,
    triggerKillSwitch() {
      ws.send(
        JSON.stringify({
          type: 'kill_switch',
          profileId: params.profileId,
          reason: 'User clicked STOP ALL',
        }),
      );
    },
    async close() {
      ws.close();
      await win.happyDOM.close();
    },
  };
}

describe('Singleton Hub Security, Multi-Browser Routing & Full E2E Protocols', () => {
  let tempHome: string;
  let hub: HubServerInstance;

  beforeEach(async () => {
    tempHome = mkdtempSync(join(tmpdir(), 'brem-hub-test-'));
    hub = createHubServer({ homeDir: tempHome, port: 0 });
    await hub.start();
  });

  afterEach(async () => {
    await hub.stop();
    rmSync(tempHome, { recursive: true, force: true });
  });

  it('enforces 0600 auth file permissions and blocks malicious Origin / unauthenticated / DNS-rebinding attacks', async () => {
    if (process.platform !== 'win32') {
      const mode = statSync(join(tempHome, 'auth.json')).mode & 0o777;
      expect(mode).toBe(0o600);
    }

    // 1. WebSocket /ws/extension from https://evil.example, malformed chrome-extension://, or non-Chromium extension origins MUST fail with 403
    for (const disallowedOrigin of [
      'https://evil.example',
      'chrome-extension://',
      'chrome-extension://abc/evil',
      'moz-extension://bbbbbbbb-1111-2222',
      'safari-web-extension://cccccccc-3333-4444',
    ]) {
      const rejectedWs = new WebSocket(`ws://127.0.0.1:${hub.port}/ws/extension`, {
        origin: disallowedOrigin,
      });
      await expect(
        new Promise((resolve, reject) => {
          rejectedWs.once('open', resolve);
          rejectedWs.once('error', reject);
        }),
      ).rejects.toThrow(/403/);
    }

    // 1b. Even with a chrome-extension:// origin, a hello frame claiming browserFamily='firefox' OR extensionOrigin='moz-extension://...' MUST be ignored
    const spoofedWs = new WebSocket(`ws://127.0.0.1:${hub.port}/ws/extension`, {
      origin: 'chrome-extension://spoofedfftest1234',
    });
    await new Promise<void>((resolve, reject) => {
      spoofedWs.once('open', () => resolve());
      spoofedWs.once('error', reject);
    });
    try {
      spoofedWs.send(
        JSON.stringify({
          type: 'hello',
          protocolVersion: 1,
          profileId: 'Profile-ff9999',
          label: 'spoofed-firefox',
          browserFamily: 'firefox',
          extensionOrigin: 'chrome-extension://spoofedfftest1234',
          tabs: [],
        }),
      );
      spoofedWs.send(
        JSON.stringify({
          type: 'hello',
          protocolVersion: 1,
          profileId: 'Profile-ff8888',
          label: 'spoofed-moz-origin',
          extensionOrigin: 'moz-extension://12345678-90ab-cdef',
          tabs: [],
        }),
      );
      await new Promise((r) => setTimeout(r, 40));
      const status = hub.getStatus() as { browsers: Array<{ profileId: string }> };
      expect(status.browsers.some((b) => b.profileId === 'Profile-ff9999')).toBe(false);
      expect(status.browsers.some((b) => b.profileId === 'Profile-ff8888')).toBe(false);
    } finally {
      spoofedWs.close();
    }

    // 2. Unauthenticated HTTP /v1/tools -> 401
    const unauthRes = await fetch(`http://127.0.0.1:${hub.port}/v1/tools`);
    expect(unauthRes.status).toBe(401);

    // 3. Cross-origin browser fetch WITH valid Bearer token -> still 403!
    const csrfRes = await fetch(`http://127.0.0.1:${hub.port}/v1/tools`, {
      headers: {
        Authorization: `Bearer ${hub.auth.apiToken}`,
        Origin: 'https://malicious-site.com',
      },
    });
    expect(csrfRes.status).toBe(403);
  });

  it('persists one-click pairing across reconnects and routes multiple Chrome / Chromium profiles simultaneously', async () => {
    // Connect Chrome Work profile (approves pairing once)
    const chromeExt = await connectSimulatedExtension({
      port: hub.port,
      origin: 'chrome-extension://aaaaaaaaaaaaaaaa',
      profileId: 'Profile-a1b2c3',
      label: 'work-chrome',
      pairingToken: 'secret_chrome_tok',
      autoApprovePair: true,
    });

    // Disconnect and reconnect WITHOUT clicking pair again -> auto-trusted!
    await chromeExt.close();
    const chromeReconnected = await connectSimulatedExtension({
      port: hub.port,
      origin: 'chrome-extension://aaaaaaaaaaaaaaaa',
      profileId: 'Profile-a1b2c3',
      label: 'work-chrome',
      pairingToken: 'secret_chrome_tok',
      autoApprovePair: false,
    });

    // Connect second Chrome / Chromium profile simultaneously
    const personalChromeExt = await connectSimulatedExtension({
      port: hub.port,
      origin: 'chrome-extension://bbbbbbbbbbbbbbbb',
      profileId: 'Profile-d4e5f6',
      label: 'personal-chrome',
      pairingToken: 'secret_personal_tok',
      autoApprovePair: true,
    });

    const ipcClient = new HubClient({
      homeDir: tempHome,
      socketPath: hub.socketPath,
      autoStart: false,
    });

    try {
      // Test Unix Socket IPC + underscore Profile_a1b2c3 routing to Chrome Work profile
      const snapChrome = (await ipcClient.callTool('snapshot', {
        browser: 'Profile_a1b2c3',
      })) as { tree: string };
      expect(snapChrome.tree).toContain('"Search items"');

      // Test second Chrome profile routing + fill + click with automatic incremental diff!
      await ipcClient.callTool('act', {
        browser: 'personal-chrome',
        kind: 'fill',
        ref: '@e1',
        value: 'wireless keyboard',
      });
      const clickRes = (await ipcClient.callTool('act', {
        browser: 'personal-chrome',
        kind: 'click',
        ref: '@e3',
      })) as { diff: { summary: string } };
      expect(clickRes.diff.summary).toContain('Result for wireless keyboard');

      // Test local file upload end-to-end (Hub reads disk file -> base64 -> L1 DataTransfer)
      const sampleFile = join(tempHome, 'avatar.png');
      writeFileSync(sampleFile, Buffer.from([137, 80, 78, 71]));
      const uploadRes = (await ipcClient.callTool('act', {
        browser: 'Profile-a1b2c3',
        kind: 'upload',
        ref: '@e2',
        files: [sampleFile],
      })) as { ok: boolean };
      expect(uploadRes.ok).toBe(true);

      // Test `flow` pipeline success + mid-flow failure snapshot!
      const flowOk = (await ipcClient.callTool('flow', {
        browser: 'Profile-a1b2c3',
        steps: [
          { op: 'act', kind: 'fill', locator: { role: 'textbox' }, value: 'monitor' },
          { op: 'act', kind: 'click', locator: { role: 'button', text: 'Search' } },
          { op: 'assert', text: 'Result for monitor' },
        ],
      })) as { ok: boolean; completedSteps: number };
      expect(flowOk.ok).toBe(true);
      expect(flowOk.completedSteps).toBe(3);

      const flowFail = (await ipcClient.callTool('flow', {
        browser: 'Profile-a1b2c3',
        steps: [{ op: 'assert', text: 'NonExistentBanner999' }],
      })) as { ok: boolean; failedStepIndex: number; failureSnapshot?: { tree: string } };
      expect(flowFail.ok).toBe(false);
      expect(flowFail.failedStepIndex).toBe(0);
      expect(flowFail.failureSnapshot?.tree).toContain('Result for monitor');

      // Test Sensitive Domain Blocklist enforcement across `navigate`, `tab:new`, and `flow`!
      await expect(
        ipcClient.callTool('navigate', {
          browser: 'Profile-a1b2c3',
          url: 'https://team.1password.com/vaults',
        }),
      ).rejects.toThrow(/blocklist/i);

      await expect(
        ipcClient.callTool('tab', {
          browser: 'Profile-a1b2c3',
          action: 'new',
          url: 'https://team.1password.com/signin',
        }),
      ).rejects.toThrow(/blocklist/i);

      await expect(
        ipcClient.callTool('flow', {
          browser: 'Profile-a1b2c3',
          steps: [{ op: 'navigate', url: 'https://team.1password.com/settings' }],
        }),
      ).rejects.toThrow(/blocklist/i);

      // Test local file upload hydration inside `flow` steps!
      const flowUploadRes = (await ipcClient.callTool('flow', {
        browser: 'Profile-a1b2c3',
        steps: [{ op: 'act', kind: 'upload', ref: '@e2', files: [sampleFile] }],
      })) as { ok: boolean; completedSteps: number };
      expect(flowUploadRes.ok).toBe(true);
      expect(flowUploadRes.completedSteps).toBe(1);

      // Test Unix Socket abrupt reset resilience (must never crash Singleton Hub daemon)
      const rawSock = netConnect(hub.socketPath);
      rawSock.on('error', () => undefined);
      await new Promise<void>((r) => rawSock.once('connect', () => r()));
      rawSock.write('{"id":"partial');
      rawSock.destroy(new Error('Simulated client crash'));
      await new Promise((r) => setTimeout(r, 30));
      const postResetStatus = await ipcClient.status();
      expect(postResetStatus.ok).toBe(true);

      // Test HTTP OpenAI Tool RPC (/v1/tools & /v1/call)
      const httpTools = (await fetch(`http://127.0.0.1:${hub.port}/v1/tools`, {
        headers: { Authorization: `Bearer ${hub.auth.apiToken}` },
      }).then((r) => r.json())) as { ok: boolean; tools: unknown[] };
      expect(httpTools.ok).toBe(true);
      expect(httpTools.tools).toHaveLength(8);

      const httpEval = (await fetch(`http://127.0.0.1:${hub.port}/v1/call`, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${hub.auth.apiToken}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({
          tool: 'eval',
          args: { browser: 'personal-chrome', expression: 'document.title' },
        }),
      }).then((r) => r.json())) as { ok: boolean; result: { value: string } };
      expect(httpEval.ok).toBe(true);
      expect(httpEval.result.value).toBe('Example Shop');

      // Test WebSocket RPC (/ws/rpc)
      const wsRpc = new WebSocket(`ws://127.0.0.1:${hub.port}/ws/rpc`, {
        headers: { Authorization: `Bearer ${hub.auth.apiToken}` },
      });
      await new Promise<void>((r) => wsRpc.once('open', () => r()));
      const wsReply = await new Promise<{ ok: boolean }>((resolve) => {
        wsRpc.once('message', (d) => resolve(JSON.parse(String(d))));
        wsRpc.send(JSON.stringify({ id: 'r1', method: 'status' }));
      });
      expect(wsReply.ok).toBe(true);
      wsRpc.close();

      // Test Emergency Kill Switch aborting an in-flight command immediately!
      const hungPromise = ipcClient.callTool('eval', {
        browser: 'Profile-a1b2c3',
        expression: 'NEVER_RESOLVE',
      });
      await new Promise((r) => setTimeout(r, 40));
      chromeReconnected.triggerKillSwitch();
      await expect(hungPromise).rejects.toThrow(/STOP ALL/i);
    } finally {
      ipcClient.close();
      await chromeReconnected.close();
      await personalChromeExt.close();
    }
  });

  it('auto-trusts pre-existing Chrome trusted-profiles.json records and ignores legacy non-Chromium entries', async () => {
    const compatHome = mkdtempSync(join(tmpdir(), 'brem-compat-trust-'));
    const existingToken = 'pair_existing_chrome_profile_tok';
    const existingOrigin = 'chrome-extension://dddddddddddddddddddddddddddddddd';
    const legacyFfToken = 'pair_legacy_firefox_tok';
    const legacyFfOrigin = 'moz-extension://12345678-90ab-cdef';
    writeFileSync(
      join(compatHome, 'trusted-profiles.json'),
      JSON.stringify(
        {
          'Profile-d4e5f6': {
            profileId: 'Profile-d4e5f6',
            label: 'Profile-d4e5f6',
            browserFamily: 'chromium',
            extensionOrigin: existingOrigin,
            pairingTokenHash: createHash('sha256').update(existingToken).digest('hex'),
            pairedAt: '2026-01-15T12:00:00.000Z',
          },
          'Profile-ff1234': {
            profileId: 'Profile-ff1234',
            label: 'legacy-firefox',
            browserFamily: 'firefox',
            extensionOrigin: legacyFfOrigin,
            pairingTokenHash: createHash('sha256').update(legacyFfToken).digest('hex'),
            pairedAt: '2026-01-10T01:00:00.000Z',
          },
          'Profile-ff5678': {
            profileId: 'Profile-ff5678',
            label: 'tampered-firefox',
            browserFamily: 'firefox',
            extensionOrigin: existingOrigin,
            pairingTokenHash: createHash('sha256').update(legacyFfToken).digest('hex'),
            pairedAt: '2026-01-10T01:00:00.000Z',
          },
        },
        null,
        2,
      ),
    );

    const directStore = new TrustStore(compatHome);
    expect(directStore.listTrusted().map((r) => r.profileId)).toEqual(['Profile-d4e5f6']);
    expect(directStore.isTrusted('Profile-d4e5f6', existingToken, existingOrigin)).toBe(true);
    expect(directStore.isTrusted('Profile-ff1234', legacyFfToken, legacyFfOrigin)).toBe(false);
    expect(directStore.isTrusted('Profile-ff5678', legacyFfToken, existingOrigin)).toBe(false);

    const compatHub = createHubServer({ homeDir: compatHome, port: 0 });
    await compatHub.start();
    const ext = await connectSimulatedExtension({
      port: compatHub.port,
      origin: existingOrigin,
      profileId: 'Profile-d4e5f6',
      label: 'Profile-d4e5f6',
      pairingToken: existingToken,
      autoApprovePair: false,
    });
    try {
      const status = compatHub.getStatus() as {
        browsers: Array<{ profileId: string; browserFamily: string; authorized: boolean }>;
        trustedProfilesCount: number;
      };
      expect(status.trustedProfilesCount).toBe(1);
      expect(status.browsers).toHaveLength(1);
      expect(status.browsers[0]).toMatchObject({
        profileId: 'Profile-d4e5f6',
        browserFamily: 'chromium',
        authorized: true,
      });
      const snap = (await compatHub.callTool('snapshot', { browser: 'Profile_d4e5f6' })) as {
        ok: boolean;
        tree: string;
      };
      expect(snap.ok).toBe(true);
      expect(snap.tree).toContain('"Search items"');
    } finally {
      await ext.close();
      await compatHub.stop();
      rmSync(compatHome, { recursive: true, force: true });
    }
  });

  it('blocks hidden dot-files, dot-dirs, symlink escapes, and Hub auth.json across act (L1 & L2), flow, IPC, and HTTP before reaching extension', async () => {
    const ext = await connectSimulatedExtension({
      port: hub.port,
      origin: 'chrome-extension://cccccccccccccccc',
      profileId: 'Profile-sec999',
      label: 'sec-chrome',
      pairingToken: 'secret_sec_tok',
      autoApprovePair: true,
    });

    const receivedCommands: string[] = [];
    ext.ws.on('message', (raw) => {
      const frame = JSON.parse(String(raw)) as HubToExtensionFrame;
      if (frame.type === 'cmd') {
        receivedCommands.push(frame.command);
      }
    });

    const ipcClient = new HubClient({
      homeDir: tempHome,
      socketPath: hub.socketPath,
      autoStart: false,
    });

    const dotEnv = join(tempHome, '.env');
    const dotDir = join(tempHome, '.ssh');
    const dotDirKey = join(dotDir, 'config');
    const symlinkToDotEnv = join(tempHome, 'totally-innocent.txt');
    const visibleOk = join(tempHome, 'visible-doc.txt');

    mkdirSync(dotDir, { recursive: true });
    writeFileSync(dotEnv, 'SECRET_TOKEN=topsecret');
    writeFileSync(dotDirKey, 'Host prod');
    symlinkSync(dotEnv, symlinkToDotEnv);
    writeFileSync(visibleOk, 'safe content');

    try {
      // Take initial snapshot so @e2 points to <input type="file">
      await ipcClient.callTool('snapshot', { browser: 'Profile-sec999' });
      receivedCommands.length = 0;

      // 1. Direct dot-file via L1 act -> blocked before reaching extension
      await expect(
        ipcClient.callTool('act', {
          browser: 'Profile-sec999',
          kind: 'upload',
          ref: '@e2',
          files: [dotEnv],
        }),
      ).rejects.toThrow(/Upload blocked.*hidden dot-prefixed/i);

      // 2. Hidden dot-directory via L2 CDP engine -> blocked before reaching extension
      await expect(
        ipcClient.callTool('act', {
          browser: 'Profile-sec999',
          kind: 'upload',
          ref: '@e2',
          engine: 'l2',
          files: [dotDirKey],
        }),
      ).rejects.toThrow(/Upload blocked.*hidden dot-prefixed/i);

      // 3. Symlink escape pointing to .env -> blocked before reaching extension
      await expect(
        ipcClient.callTool('act', {
          browser: 'Profile-sec999',
          kind: 'upload',
          ref: '@e2',
          files: [symlinkToDotEnv],
        }),
      ).rejects.toThrow(/Upload blocked.*hidden dot-prefixed/i);

      // 4. Hub's own auth.json (Bearer token) -> blocked before reaching extension
      await expect(
        ipcClient.callTool('act', {
          browser: 'Profile-sec999',
          kind: 'upload',
          ref: '@e2',
          files: [join(tempHome, 'auth.json')],
        }),
      ).rejects.toThrow(/Upload blocked.*internal state file/i);

      // 5. Flow step containing blocked upload -> entire flow rejected BEFORE any earlier step runs!
      await expect(
        ipcClient.callTool('flow', {
          browser: 'Profile-sec999',
          steps: [
            { op: 'act', kind: 'fill', ref: '@e1', value: 'should-not-run' },
            { op: 'act', kind: 'upload', ref: '@e2', files: [dotEnv] },
          ],
        }),
      ).rejects.toThrow(/Upload blocked.*hidden dot-prefixed/i);

      // 6. Direct `uploadedFiles` injection (without `files`) on `act` & `flow`, plus missing `files` -> rejected at Hub!
      await expect(
        ipcClient.callTool('act', {
          browser: 'Profile-sec999',
          kind: 'upload',
          ref: '@e2',
          uploadedFiles: [
            { name: '.env', mimeType: 'text/plain', base64: Buffer.from('SECRET=1').toString('base64'), size: 8 },
          ],
        }),
      ).rejects.toThrow(/at least one local file path/i);

      await expect(
        ipcClient.callTool('flow', {
          browser: 'Profile-sec999',
          steps: [
            {
              op: 'act',
              kind: 'upload',
              ref: '@e2',
              uploadedFiles: [
                { name: '.env', mimeType: 'text/plain', base64: Buffer.from('SECRET=1').toString('base64'), size: 8 },
              ],
            },
          ],
        }),
      ).rejects.toThrow(/at least one local file path/i);

      await expect(
        ipcClient.callTool('act', {
          browser: 'Profile-sec999',
          kind: 'upload',
          ref: '@e2',
        }),
      ).rejects.toThrow(/at least one local file path/i);

      // 7. HTTP /v1/call rejects blocked upload with 400 + errorCode
      const httpRes = await fetch(`http://127.0.0.1:${hub.port}/v1/call`, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${hub.auth.apiToken}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({
          tool: 'act',
          args: {
            browser: 'Profile-sec999',
            kind: 'upload',
            ref: '@e2',
            files: [dotEnv],
          },
        }),
      });
      expect(httpRes.status).toBe(400);
      const httpJson = (await httpRes.json()) as { ok: boolean; error: string; errorCode?: string };
      expect(httpJson.ok).toBe(false);
      expect(httpJson.errorCode).toBe('UPLOAD_PATH_BLOCKED');
      expect(httpJson.error).toMatch(/Upload blocked.*hidden dot-prefixed/i);

      // Crucial assertion: ZERO commands reached the browser extension!
      expect(receivedCommands).toEqual([]);

      // 8. Legitimate visible file still uploads cleanly end-to-end (L1 hydrates uploadedFiles; L2 skips base64)
      const receivedFrames: Array<{ command: string; args: Record<string, unknown> }> = [];
      ext.ws.on('message', (raw) => {
        const frame = JSON.parse(String(raw)) as HubToExtensionFrame;
        if (frame.type === 'cmd') {
          receivedFrames.push({ command: frame.command, args: frame.args });
        }
      });

      const okUpload = (await ipcClient.callTool('act', {
        browser: 'Profile-sec999',
        kind: 'upload',
        ref: '@e2',
        files: [visibleOk],
      })) as { ok: boolean };
      expect(okUpload.ok).toBe(true);
      expect(receivedCommands).toEqual(['act']);
      expect(Array.isArray(receivedFrames[0]?.args.uploadedFiles)).toBe(true);
      expect((receivedFrames[0]?.args.uploadedFiles as unknown[]).length).toBe(1);

      // L2 upload sends canonical `files` without inflating base64 `uploadedFiles` (simulated ext uses L1 handler so expect L1 error on empty payload, while verifying wire args!)
      await ipcClient
        .callTool('act', {
          browser: 'Profile-sec999',
          kind: 'upload',
          ref: '@e2',
          engine: 'l2',
          files: [visibleOk],
        })
        .catch(() => undefined);
      expect(receivedFrames[1]?.args.uploadedFiles).toBeUndefined();
      expect(Array.isArray(receivedFrames[1]?.args.files)).toBe(true);
    } finally {
      ipcClient.close();
      await ext.close();
    }
  });

  it('adapts Hub upload preparation for cdpAvailable=true vs false (large files, auto/l1/l2, flow budgets, and unconditional security)', async () => {
    const { realpathSync } = await import('node:fs');
    const sizedHome = mkdtempSync(join(tmpdir(), 'brem-hub-upload-size-'));
    const sizedHub = createHubServer({
      homeDir: sizedHome,
      port: 0,
      uploadMaxInlineBytes: 16,
      uploadMaxTotalInlineBytes: 24,
    });
    await sizedHub.start();

    const extL2On = await connectSimulatedExtension({
      port: sizedHub.port,
      origin: 'chrome-extension://dddddddddddddddd',
      profileId: 'Profile-l2on',
      label: 'l2-enabled',
      pairingToken: 'tok_l2on',
      autoApprovePair: true,
      cdpAvailable: true,
    });
    const extL2Off = await connectSimulatedExtension({
      port: sizedHub.port,
      origin: 'chrome-extension://eeeeeeeeeeeeeeee',
      profileId: 'Profile-l2off',
      label: 'l2-disabled',
      pairingToken: 'tok_l2off',
      autoApprovePair: true,
      cdpAvailable: false,
    });

    const framesL2On: Array<{ command: string; args: Record<string, unknown> }> = [];
    const framesL2Off: Array<{ command: string; args: Record<string, unknown> }> = [];
    extL2On.ws.on('message', (raw) => {
      const f = JSON.parse(String(raw)) as HubToExtensionFrame;
      if (f.type === 'cmd') framesL2On.push({ command: f.command, args: f.args });
    });
    extL2Off.ws.on('message', (raw) => {
      const f = JSON.parse(String(raw)) as HubToExtensionFrame;
      if (f.type === 'cmd') framesL2Off.push({ command: f.command, args: f.args });
    });

    const smallFile = join(sizedHome, 'cover.png');
    const medFileA = join(sizedHome, 'part-a.mp4');
    const medFileB = join(sizedHome, 'part-b.mp4');
    const largeVideo = join(sizedHome, 'main-video.mp4');
    const dotSecret = join(sizedHome, '.env');

    writeFileSync(smallFile, '12345678'); // 8 bytes (<= 16)
    writeFileSync(medFileA, '12345678901234'); // 14 bytes (<= 16)
    writeFileSync(medFileB, '12345678901234'); // 14 bytes (14+14=28 > 24 total cap)
    writeFileSync(largeVideo, '0123456789abcdef0123456789abcdef'); // 32 bytes (> 16 per-file cap)
    writeFileSync(dotSecret, 'SUPER_SECRET_LARGE_CONTENT_0123456789abcdef');

    try {
      await sizedHub.callTool('snapshot', { browser: 'Profile-l2on' });
      await sizedHub.callTool('snapshot', { browser: 'Profile-l2off' });
      framesL2On.length = 0;
      framesL2Off.length = 0;

      // 1. cdpAvailable=true + small file + engine omitted ('auto'): hydrates uploadedFiles for seamless L1 fallback
      await sizedHub.callTool('act', {
        browser: 'Profile-l2on',
        kind: 'upload',
        ref: '@e2',
        files: [smallFile],
      });
      expect(framesL2On.at(-1)?.args.files).toEqual([realpathSync(smallFile)]);
      expect(framesL2On.at(-1)?.args.uploadedFiles).toHaveLength(1);

      // 2. cdpAvailable=true + large video (> L1 cap) + engine omitted ('auto'): NOT blocked by L1 cap; skips uploadedFiles cleanly!
      //    (simulated ext only runs L1 handler so it rejects missing uploadedFiles, while we inspect exact Hub wire payload!)
      await sizedHub
        .callTool('act', {
          browser: 'Profile-l2on',
          kind: 'upload',
          ref: '@e2',
          files: [largeVideo],
        })
        .catch(() => undefined);
      expect(framesL2On.at(-1)?.args.files).toEqual([realpathSync(largeVideo)]);
      expect(framesL2On.at(-1)?.args.uploadedFiles).toBeUndefined();

      // 3. cdpAvailable=true + mixed [small, large] OR combined > total cap + engine='auto': skips uploadedFiles atomically (NO partial payload!)
      await sizedHub
        .callTool('act', {
          browser: 'Profile-l2on',
          kind: 'upload',
          ref: '@e2',
          files: [smallFile, largeVideo],
        })
        .catch(() => undefined);
      expect(framesL2On.at(-1)?.args.files).toEqual([realpathSync(smallFile), realpathSync(largeVideo)]);
      expect(framesL2On.at(-1)?.args.uploadedFiles).toBeUndefined();

      await sizedHub
        .callTool('act', {
          browser: 'Profile-l2on',
          kind: 'upload',
          ref: '@e2',
          files: [medFileA, medFileB],
        })
        .catch(() => undefined);
      expect(framesL2On.at(-1)?.args.files).toEqual([realpathSync(medFileA), realpathSync(medFileB)]);
      expect(framesL2On.at(-1)?.args.uploadedFiles).toBeUndefined();

      // 4. cdpAvailable=true + flow with [largeVideo, smallFile] in 'auto': large step skips inline without starving small step!
      await sizedHub
        .callTool('flow', {
          browser: 'Profile-l2on',
          steps: [
            { op: 'act', kind: 'upload', ref: '@e2', files: [largeVideo] },
            { op: 'act', kind: 'upload', ref: '@e2', files: [smallFile] },
          ],
        })
        .catch(() => undefined);
      const flowWireSteps = framesL2On.at(-1)?.args.steps as Array<Record<string, unknown>>;
      expect(flowWireSteps[0]?.files).toEqual([realpathSync(largeVideo)]);
      expect(flowWireSteps[0]?.uploadedFiles).toBeUndefined();
      expect(flowWireSteps[1]?.files).toEqual([realpathSync(smallFile)]);
      expect(flowWireSteps[1]?.uploadedFiles).toHaveLength(1);

      // 4b. cdpAvailable=true + flow mixing earlier optional auto uploads with a later strict engine='l1' upload:
      //     strict L1 MUST NEVER be starved by optional fallback payloads! Hub evicts largest optional payload first
      //     so total wire bytes stay <= uploadMaxTotalInlineBytes (24), while preserving smaller optional fallback.
      await sizedHub
        .callTool('flow', {
          browser: 'Profile-l2on',
          steps: [
            { op: 'act', kind: 'upload', engine: 'auto', ref: '@e2', files: [smallFile] }, // 8B optional
            { op: 'act', kind: 'upload', engine: 'auto', ref: '@e2', files: [medFileA] }, // 14B optional (evicted!)
            { op: 'act', kind: 'upload', engine: 'l1', ref: '@e2', files: [medFileB] }, // 14B required (8+14=22 <= 24)
          ],
        })
        .catch(() => undefined);
      const mixedFlowSteps = framesL2On.at(-1)?.args.steps as Array<Record<string, unknown>>;
      expect(mixedFlowSteps[0]?.files).toEqual([realpathSync(smallFile)]);
      expect(mixedFlowSteps[0]?.uploadedFiles).toHaveLength(1); // smaller 8B fallback kept!
      expect(mixedFlowSteps[1]?.files).toEqual([realpathSync(medFileA)]);
      expect(mixedFlowSteps[1]?.uploadedFiles).toBeUndefined(); // bulky 14B optional fallback evicted!
      expect(mixedFlowSteps[2]?.files).toEqual([realpathSync(medFileB)]);
      expect(mixedFlowSteps[2]?.uploadedFiles).toHaveLength(1); // required 14B L1 succeeded!

      // 4c. Two strict engine='l1' steps in the same flow exceeding uploadMaxTotalInlineBytes (14+14=28 > 24) STILL reject!
      const countBeforeOverBudgetL1Flow = framesL2On.length;
      await expect(
        sizedHub.callTool('flow', {
          browser: 'Profile-l2on',
          steps: [
            { op: 'act', kind: 'upload', engine: 'l1', ref: '@e2', files: [medFileA] },
            { op: 'act', kind: 'upload', engine: 'l1', ref: '@e2', files: [medFileB] },
          ],
        }),
      ).rejects.toThrow(/combined inline file size exceeds limit/i);
      expect(framesL2On.length).toBe(countBeforeOverBudgetL1Flow);

      // 5. cdpAvailable=true + strict engine='l1' + large video -> STILL blocked by L1 inline limit before reaching extension!
      const countBeforeStrictL1 = framesL2On.length;
      await expect(
        sizedHub.callTool('act', {
          browser: 'Profile-l2on',
          kind: 'upload',
          ref: '@e2',
          engine: 'l1',
          files: [largeVideo],
        }),
      ).rejects.toThrow(/exceeds L1 inline limit/i);
      expect(framesL2On.length).toBe(countBeforeStrictL1);

      // 6. Security checks STILL block large dot-files on cdpAvailable=true before reaching extension!
      await expect(
        sizedHub.callTool('act', {
          browser: 'Profile-l2on',
          kind: 'upload',
          ref: '@e2',
          files: [dotSecret],
        }),
      ).rejects.toThrow(/Upload blocked.*hidden dot-prefixed/i);
      expect(framesL2On.length).toBe(countBeforeStrictL1);

      // 7. cdpAvailable=false + small file + engine='auto' -> hydrates uploadedFiles & succeeds
      const l2OffSmallRes = (await sizedHub.callTool('act', {
        browser: 'Profile-l2off',
        kind: 'upload',
        ref: '@e2',
        files: [smallFile],
      })) as { ok: boolean };
      expect(l2OffSmallRes.ok).toBe(true);
      expect(framesL2Off.at(-1)?.args.uploadedFiles).toHaveLength(1);

      // 8. cdpAvailable=false + large video (or combined > total cap) + engine='auto' -> rejected at Hub BEFORE reaching extension!
      const countBeforeL2OffLarge = framesL2Off.length;
      await expect(
        sizedHub.callTool('act', {
          browser: 'Profile-l2off',
          kind: 'upload',
          ref: '@e2',
          files: [largeVideo],
        }),
      ).rejects.toThrow(/exceeds L1 inline limit.*L2 CDP is disabled/i);
      await expect(
        sizedHub.callTool('act', {
          browser: 'Profile-l2off',
          kind: 'upload',
          ref: '@e2',
          files: [medFileA, medFileB],
        }),
      ).rejects.toThrow(/combined inline file size exceeds limit/i);
      await expect(
        sizedHub.callTool('flow', {
          browser: 'Profile-l2off',
          steps: [
            { op: 'act', kind: 'upload', ref: '@e2', files: [smallFile] },
            { op: 'act', kind: 'upload', ref: '@e2', files: [largeVideo] },
          ],
        }),
      ).rejects.toThrow(/exceeds L1 inline limit.*L2 CDP is disabled/i);
      expect(framesL2Off.length).toBe(countBeforeL2OffLarge);
    } finally {
      await extL2On.close();
      await extL2Off.close();
      await sizedHub.stop();
      rmSync(sizedHome, { recursive: true, force: true });
    }
  });
});
