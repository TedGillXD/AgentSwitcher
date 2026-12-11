import { defineConfig } from 'vitest/config';
// Opt-in live checks against real providers; never part of `pnpm test`.
export default defineConfig({
  test: { include: ['tests/**/*.manual.ts'], testTimeout: 120000 },
});
