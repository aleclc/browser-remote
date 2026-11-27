import { existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { basename, dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  loadOrCreateAuth,
  readHubRuntimeInfo,
  resolveHomeDir,
  resolveSocketPath,
} from '@browser-remote/hub';
import { HubClient, ensureHubRunning, isSocketReachable } from './client.js';

export interface ParsedCli {
  positionals: string[];
  flags: Record<string, string | boolean>;
}

const BOOLEAN_CLI_FLAGS = new Set([
  'help',
  'version',
  'json',
  'active',
  'muted',
  'clear',
  'full-page',
  'fullPage',
  'diff',
  'snapshot',
  'frames',
  'include-frames',
  'exact',
  'to-exact',
]);

function isNegativeNumericArg(token: string): boolean {
  return /^-\d+(?:\.\d+)?$/.test(token);
}

export function parseArgv(argv: string[]): ParsedCli {
  const positionals: string[] = [];
  const flags: Record<string, string | boolean> = {};

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]!;
    if (arg === '--') {
      positionals.push(...argv.slice(i + 1));
      break;
    }
    if (isNegativeNumericArg(arg)) {
      positionals.push(arg);
      continue;
    }
    if (arg.startsWith('--no-')) {
      flags[arg.slice(5)] = false;
      continue;
    }
    if (arg.startsWith('--')) {
      const eq = arg.indexOf('=');
      if (eq !== -1) {
        const key = arg.slice(2, eq);
        const rawVal = arg.slice(eq + 1);
        if (BOOLEAN_CLI_FLAGS.has(key) && (rawVal === 'true' || rawVal === 'false')) {
          flags[key] = rawVal === 'true';
        } else {
          flags[key] = rawVal;
        }
      } else {
        const key = arg.slice(2);
        if (BOOLEAN_CLI_FLAGS.has(key)) {
          flags[key] = true;
        } else {
          const next = argv[i + 1];
          if (next !== undefined && (!next.startsWith('-') || isNegativeNumericArg(next))) {
            flags[key] = next;
            i++;
          } else {
            flags[key] = true;
          }
        }
      }
      continue;
    }
    if (arg.startsWith('-') && arg.length === 2) {
      const short = arg[1]!;
      const map: Record<string, string> = {
        b: 'browser',
        t: 'tab',
        h: 'help',
        v: 'version',
        j: 'json',
      };
      const key = map[short] ?? short;
      if (BOOLEAN_CLI_FLAGS.has(key)) {
        flags[key] = true;
      } else {
        const next = argv[i + 1];
        if (next !== undefined && (!next.startsWith('-') || isNegativeNumericArg(next))) {
          flags[key] = next;
          i++;
        } else {
          flags[key] = true;
        }
      }
      continue;
    }
    positionals.push(arg);
  }

  return { positionals, flags };
}

export interface DoctorCheck {
  name: string;
  ok: boolean;
  detail: string;
}

export interface DoctorReport {
  ok: boolean;
  homeDir: string;
  checks: DoctorCheck[];
}

export async function runDoctor(options: { homeDir?: string; autoStart?: boolean } = {}): Promise<DoctorReport> {
  const homeDir = resolveHomeDir(options.homeDir);
  const checks: DoctorCheck[] = [];

  // 1. Auth token & 0600 permissions
  const auth = loadOrCreateAuth(homeDir);
  const authPath = join(homeDir, 'auth.json');
  let modeOk = true;
  let modeOctal = '0600';
  if (process.platform !== 'win32' && existsSync(authPath)) {
    const mode = statSync(authPath).mode & 0o777;
    modeOctal = `0${mode.toString(8)}`;
    modeOk = (mode & 0o077) === 0;
  }
  checks.push({
    name: 'auth_token',
    ok: Boolean(auth.apiToken) && modeOk,
    detail: `${authPath} (hubId=${auth.hubId}, mode=${modeOctal})`,
  });

  // 2. Hub daemon & Unix Socket latency
  const client = new HubClient({ homeDir, autoStart: options.autoStart ?? true });
  let statusData: Record<string, unknown> | null = null;
  try {
    const t0 = performance.now();
    statusData = await client.status();
    const elapsedMs = (performance.now() - t0).toFixed(2);
    const runtime = readHubRuntimeInfo(homeDir);
    const sockPath = runtime?.socketPath ?? resolveSocketPath(homeDir);
    const reachable = await isSocketReachable(sockPath);
    checks.push({
      name: 'hub_daemon',
      ok: reachable,
      detail: `Running (IPC round-trip ${elapsedMs}ms, http://${runtime?.host ?? '127.0.0.1'}:${runtime?.port ?? 19820}, socket=${sockPath})`,
    });
  } catch (err) {
    checks.push({
      name: 'hub_daemon',
      ok: false,
      detail: err instanceof Error ? err.message : String(err),
    });
  } finally {
    client.close();
  }

  // 3. Connected browsers
  const browsers = Array.isArray(statusData?.browsers)
    ? (statusData.browsers as Array<{ profileId: string; label: string; browserFamily: string; authorized: boolean }>)
    : [];
  checks.push({
    name: 'connected_browsers',
    ok: true,
    detail:
      browsers.length > 0
        ? browsers
            .map(
              (b) =>
                `${b.label} (${b.profileId}, ${b.browserFamily}, ${b.authorized ? 'trusted' : 'pending-pair'})`,
            )
            .join('; ')
        : '0 connected right now (load Chrome / Chromium extension to connect)',
  });

  // 4. Extension build outputs check (when inside workspace)
  const cliDir = dirname(fileURLToPath(import.meta.url));
  const workspaceExtDist = resolve(cliDir, '../../extension/dist');
  const workspaceExtOut = existsSync(workspaceExtDist)
    ? workspaceExtDist
    : resolve(cliDir, '../../extension/.output');
  const chromeBuilt = existsSync(join(workspaceExtOut, 'chrome-mv3/manifest.json'));
  if (existsSync(resolve(cliDir, '../../extension'))) {
    checks.push({
      name: 'extension_artifacts',
      ok: chromeBuilt,
      detail: `chrome-mv3=${chromeBuilt ? 'ready' : 'missing'} (${workspaceExtOut})`,
    });
  }

  return {
    ok: checks.every((c) => c.ok),
    homeDir,
    checks,
  };
}

