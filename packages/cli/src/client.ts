import { connect as netConnect, type Socket } from 'node:net';
import { spawn } from 'node:child_process';
import { existsSync } from 'node:fs';
import { createRequire } from 'node:module';
import { randomUUID } from 'node:crypto';
import type { HubRpcRequest, HubRpcResponse } from '@browser-remote/protocol';
import {
  loadOrCreateAuth,
  readHubRuntimeInfo,
  resolveHomeDir,
  resolveSocketPath,
} from '@browser-remote/hub';

export interface HubClientOptions {
  homeDir?: string;
  socketPath?: string;
  autoStart?: boolean;
  connectTimeoutMs?: number;
}

export function isSocketReachable(socketPath: string, timeoutMs = 400): Promise<boolean> {
  return new Promise((resolve) => {
    const sock = netConnect(socketPath);
    const timer = setTimeout(() => {
      sock.destroy();
      resolve(false);
    }, timeoutMs);
    sock.once('connect', () => {
      clearTimeout(timer);
      sock.destroy();
      resolve(true);
    });
    sock.once('error', () => {
      clearTimeout(timer);
      resolve(false);
    });
  });
}

function resolveDaemonLaunchArgs(): string[] {
  try {
    const require = createRequire(import.meta.url);
    const resolved = require.resolve('@browser-remote/hub/daemon');
    if (
      resolved &&
      !resolved.startsWith('/$bunfs/') &&
      !/^[A-Z]:[/\\]~BUN[/\\]/i.test(resolved) &&
      existsSync(resolved)
    ) {
      return [resolved];
    }
  } catch {
    // Fallback to single-binary `brem hub daemon` subcommand (`bun build --compile`)
  }
  return ['hub', 'daemon'];
}

export async function ensureHubRunning(options: HubClientOptions = {}): Promise<{
  socketPath: string;
  spawned: boolean;
}> {
  const homeDir = resolveHomeDir(options.homeDir);
  const runtime = readHubRuntimeInfo(homeDir);
  const socketPath = options.socketPath ?? runtime?.socketPath ?? resolveSocketPath(homeDir);

  if (await isSocketReachable(socketPath)) {
    return { socketPath, spawned: false };
  }

  if (options.autoStart === false) {
    throw new Error(
      `BrowserRemote Hub is not running (socket ${socketPath}). Run \`brem hub start\` first.`,
    );
  }

  const launchArgs = resolveDaemonLaunchArgs();
  const child = spawn(process.execPath, launchArgs, {
    detached: true,
    stdio: 'ignore',
    env: {
      ...process.env,
      BROWSER_REMOTE_HOME: homeDir,
      BROWSER_REMOTE_QUIET: '1',
    },
  });
  child.unref();

  const deadline = Date.now() + (options.connectTimeoutMs ?? 4000);
  while (Date.now() < deadline) {
    await new Promise((r) => setTimeout(r, 30));
    const updatedRuntime = readHubRuntimeInfo(homeDir);
    const candidateSocket = updatedRuntime?.socketPath ?? socketPath;
    if (await isSocketReachable(candidateSocket, 250)) {
      return { socketPath: candidateSocket, spawned: true };
    }
  }

  throw new Error('Timed out waiting for BrowserRemote Hub daemon to start.');
}

export class HubClient {
  private readonly options: HubClientOptions;
  private socket: Socket | null = null;
  private connectingPromise: Promise<Socket> | null = null;
  private closed = false;
  private readonly pending = new Map<
    string,
    { resolve: (res: HubRpcResponse) => void; reject: (err: Error) => void }
  >();

  constructor(options: HubClientOptions = {}) {
    this.options = options;
  }

  get homeDir(): string {
    return resolveHomeDir(this.options.homeDir);
  }

  getAuthToken(): string {
    return loadOrCreateAuth(this.homeDir).apiToken;
  }

  private async getSocket(): Promise<Socket> {
    if (this.socket && !this.socket.destroyed) {
      return this.socket;
    }
    if (this.connectingPromise) {
      return this.connectingPromise;
    }

    this.connectingPromise = (async () => {
      if (this.closed) {
        throw new Error('HubClient is closed');
      }
      const { socketPath } = await ensureHubRunning(this.options);
      if (this.closed) {
        throw new Error('HubClient is closed');
      }
      return new Promise<Socket>((resolve, reject) => {
        const sock = netConnect(socketPath);
        let buffer = '';

        sock.once('connect', () => {
          if (this.closed) {
            sock.destroy();
            this.connectingPromise = null;
            reject(new Error('HubClient is closed'));
            return;
          }
          this.socket = sock;
          this.connectingPromise = null;
          resolve(sock);
        });

        sock.on('data', (chunk) => {
          buffer += chunk.toString('utf8');
          let idx = buffer.indexOf('\n');
          while (idx !== -1) {
            const line = buffer.slice(0, idx).trim();
            buffer = buffer.slice(idx + 1);
            idx = buffer.indexOf('\n');
            if (!line) continue;
            try {
              const msg = JSON.parse(line) as HubRpcResponse;
              const waiter = this.pending.get(msg.id);
              if (waiter) {
                this.pending.delete(msg.id);
                waiter.resolve(msg);
              }
            } catch {
              // Ignore malformed line
            }
          }
        });

        sock.on('error', (err) => {
          this.connectingPromise = null;
          for (const [, waiter] of this.pending) {
            waiter.reject(err);
          }
          this.pending.clear();
          reject(err);
        });

        sock.on('close', () => {
          this.socket = null;
          this.connectingPromise = null;
          for (const [, waiter] of this.pending) {
            waiter.reject(new Error('Hub IPC socket closed'));
          }
          this.pending.clear();
        });
      });
    })();

    return this.connectingPromise;
  }

  async request(
    method: HubRpcRequest['method'],
    params?: Record<string, unknown>,
  ): Promise<unknown> {
    const sock = await this.getSocket();
    const id = randomUUID();
    const payload: HubRpcRequest = { id, method, params };

    const response = await new Promise<HubRpcResponse>((resolve, reject) => {
      this.pending.set(id, { resolve, reject });
      sock.write(`${JSON.stringify(payload)}\n`, (err) => {
        if (err) {
          this.pending.delete(id);
          reject(err);
        }
      });
    });

    if (!response.ok) {
      throw new Error(response.error || `Hub RPC "${method}" failed`);
    }
    return response.result;
  }

  async callTool(name: string, args: Record<string, unknown> = {}): Promise<unknown> {
    return this.request('call_tool', { name, args });
  }

  async status(): Promise<Record<string, unknown>> {
    return (await this.request('status')) as Record<string, unknown>;
  }

  async listTools(): Promise<unknown> {
    return this.request('list_tools');
  }

  async shutdownHub(): Promise<void> {
    try {
      await this.request('shutdown');
    } finally {
      this.close();
    }
  }

  close(): void {
    this.closed = true;
    if (this.socket && !this.socket.destroyed) {
      this.socket.destroy();
    }
    this.socket = null;
    this.connectingPromise = null;
  }
}
