import { defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    environment: 'node',
    // The code in ../shared is compiled into this app; its tests run here too (and in the agent).
    include: ['tests/**/*.test.ts', '../shared/tests/**/*.test.ts'],
    setupFiles: ['tests/setupEnv.ts'],
    hookTimeout: 120_000,
    testTimeout: 20_000,
    fileParallelism: false,
  },
});
