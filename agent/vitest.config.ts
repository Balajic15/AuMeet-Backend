import { defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    environment: 'node',
    // The code in ../shared is compiled into this app; its tests run here too (and in the server).
    include: ['tests/**/*.test.ts', '../shared/tests/**/*.test.ts'],
  },
});