export function generateMcpConfig(binScriptPath?: string): Record<string, unknown> {
  const execBase = basename(process.execPath).toLowerCase();
  const isRuntimeHost =
    execBase === 'node' ||
    execBase === 'node.exe' ||
    execBase === 'bun' ||
    execBase === 'bun.exe';

  if (!binScriptPath && !isRuntimeHost) {
    // Compiled single binary (`bun build --compile`)
    return {
      mcpServers: {
        'browser-remote': {
          command: process.execPath,
          args: ['mcp'],
        },
      },
    };
  }

  const resolvedBin =
    binScriptPath ?? resolve(dirname(fileURLToPath(import.meta.url)), 'bin.js');
  return {
    mcpServers: {
      'browser-remote': {
        command: process.execPath,
        args: [resolvedBin, 'mcp'],
      },
    },
  };
}

export interface InstallResult {
  ok: boolean;
  homeDir: string;
  hubSocketPath: string;
  hubHttpUrl: string;
  chromeExtensionPath: string | null;
  mcpConfig: Record<string, unknown>;
  wroteMcpConfigPath?: string;
}

export async function runInstall(
  options: { homeDir?: string; writeMcpTo?: string; autoStart?: boolean } = {},
): Promise<InstallResult> {
  const homeDir = resolveHomeDir(options.homeDir);
  loadOrCreateAuth(homeDir);

  let hubSocketPath = resolveSocketPath(homeDir);
  if (options.autoStart !== false) {
    const started = await ensureHubRunning({ homeDir });
    hubSocketPath = started.socketPath;
  }

  const runtime = readHubRuntimeInfo(homeDir);
  const hubHttpUrl = `http://${runtime?.host ?? '127.0.0.1'}:${runtime?.port ?? 19820}`;

  const cliDir = dirname(fileURLToPath(import.meta.url));
  const workspaceExtDist = resolve(cliDir, '../../extension/dist');
  const workspaceExtOut = existsSync(workspaceExtDist)
    ? workspaceExtDist
    : resolve(cliDir, '../../extension/.output');
  const chromeCandidate = join(workspaceExtOut, 'chrome-mv3');

  const chromeExtensionPath = existsSync(join(chromeCandidate, 'manifest.json'))
    ? chromeCandidate
    : null;

  const mcpConfig = generateMcpConfig();
  let wroteMcpConfigPath: string | undefined;

  if (options.writeMcpTo) {
    const targetPath = resolve(options.writeMcpTo);
    let merged: Record<string, unknown> = {};
    if (existsSync(targetPath)) {
      try {
        merged = JSON.parse(readFileSync(targetPath, 'utf8')) as Record<string, unknown>;
      } catch {
        merged = {};
      }
    }
    const existingServers =
      merged.mcpServers && typeof merged.mcpServers === 'object'
        ? (merged.mcpServers as Record<string, unknown>)
        : {};
    const generatedServers = mcpConfig.mcpServers as Record<string, unknown>;
    merged.mcpServers = {
      ...existingServers,
      ...generatedServers,
    };
    mkdirSync(dirname(targetPath), { recursive: true });
    writeFileSync(targetPath, `${JSON.stringify(merged, null, 2)}\n`, 'utf8');
    wroteMcpConfigPath = targetPath;
  }

  return {
    ok: true,
    homeDir,
    hubSocketPath,
    hubHttpUrl,
    chromeExtensionPath,
    mcpConfig,
    ...(wroteMcpConfigPath ? { wroteMcpConfigPath } : {}),
  };
}
