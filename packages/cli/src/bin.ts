#!/usr/bin/env node
import { readFileSync, writeFileSync } from 'node:fs';
import { isAbsolute, resolve } from 'node:path';
import { APP_NAME, APP_VERSION, DEFAULT_HUB_HOST, DEFAULT_HUB_PORT } from '@browser-remote/protocol';
import {
  createHubServer,
  loadOrCreateAuth,
  readHubRuntimeInfo,
  resolveHomeDir,
  resolveSocketPath,
} from '@browser-remote/hub';
import { HubClient, ensureHubRunning, isSocketReachable } from './client.js';
import { runMcpServer } from './mcp-server.js';
import { generateMcpConfig, parseArgv, runDoctor, runInstall } from './doctor.js';

function printHelp(): void {
  process.stdout.write(
    [
      `${APP_NAME} (${APP_VERSION}) — Ultra-fast Chrome / Chromium automation CLI, MCP & RPC gateway`,
      '',
      'Usage: brem <command> [options]',
      '',
      'Commands:',
      '  status | browsers [list|pair|revoke]   Show Hub & connected Chrome / Chromium profiles',
      '  hub <start|stop|restart|status|daemon> Manage Singleton Hub daemon',
      '  token                                  Print HTTP/WS Tool RPC endpoint & Bearer token',
      '  tab <list|new|activate|close|mute>     Manage browser tabs (new URL waits + returns snapshot)',
      '  nav <url|back|forward|reload>          Navigate tab + return instant landmark snapshot',
      '  snap [--scope ...] [--query ...]       Capture <5ms zero-reflow @eN semantic snapshot',
      '  act <kind> [ref] [value]               Perform action (`click`, `drag`, `fill`, `press`, ...)',
      '  click <ref> | fill <ref> <val>         Fast action shorthands (also: drag, press, upload)',
      '  flow <json|--file steps.json>          Run chained multi-step pipeline in 1 round-trip',
      '  eval <js-expression>                   Evaluate JS in page MAIN world',
      '  inspect <screenshot|console|network>   Capture WebP screenshot, console, or network logs',
      '  mcp                                    Start stdio MCP server (connects to Singleton Hub)',
      '  mcp-config                             Print MCP JSON config for Cursor / Claude / Antigravity',
      '  install [--mcp-out <file>]             Initialize Hub, verify Chrome extension & print setup',
      '  doctor                                 Run full system & extension diagnostics',
      '',
      'Global Options:',
      '  -b, --browser <profile>                Target Profile-xxxxxx, Profile_xxxxxx, or custom label',
      '  -t, --tab <tabId>                      Target specific tab ID (runs concurrently per tab)',
      '  --engine <auto|l1|l2>                  Force L1 DOM engine or L2 CDP engine',
      '  --home <dir>                           Override ~/.browser-remote state directory',
      '  -j, --json                             Output raw JSON',
      '  -h, --help                             Show help',
      '',
    ].join('\n'),
  );
}

function printOutput(data: unknown, asJson: boolean): void {
  if (asJson) {
    process.stdout.write(`${JSON.stringify(data, null, 2)}\n`);
    return;
  }

  if (typeof data === 'string') {
    process.stdout.write(`${data}\n`);
    return;
  }

  if (data && typeof data === 'object') {
    const obj = data as Record<string, unknown>;
    if (typeof obj.tree === 'string') {
      process.stdout.write(
        `[${obj.title || 'Untitled'}] ${obj.url || ''} (tab=${obj.tabId}, refs=${obj.refsCount}, ${obj.elapsedMs}ms)\n`,
      );
      process.stdout.write(`${obj.tree}\n`);
      return;
    }
    if (
      !Array.isArray(obj.steps) &&
      obj.snapshot &&
      typeof obj.snapshot === 'object' &&
      typeof (obj.snapshot as Record<string, unknown>).tree === 'string'
    ) {
      const snap = obj.snapshot as Record<string, unknown>;
      process.stdout.write(
        `[${snap.title || obj.title || 'Untitled'}] ${snap.url || obj.url || ''} (tab=${obj.tabId}, refs=${snap.refsCount}, ${snap.elapsedMs}ms)\n`,
      );
      process.stdout.write(`${snap.tree}\n`);
      return;
    }
    if (obj.diff && typeof obj.diff === 'object') {
      const diff = obj.diff as { summary?: string };
      process.stdout.write(
        `OK [${obj.kind} ${obj.target || ''}] engine=${obj.engineUsed} (${obj.elapsedMs}ms) — ${obj.url}\n`,
      );
      if (diff.summary) {
        process.stdout.write(`${diff.summary}\n`);
      }
      return;
    }
  }

  process.stdout.write(`${JSON.stringify(data, null, 2)}\n`);
}

