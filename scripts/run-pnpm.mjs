import { spawnSync } from 'node:child_process';
import { basename } from 'node:path';

const args = process.argv.slice(2);
const isWindows = process.platform === 'win32';

function runCommand(command, commandArgs, options = {}) {
  return spawnSync(command, commandArgs, {
    stdio: 'inherit',
    ...options,
  });
}

function exitFromResult(result, label) {
  if (result.error) {
    process.stderr.write(`Failed to invoke ${label}: ${result.error.message}\n`);
    process.exit(1);
  }
  if (result.signal) {
    process.kill(process.pid, result.signal);
  }
  process.exit(result.status ?? 1);
}

// 1. Prefer the exact pnpm executable that invoked the current lifecycle script
//    (works both under `pnpm run ...` without Corepack and `corepack pnpm run ...` without `corepack enable`).
const npmExecPath = process.env.npm_execpath;
if (npmExecPath && /pnpm/i.test(basename(npmExecPath))) {
  const isJsEntrypoint = /\.(c|m)?js$/i.test(npmExecPath);
  const result = isJsEntrypoint
    ? runCommand(process.execPath, [npmExecPath, ...args])
    : runCommand(npmExecPath, args);
  exitFromResult(result, npmExecPath);
}

// 2. Otherwise try `pnpm` directly from PATH.
const directResult = runCommand('pnpm', args, isWindows ? { shell: true } : {});
if (!directResult.error || directResult.error.code !== 'ENOENT') {
  exitFromResult(directResult, 'pnpm');
}

// 3. Final fallback for environments where pnpm is only exposed via Corepack.
const corepackResult = runCommand(
  'corepack',
  ['pnpm', ...args],
  isWindows ? { shell: true } : {},
);
exitFromResult(corepackResult, 'corepack pnpm');
