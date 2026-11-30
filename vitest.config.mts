import { defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    // env.ts must run first: it points the app at the TEST database before any app code loads.
    setupFiles: ['./tests/env.ts', './tests/setup.ts'],
    // All test files share one test database, so run them one file at a time.
    fileParallelism: false,
    testTimeout: 15_000,
  },
});