function resolveCliUploadPaths(rawFiles: string[]): string[] {
  return rawFiles.map((raw) => {
    const trimmed = raw.trim();
    if (
      !trimmed ||
      raw.includes('\0') ||
      raw === '~' ||
      raw.startsWith('~/') ||
      raw.startsWith('~\\') ||
      /^[a-zA-Z][a-zA-Z0-9+.-]*:\/\//.test(trimmed) ||
      isAbsolute(raw)
    ) {
      return raw;
    }
    return resolve(raw);
  });
}

function buildCliLocator(
  flags: Record<string, string | boolean>,
): Record<string, unknown> | undefined {
  if (!flags.css && !flags.role && !flags.text) return undefined;
  return {
    css: typeof flags.css === 'string' ? flags.css : undefined,
    role: typeof flags.role === 'string' ? flags.role : undefined,
    text: typeof flags.text === 'string' ? flags.text : undefined,
    exact: typeof flags.exact === 'boolean' ? flags.exact : undefined,
    nth: typeof flags.nth === 'string' ? Number.parseInt(flags.nth, 10) : undefined,
  };
}

function applyDragCliArgs(
  targetArgs: Record<string, unknown>,
  rawDragPositionals: string[],
  flags: Record<string, string | boolean>,
): void {
  if (typeof flags.ref === 'string') {
    targetArgs.ref = flags.ref;
  }

  let destPositionals = rawDragPositionals;
  if (!targetArgs.ref && !targetArgs.locator && rawDragPositionals[0]) {
    targetArgs.ref = rawDragPositionals[0];
    destPositionals = rawDragPositionals.slice(1);
  }

  const toLocator =
    flags['to-css'] || flags['to-role'] || flags['to-text']
      ? {
          css: typeof flags['to-css'] === 'string' ? flags['to-css'] : undefined,
          role: typeof flags['to-role'] === 'string' ? flags['to-role'] : undefined,
          text: typeof flags['to-text'] === 'string' ? flags['to-text'] : undefined,
          exact: typeof flags['to-exact'] === 'boolean' ? flags['to-exact'] : undefined,
          nth: typeof flags['to-nth'] === 'string' ? Number.parseInt(flags['to-nth'], 10) : undefined,
        }
      : undefined;
  if (toLocator) {
    targetArgs.toLocator = toLocator;
  }

  const flagToRef =
    typeof flags.to === 'string'
      ? flags.to
      : typeof flags.toRef === 'string'
        ? flags.toRef
        : typeof flags['to-ref'] === 'string'
          ? flags['to-ref']
          : undefined;
  if (flagToRef) {
    targetArgs.toRef = flagToRef;
  }

  const rawDx =
    typeof flags.deltaX === 'string'
      ? flags.deltaX
      : typeof flags.dx === 'string'
        ? flags.dx
        : undefined;
  const rawDy =
    typeof flags.deltaY === 'string'
      ? flags.deltaY
      : typeof flags.dy === 'string'
        ? flags.dy
        : undefined;
  if (rawDx !== undefined) targetArgs.deltaX = Number.parseFloat(rawDx);
  if (rawDy !== undefined) targetArgs.deltaY = Number.parseFloat(rawDy);

  if (typeof flags.steps === 'string') {
    targetArgs.steps = Number.parseInt(flags.steps, 10);
  }

  if (
    destPositionals.length >= 2 &&
    !Number.isNaN(Number(destPositionals[0])) &&
    !Number.isNaN(Number(destPositionals[1]))
  ) {
    targetArgs.deltaX = Number.parseFloat(destPositionals[0]!);
    targetArgs.deltaY = Number.parseFloat(destPositionals[1]!);
  } else if (destPositionals[0] && !targetArgs.toRef) {
    targetArgs.toRef = destPositionals[0];
  }
}

