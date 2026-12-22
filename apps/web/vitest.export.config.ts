import { defineConfig } from 'vitest/config';

/** Runs after `next build`: checks the static export as the Pacto server serves it. */
export default defineConfig({
  test: {
    include: ['test-export/**/*.test.ts'],
    environment: 'node',
    testTimeout: 20_000,
  },
});
