import { defineConfig } from 'vitest/config';
import { resolve } from 'node:path';

export default defineConfig({
  resolve: {
    alias: {
      '@browser-remote/protocol': resolve(__dirname, 'packages/protocol/src/index.ts'),
      '@browser-remote/hub': resolve(__dirname, 'packages/hub/src/index.ts'),
      '@browser-remote/cli': resolve(__dirname, 'packages/cli/src/index.ts'),
    },
  },
  test: {
    globals: true,
    testTimeout: 15000,
    include: ['tests/**/*.test.ts', 'packages/**/tests/**/*.test.ts'],
  },
});
