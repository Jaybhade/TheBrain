import { defineConfig } from 'vitest/config';

// Unit tests only (pure helpers). The JWT exp-decode helpers run in a node env
// with no DOM — `getTokenExp` falls back to Buffer when `atob` is absent.
export default defineConfig({
  test: {
    include: ['src/**/*.test.ts'],
    environment: 'node',
  },
});