async function main(): Promise<void> {
  const { positionals, flags } = parseArgv(process.argv.slice(2));
  const asJson = Boolean(flags.json);
  const homeDir = typeof flags.home === 'string' ? flags.home : undefined;
  const browser = typeof flags.browser === 'string' ? flags.browser : undefined;
  const tabId = typeof flags.tab === 'string' ? Number.parseInt(flags.tab, 10) : undefined;
  const engine =
    typeof flags.engine === 'string' ? (flags.engine as 'auto' | 'l1' | 'l2') : undefined;

  if (flags.version) {
    process.stdout.write(`${APP_VERSION}\n`);
    return;
  }

  const cmd = positionals[0];
  if (!cmd || flags.help) {
    printHelp();
    return;
  }

  if (cmd === 'mcp') {
    await runMcpServer({ homeDir });
    return;
  }

  if (cmd === 'mcp-config') {
    process.stdout.write(`${JSON.stringify(generateMcpConfig(), null, 2)}\n`);
    return;
  }

  if (cmd === 'install') {
    const writeMcpTo = typeof flags['mcp-out'] === 'string' ? flags['mcp-out'] : undefined;
    const res = await runInstall({ homeDir, writeMcpTo });
    if (asJson) {
      printOutput(res, true);
    } else {
      process.stdout.write(`✓ Singleton Hub ready at ${res.hubHttpUrl} (${res.hubSocketPath})\n`);
      process.stdout.write(`✓ Auth directory initialized (0600): ${res.homeDir}\n`);
      if (res.chromeExtensionPath) {
        process.stdout.write(`✓ Chrome / Chromium unpacked extension: ${res.chromeExtensionPath}\n`);
      }
      if (res.wroteMcpConfigPath) {
        process.stdout.write(`✓ Wrote MCP config to: ${res.wroteMcpConfigPath}\n`);
      } else {
        process.stdout.write(`\nMCP Configuration:\n${JSON.stringify(res.mcpConfig, null, 2)}\n`);
      }
    }
    return;
  }

  if (cmd === 'doctor') {
    const report = await runDoctor({ homeDir });
    if (asJson) {
      printOutput(report, true);
    } else {
      for (const c of report.checks) {
        process.stdout.write(`${c.ok ? '[PASS]' : '[FAIL]'} ${c.name}: ${c.detail}\n`);
      }
    }
    if (!report.ok) process.exitCode = 1;
    return;
  }

  if (cmd === 'token') {
    const resolvedHome = resolveHomeDir(homeDir);
    const auth = loadOrCreateAuth(resolvedHome);
    const runtime = readHubRuntimeInfo(resolvedHome);
    const host = runtime?.host ?? DEFAULT_HUB_HOST;
    const port = runtime?.port ?? DEFAULT_HUB_PORT;
    const info = {
      httpToolsUrl: `http://${host}:${port}/v1/tools`,
      httpCallUrl: `http://${host}:${port}/v1/call`,
      wsRpcUrl: `ws://${host}:${port}/ws/rpc`,
      bearerToken: auth.apiToken,
      hubId: auth.hubId,
    };
    printOutput(info, asJson);
    return;
  }

  if (cmd === 'hub') {
    const sub = positionals[1] || 'status';
    const resolvedHome = resolveHomeDir(homeDir);
    const runtime = readHubRuntimeInfo(resolvedHome);
    const socketPath = runtime?.socketPath ?? resolveSocketPath(resolvedHome);

    if (sub === 'daemon') {
      const port = process.env.BROWSER_REMOTE_PORT
        ? Number.parseInt(process.env.BROWSER_REMOTE_PORT, 10)
        : DEFAULT_HUB_PORT;
      const host = process.env.BROWSER_REMOTE_HOST || DEFAULT_HUB_HOST;
      const server = createHubServer({
        homeDir: resolvedHome,
        host,
        port,
        onLog: (level, msg) => {
          if (process.env.BROWSER_REMOTE_QUIET === '1' && level === 'info') return;
          process.stderr.write(`[brem-hub:${level}] ${msg}\n`);
        },
      });
      await server.start();
      const shutdown = async () => {
        await server.stop();
        process.exit(0);
      };
      process.once('SIGINT', () => void shutdown());
      process.once('SIGTERM', () => void shutdown());
      return;
    }

    if (sub === 'start') {
      const started = await ensureHubRunning({ homeDir });
      printOutput({ ok: true, ...started }, asJson);
      return;
    }
    if (sub === 'stop') {
      if (!(await isSocketReachable(socketPath))) {
        printOutput({ ok: true, status: 'already_stopped' }, asJson);
        return;
      }
      const client = new HubClient({ homeDir, autoStart: false });
      await client.shutdownHub();
      printOutput({ ok: true, status: 'stopped' }, asJson);
      return;
    }
    if (sub === 'restart') {
      if (await isSocketReachable(socketPath)) {
        const client = new HubClient({ homeDir, autoStart: false });
        await client.shutdownHub();
        const stopDeadline = Date.now() + 3000;
        while (Date.now() < stopDeadline && (await isSocketReachable(socketPath, 150))) {
          await new Promise((r) => setTimeout(r, 40));
        }
      }
      const started = await ensureHubRunning({ homeDir });
      printOutput({ ok: true, status: 'restarted', ...started }, asJson);
      return;
    }
    const client = new HubClient({ homeDir });
    try {
      printOutput(await client.status(), asJson);
    } finally {
      client.close();
    }
    return;
  }

  const client = new HubClient({ homeDir });
  try {
    switch (cmd) {
      case 'status':
      case 'browsers': {
        const action = positionals[1] || 'list';
        const target = positionals[2] || browser;
        const res = await client.callTool('browsers', { action, browser: target });
        printOutput(res, asJson);
        break;
      }

      case 'tab': {
        const action = positionals[1] || 'list';
        const arg2 = positionals[2];
        const args: Record<string, unknown> = { action, browser };
        if (action === 'new') {
          if (arg2) args.url = arg2;
          if (flags.active !== undefined) args.active = Boolean(flags.active);
          if (flags.muted !== undefined) args.muted = Boolean(flags.muted);
          const waitFlag =
            typeof flags.wait === 'string'
              ? flags.wait
              : typeof flags.waitUntil === 'string'
                ? flags.waitUntil
                : typeof flags['wait-until'] === 'string'
                  ? flags['wait-until']
                  : undefined;
          if (waitFlag) args.waitUntil = waitFlag;
          if (typeof flags.timeout === 'string') {
            args.timeoutMs = Number.parseInt(flags.timeout, 10);
          }
          if (flags.snapshot !== undefined) args.includeSnapshot = Boolean(flags.snapshot);
          const snapLim =
            typeof flags['snapshot-limit'] === 'string'
              ? flags['snapshot-limit']
              : typeof flags.limit === 'string'
                ? flags.limit
                : undefined;
          if (snapLim !== undefined) {
            args.snapshotLimit = Number.parseInt(snapLim, 10);
          }
        } else if (arg2) {
          args.tabId = Number.parseInt(arg2, 10);
        } else if (tabId != null) {
          args.tabId = tabId;
        }
        printOutput(await client.callTool('tab', args), asJson);
        break;
      }

      case 'nav':
      case 'navigate': {
        const target = positionals[1];
        if (!target) throw new Error('Usage: brem nav <url|back|forward|reload>');
        const isHistoryOp = target === 'back' || target === 'forward' || target === 'reload';
        const waitFlag =
          typeof flags.wait === 'string'
            ? flags.wait
            : typeof flags.waitUntil === 'string'
              ? flags.waitUntil
              : typeof flags['wait-until'] === 'string'
                ? flags['wait-until']
                : undefined;
        const snapLim =
          typeof flags['snapshot-limit'] === 'string'
            ? flags['snapshot-limit']
            : typeof flags.limit === 'string'
              ? flags.limit
              : undefined;
        const res = await client.callTool('navigate', {
          browser,
          tabId,
          action: isHistoryOp ? target : 'goto',
          url: isHistoryOp ? undefined : target,
          waitUntil: waitFlag,
          timeoutMs:
            typeof flags.timeout === 'string' ? Number.parseInt(flags.timeout, 10) : undefined,
          includeSnapshot: flags.snapshot !== false,
          snapshotLimit: snapLim !== undefined ? Number.parseInt(snapLim, 10) : undefined,
        });
        printOutput(res, asJson);
        break;
      }

      case 'snap':
      case 'snapshot': {
        const queryArg =
          typeof flags.query === 'string'
            ? flags.query
            : typeof flags.q === 'string'
              ? flags.q
              : positionals[1];
        const includeFrames =
          typeof flags.frames === 'boolean'
            ? flags.frames
            : typeof flags['include-frames'] === 'boolean'
              ? flags['include-frames']
              : undefined;
        const res = await client.callTool('snapshot', {
          browser,
          tabId,
          mode: typeof flags.mode === 'string' ? flags.mode : undefined,
          scope: typeof flags.scope === 'string' ? flags.scope : undefined,
          query: queryArg,
          selector: typeof flags.selector === 'string' ? flags.selector : undefined,
          limit: typeof flags.limit === 'string' ? Number.parseInt(flags.limit, 10) : undefined,
          depth: typeof flags.depth === 'string' ? Number.parseInt(flags.depth, 10) : undefined,
          includeFrames,
        });
        printOutput(res, asJson);
        break;
      }

      case 'click': {
        const locator = buildCliLocator(flags);
        const ref = positionals[1];
        if (!ref && !locator) throw new Error('Usage: brem click <@eN | --role/--text/--css>');
        printOutput(
          await client.callTool('act', {
            browser,
            tabId,
            kind: 'click',
            ref,
            locator,
            engine,
            diff: flags.diff !== false,
          }),
          asJson,
        );
        break;
      }

      case 'fill': {
        const locator = buildCliLocator(flags);
        const ref = locator ? undefined : positionals[1];
        const value = locator
          ? (typeof flags.value === 'string' ? flags.value : (positionals[1] ?? ''))
          : (positionals[2] ?? '');
        if (!ref && !locator) throw new Error('Usage: brem fill <@eN> <value>');
        printOutput(
          await client.callTool('act', {
            browser,
            tabId,
            kind: 'fill',
            ref,
            locator,
            value,
            engine,
            diff: flags.diff !== false,
          }),
          asJson,
        );
        break;
      }

      case 'press': {
        const key = positionals[1];
        if (!key) throw new Error('Usage: brem press <key>');
        printOutput(
          await client.callTool('act', {
            browser,
            tabId,
            kind: 'press',
            key,
            engine,
            diff: flags.diff !== false,
          }),
          asJson,
        );
        break;
      }

      case 'upload': {
        const ref = positionals[1];
        const files = resolveCliUploadPaths(positionals.slice(2));
        if (!ref || files.length === 0) throw new Error('Usage: brem upload <@eN> <file...>');
        printOutput(
          await client.callTool('act', {
            browser,
            tabId,
            kind: 'upload',
            ref,
            files,
            engine,
            diff: flags.diff !== false,
          }),
          asJson,
        );
        break;
      }

      case 'drag': {
        const dragArgs: Record<string, unknown> = {
          browser,
          tabId,
          kind: 'drag',
          engine,
          diff: flags.diff !== false,
          locator: buildCliLocator(flags),
        };
        applyDragCliArgs(dragArgs, positionals.slice(1), flags);
        if (!dragArgs.ref && !dragArgs.locator) {
          throw new Error('Usage: brem drag <@eN> <@toRef | deltaX deltaY>');
        }
        printOutput(await client.callTool('act', dragArgs), asJson);
        break;
      }

      case 'act': {
        const kind = positionals[1];
        if (!kind) throw new Error('Usage: brem act <kind> [ref] [value]');
        const locator = buildCliLocator(flags);
        const args: Record<string, unknown> = {
          browser,
          tabId,
          kind,
          engine,
          diff: flags.diff !== false,
          locator,
        };
        if (kind === 'press') {
          args.key = positionals[2];
        } else if (kind === 'drag') {
          applyDragCliArgs(args, positionals.slice(2), flags);
        } else if (kind === 'scroll') {
          const rawScrollY =
            typeof flags.scrollY === 'string' ? flags.scrollY : (positionals[2] ?? '500');
          args.scrollY = Number.parseFloat(rawScrollY);
          if (typeof flags.scrollX === 'string') {
            args.scrollX = Number.parseFloat(flags.scrollX);
          }
        } else if (kind === 'upload') {
          args.ref = positionals[2];
          args.files = resolveCliUploadPaths(positionals.slice(3));
        } else {
          if (positionals[2]) args.ref = positionals[2];
          if (positionals[3] !== undefined) args.value = positionals[3];
        }
        printOutput(await client.callTool('act', args), asJson);
        break;
      }

      case 'flow': {
        let rawSteps: string;
        if (typeof flags.file === 'string') {
          rawSteps = readFileSync(resolve(flags.file), 'utf8');
        } else if (positionals[1]) {
          rawSteps = positionals[1];
        } else {
          throw new Error('Usage: brem flow \'<steps-json>\' or brem flow --file steps.json');
        }
        const parsed = JSON.parse(rawSteps) as unknown;
        const steps = Array.isArray(parsed)
          ? parsed
          : (parsed as { steps: unknown[] }).steps;
        printOutput(
          await client.callTool('flow', {
            browser,
            tabId,
            steps,
            finalSnapshot: flags.snapshot !== false,
          }),
          asJson,
        );
        break;
      }

      case 'eval': {
        const expression = positionals[1];
        if (!expression) throw new Error('Usage: brem eval <js-expression>');
        printOutput(
          await client.callTool('eval', {
            browser,
            tabId,
            expression,
            engine,
            frameId: typeof flags.frame === 'string' ? Number.parseInt(flags.frame, 10) : 0,
          }),
          asJson,
        );
        break;
      }

      case 'inspect': {
        const kind = positionals[1] || 'screenshot';
        const outPath = positionals[2];
        const res = (await client.callTool('inspect', {
          browser,
          tabId,
          kind,
          fullPage: Boolean(flags['full-page'] || flags.fullPage),
          format: typeof flags.format === 'string' ? flags.format : undefined,
          engine,
          clear: Boolean(flags.clear),
          urlFilter: typeof flags.filter === 'string' ? flags.filter : undefined,
        })) as Record<string, unknown>;

        if (kind === 'screenshot' && outPath && typeof res.base64 === 'string') {
          const absOut = resolve(outPath);
          writeFileSync(absOut, Buffer.from(res.base64, 'base64'));
          printOutput({ ...res, base64: `[saved to ${absOut}]`, savedPath: absOut }, asJson);
        } else {
          printOutput(res, asJson);
        }
        break;
      }

      default:
        throw new Error(`Unknown command "${cmd}". Run \`brem --help\` for usage.`);
    }
  } finally {
    client.close();
  }
}

main().catch((err) => {
  process.stderr.write(`Error: ${err instanceof Error ? err.message : String(err)}\n`);
  process.exit(1);
});
