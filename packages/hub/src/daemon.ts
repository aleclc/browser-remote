#!/usr/bin/env node
import { DEFAULT_HUB_HOST, DEFAULT_HUB_PORT } from '@browser-remote/protocol';
import { createHubServer } from './server.js';

async function main(): Promise<void> {
  const port = process.env.BROWSER_REMOTE_PORT
    ? Number.parseInt(process.env.BROWSER_REMOTE_PORT, 10)
    : DEFAULT_HUB_PORT;
  const host = process.env.BROWSER_REMOTE_HOST || DEFAULT_HUB_HOST;
  const homeDir = process.env.BROWSER_REMOTE_HOME;

  const server = createHubServer({
    homeDir,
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
}

main().catch((err) => {
  process.stderr.write(`[brem-hub:fatal] ${err instanceof Error ? err.message : String(err)}\n`);
  process.exit(1);
});
