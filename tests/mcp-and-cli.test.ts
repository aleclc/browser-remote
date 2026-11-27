import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { spawn, execFile } from 'node:child_process';
import { promisify } from 'node:util';

const execFileAsync = promisify(execFile);
import { createInterface } from 'node:readline';
import { WebSocket } from 'ws';
import { createHubServer, type HubServerInstance } from '@browser-remote/hub';
import { parseArgv } from '@browser-remote/cli';

const CLI_BIN = resolve(__dirname, '../packages/cli/dist/bin.js');

describe('MCP Stdio Server (`brem mcp`) & CLI Diagnostics (`brem doctor`)', () => {
  let tempHome: string;
  let hub: HubServerInstance;
  let extWs: WebSocket;
  let receivedCmds: Array<{ command: string; args: Record<string, unknown> }>;

  beforeEach(async () => {
    receivedCmds = [];
    tempHome = mkdtempSync(join(tmpdir(), 'brem-mcp-test-'));
    hub = createHubServer({ homeDir: tempHome, port: 0 });
    await hub.start();

    extWs = new WebSocket(`ws://127.0.0.1:${hub.port}/ws/extension`, {
      origin: 'chrome-extension://mcpextensiontest',
    });
    await new Promise<void>((r) => extWs.once('open', () => r()));

    extWs.on('message', (raw) => {
      const msg = JSON.parse(String(raw));
      if (msg.type === 'welcome' && !msg.authorized) {
        extWs.send(
          JSON.stringify({
            type: 'pair_confirm',
            profileId: 'Profile-mcp001',
            label: 'mcp-browser',
            pairingToken: 'tok_mcp',
            approved: true,
          }),
        );
      } else if (msg.type === 'cmd') {
        receivedCmds.push({ command: msg.command, args: msg.args });
        if (msg.command === 'inspect') {
          extWs.send(
            JSON.stringify({
              type: 'cmd_result',
              id: msg.id,
              ok: true,
              result: {
                ok: true,
                tabId: 1,
                engineUsed: 'l1',
                mimeType: 'image/webp',
                base64: Buffer.from('webp-image-payload').toString('base64'),
                width: 1280,
                height: 720,
                elapsedMs: 4.2,
              },
            }),
          );
        } else if (msg.command === 'tab' && msg.args?.action === 'new') {
          extWs.send(
            JSON.stringify({
              type: 'cmd_result',
              id: msg.id,
              ok: true,
              result: {
                ok: true,
                tabId: 2,
                url: String(msg.args.url || 'about:blank'),
                title: 'New Page Title',
                active: false,
                tabs: [
                  {
                    id: 2,
                    windowId: 1,
                    index: 1,
                    title: 'New Page Title',
                    url: String(msg.args.url || 'about:blank'),
                    active: false,
                    muted: true,
                  },
                ],
                ...(msg.args.url && msg.args.includeSnapshot !== false
                  ? {
                      snapshot: {
                        ok: true,
                        tabId: 2,
                        url: String(msg.args.url),
                        title: 'New Page Title',
                        mode: 'landmarks',
                        tree: '[Main (1/1)]\n  @e1 button "Start Trial" [vp]',
                        refsCount: 1,
                        truncated: false,
                        landmarks: { overlayCount: 0, mainCount: 1, navigationCount: 0 },
                        elapsedMs: 3.4,
                      },
                    }
                  : {}),
              },
            }),
          );
        } else if (msg.command === 'act') {
          extWs.send(
            JSON.stringify({
              type: 'cmd_result',
              id: msg.id,
              ok: true,
              result: {
                ok: true,
                tabId: 1,
                kind: msg.args.kind,
                target: `${msg.args.ref ?? ''} -> ${msg.args.toRef ?? 'delta'}`,
                engineUsed: 'l1',
                elapsedMs: 2.5,
                url: 'https://example.org',
                title: 'Example Org',
                diff: { summary: 'Updated (1): @e1 moved' },
              },
            }),
          );
        } else {
          extWs.send(
            JSON.stringify({
              type: 'cmd_result',
              id: msg.id,
              ok: true,
              result: {
                ok: true,
                tabId: 1,
                url: 'https://example.org',
                title: 'Example Org',
                tree: '[Main (1/1)]\n  @e1 link "More information..." [vp]',
                refsCount: 1,
                elapsedMs: 2.1,
              },
            }),
          );
        }
      }
    });

    extWs.send(
      JSON.stringify({
        type: 'hello',
        protocolVersion: 1,
        profileId: 'Profile-mcp001',
        label: 'mcp-browser',
        browserFamily: 'chromium',
        userAgent: 'Chrome/132',
        extensionOrigin: 'chrome-extension://mcpextensiontest',
        pairingToken: 'tok_mcp',
        cdpAvailable: false,
        blocklist: [],
        tabs: [{ id: 1, windowId: 1, index: 0, title: 'Example', url: 'https://example.org', active: true, muted: false }],
      }),
    );

    await new Promise((r) => setTimeout(r, 80));
  });

  afterEach(async () => {
    extWs.close();
    await hub.stop();
    rmSync(tempHome, { recursive: true, force: true });
  });

  it('speaks MCP JSON-RPC 2.0 over stdio and formats multimodal screenshot blocks', async () => {
    const proc = spawn(process.execPath, [CLI_BIN, 'mcp', '--home', tempHome], {
      stdio: ['pipe', 'pipe', 'pipe'],
    });

    const rl = createInterface({ input: proc.stdout });
    const responses = new Map<number, Record<string, unknown>>();
    const waiters = new Map<
      number,
      { resolve: (val: Record<string, unknown>) => void; reject: (err: Error) => void }
    >();
    let stderrBuf = '';
    let exitError: Error | null = null;
    let shuttingDown = false;

    proc.stderr.on('data', (chunk) => {
      stderrBuf += String(chunk);
    });
    const failPending = (err: Error) => {
      if (!exitError) exitError = err;
      for (const [, waiter] of waiters) {
        waiter.reject(err);
      }
      waiters.clear();
    };
    proc.once('error', (err) => failPending(err));
    proc.once('exit', (code, signal) => {
      if (!shuttingDown) {
        failPending(
          new Error(
            `MCP child process exited prematurely (code=${code}, signal=${signal}): ${stderrBuf.trim() || 'no stderr'}`,
          ),
        );
      }
    });

    rl.on('line', (line) => {
      const msg = JSON.parse(line) as { id?: number } & Record<string, unknown>;
      if (typeof msg.id === 'number') {
        const w = waiters.get(msg.id);
        if (w) {
          waiters.delete(msg.id);
          w.resolve(msg);
        } else {
          responses.set(msg.id, msg);
        }
      }
    });

    const callRpc = (id: number, method: string, params?: Record<string, unknown>) => {
      const p = new Promise<Record<string, unknown>>((resolve, reject) => {
        if (responses.has(id)) {
          const cached = responses.get(id)!;
          responses.delete(id);
          resolve(cached);
          return;
        }
        if (exitError) {
          reject(exitError);
          return;
        }
        waiters.set(id, { resolve, reject });
      });
      proc.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id, method, params })}\n`);
      return p;
    };

    try {
      const initRes = (await callRpc(1, 'initialize', {
        protocolVersion: '2024-11-05',
        clientInfo: { name: 'vitest-agent', version: '1.0.0' },
      })) as { result: { serverInfo: { name: string }; instructions: string } };
      expect(initRes.result.serverInfo.name).toBe('browser-remote');
      expect(initRes.result.instructions).toContain('NO session ceremony');

      const listRes = (await callRpc(2, 'tools/list')) as {
        result: { tools: Array<{ name: string }> };
      };
      expect(listRes.result.tools).toHaveLength(8);

      const snapCall = (await callRpc(3, 'tools/call', {
        name: 'snapshot',
        arguments: { browser: 'Profile_mcp001' },
      })) as { result: { content: Array<{ type: string; text: string }> } };
      expect(snapCall.result.content[0]?.text).toContain('@e1 link');

      const shotCall = (await callRpc(4, 'tools/call', {
        name: 'inspect',
        arguments: { kind: 'screenshot' },
      })) as { result: { content: Array<{ type: string; mimeType?: string }> } };
      expect(shotCall.result.content[0]?.type).toBe('image');
      expect(shotCall.result.content[0]?.mimeType).toBe('image/webp');

      const blockedUploadCall = (await callRpc(5, 'tools/call', {
        name: 'act',
        arguments: {
          browser: 'Profile_mcp001',
          kind: 'upload',
          ref: '@e1',
          files: ['~/.ssh/id_rsa'],
        },
      })) as { result: { isError?: boolean; content: Array<{ type: string; text: string }> } };
      expect(blockedUploadCall.result.isError).toBe(true);
      expect(blockedUploadCall.result.content[0]?.text).toMatch(/Upload blocked.*hidden dot-prefixed/i);
    } finally {
      shuttingDown = true;
      proc.stdin.end();
      proc.kill();
    }
  });

  it('executes `brem doctor --json` and `brem snap` via fast Unix Socket CLI', async () => {
    const { stdout: doctorRaw } = await execFileAsync(
      process.execPath,
      [CLI_BIN, 'doctor', '--home', tempHome, '--json'],
    );
    const doctor = JSON.parse(doctorRaw) as {
      ok: boolean;
      checks: Array<{ name: string; ok: boolean; detail: string }>;
    };
    expect(doctor.ok).toBe(true);
    const extCheck = doctor.checks.find((c) => c.name === 'extension_artifacts');
    expect(extCheck?.ok).toBe(true);
    expect(extCheck?.detail).toContain('chrome-mv3=ready');
    expect(extCheck?.detail).not.toContain('firefox');

    const { stdout: snapOut } = await execFileAsync(
      process.execPath,
      [
        CLI_BIN,
        'snap',
        '--scope',
        'main',
        '--query',
        'More',
        '-b',
        'Profile_mcp001',
        '--home',
        tempHome,
      ],
    );
    expect(snapOut).toContain('@e1 link "More information..."');
    expect(receivedCmds.at(-1)?.args).toMatchObject({
      scope: 'main',
      query: 'More',
    });

    // `brem tab new <url>` prints clean landmark snapshot without dumping raw tabs JSON
    const { stdout: tabNewOut } = await execFileAsync(process.execPath, [
      CLI_BIN,
      'tab',
      'new',
      'https://example.org/signup',
      '-b',
      'Profile_mcp001',
      '--home',
      tempHome,
    ]);
    expect(tabNewOut).toContain('[New Page Title] https://example.org/signup (tab=2, refs=1');
    expect(tabNewOut).toContain('@e1 button "Start Trial" [vp]');
    expect(tabNewOut).not.toContain('"tabs":');

    // `brem act drag` supports both `@toRef` and negative/positive `deltaX deltaY`
    const { stdout: dragRefOut } = await execFileAsync(process.execPath, [
      CLI_BIN,
      'act',
      'drag',
      '@e1',
      '@e4',
      '-b',
      'Profile_mcp001',
      '--home',
      tempHome,
    ]);
    expect(dragRefOut).toContain('OK [drag');
    expect(receivedCmds.at(-1)?.args).toMatchObject({
      kind: 'drag',
      ref: '@e1',
      toRef: '@e4',
    });

    await execFileAsync(process.execPath, [
      CLI_BIN,
      'act',
      'drag',
      '@e1',
      '-45',
      '120',
      '--steps',
      '6',
      '-b',
      'Profile_mcp001',
      '--home',
      tempHome,
    ]);
    expect(receivedCmds.at(-1)?.args).toMatchObject({
      kind: 'drag',
      ref: '@e1',
      deltaX: -45,
      deltaY: 120,
      steps: 6,
    });

    // `brem drag --css ...` and `brem act drag --role ... @toRef` preserve source locator without overwriting destination
    await execFileAsync(process.execPath, [
      CLI_BIN,
      'drag',
      '--css',
      '#slider',
      '80',
      '-20',
      '-b',
      'Profile_mcp001',
      '--home',
      tempHome,
    ]);
    expect(receivedCmds.at(-1)?.args).toMatchObject({
      kind: 'drag',
      locator: { css: '#slider' },
      deltaX: 80,
      deltaY: -20,
    });
    expect(receivedCmds.at(-1)?.args.ref).toBeUndefined();

    await execFileAsync(process.execPath, [
      CLI_BIN,
      'act',
      'drag',
      '--role',
      'button',
      '@e4',
      '-b',
      'Profile_mcp001',
      '--home',
      tempHome,
    ]);
    expect(receivedCmds.at(-1)?.args).toMatchObject({
      kind: 'drag',
      locator: { role: 'button' },
      toRef: '@e4',
    });
    expect(receivedCmds.at(-1)?.args.ref).toBeUndefined();

    await execFileAsync(process.execPath, [
      CLI_BIN,
      'tab',
      'new',
      'https://example.org/docs',
      '--wait-until',
      'load',
      '--limit',
      '25',
      '-b',
      'Profile_mcp001',
      '--home',
      tempHome,
    ]);
    expect(receivedCmds.at(-1)?.args).toMatchObject({
      action: 'new',
      url: 'https://example.org/docs',
      waitUntil: 'load',
      snapshotLimit: 25,
    });

    // Regression: boolean flags BEFORE command (`brem --json token`) must NOT swallow command!
    const { stdout: tokenOut } = await execFileAsync(
      process.execPath,
      [CLI_BIN, '--json', 'token', '--home', tempHome],
    );
    const tokenJson = JSON.parse(tokenOut) as { bearerToken: string; httpCallUrl: string };
    expect(tokenJson.bearerToken).toMatch(/^brem_/);
    expect(tokenJson.httpCallUrl).toContain('/v1/call');

    // `brem install --mcp-out <file> --json` initializes Hub, verifies extensions & merges MCP config!
    const mcpOutFile = join(tempHome, 'mcp_config.json');
    const { stdout: installRaw } = await execFileAsync(
      process.execPath,
      [CLI_BIN, 'install', '--home', tempHome, '--mcp-out', mcpOutFile, '--json'],
    );
    const installJson = JSON.parse(installRaw) as {
      ok: boolean;
      chromeExtensionPath: string | null;
      wroteMcpConfigPath?: string;
    } & Record<string, unknown>;
    expect(installJson.ok).toBe(true);
    expect(installJson.chromeExtensionPath).toBeTruthy();
    expect('firefoxExtensionPath' in installJson).toBe(false);
    expect(installJson.wroteMcpConfigPath).toBe(mcpOutFile);

    // `brem upload` resolves relative file paths against CLI caller's cwd (not Hub daemon cwd)
    // and blocks relative dot-files cleanly
    const relUploadDir = mkdtempSync(join(tmpdir(), 'brem-cli-upload-'));
    try {
      const visibleFile = join(relUploadDir, 'report.txt');
      const hiddenDotFile = join(relUploadDir, '.env');
      writeFileSync(visibleFile, 'quarterly-report');
      writeFileSync(hiddenDotFile, 'SECRET=1');

      await execFileAsync(
        process.execPath,
        [CLI_BIN, 'upload', '@e1', './report.txt', '-b', 'Profile_mcp001', '--home', tempHome],
        { cwd: relUploadDir },
      );
      expect(receivedCmds.at(-1)?.args).toMatchObject({
        kind: 'upload',
        ref: '@e1',
        files: [realpathSync(visibleFile)],
      });

      await expect(
        execFileAsync(
          process.execPath,
          [CLI_BIN, 'upload', '@e1', './.env', '-b', 'Profile_mcp001', '--home', tempHome],
          { cwd: relUploadDir },
        ),
      ).rejects.toThrow(/Upload blocked.*hidden dot-prefixed/i);
    } finally {
      rmSync(relUploadDir, { recursive: true, force: true });
    }

    // Direct unit checks on `parseArgv` boolean flags & negative scroll numbers
    expect(parseArgv(['tab', 'new', '--active', 'https://example.com'])).toEqual({
      positionals: ['tab', 'new', 'https://example.com'],
      flags: { active: true },
    });
    expect(parseArgv(['act', 'scroll', '-5'])).toEqual({
      positionals: ['act', 'scroll', '-5'],
      flags: {},
    });
    expect(parseArgv(['act', 'scroll', '--scrollY', '-450', '--no-diff'])).toEqual({
      positionals: ['act', 'scroll'],
      flags: { scrollY: '-450', diff: false },
    });
  });
});
