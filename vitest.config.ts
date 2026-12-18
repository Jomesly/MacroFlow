import { defineConfig, configDefaults } from 'vitest/config';
import { fileURLToPath } from 'node:url';

export default defineConfig({
  resolve: { alias: { '@': fileURLToPath(new URL('./src', import.meta.url)) } },
  test: {
    include: ['src/**/*.test.ts'], setupFiles: ['./src/test/setup.ts'], exclude: [...configDefaults.exclude, 'tests/e2e/**', '.artifacts/**'],
    // The app defaults to the v8 forecast policy; the suite pins v7 so every existing assertion
    // stays the production regression check. v8 tests select their policy explicitly.
    env: { MACROFLOW_FORECAST_POLICY: 'v7' },
  },
});
