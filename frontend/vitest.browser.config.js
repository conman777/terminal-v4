import { defineConfig } from 'vite';
import viteConfig from './vite.config.js';
import { browserTestFiles } from './vitest.browserTests.js';

const defaultWorkers = process.env.CI ? 2 : 4;
const maxWorkers = Number.parseInt(process.env.V4_BROWSER_TEST_WORKERS || '', 10) || defaultWorkers;
// One retry absorbs timing failures on a loaded machine; a real regression still fails twice.
const retry = Number.parseInt(process.env.V4_BROWSER_TEST_RETRY ?? '1', 10) || 0;

export default defineConfig({
  ...viteConfig,
  test: {
    ...viteConfig.test,
    include: browserTestFiles,
    exclude: ['e2e/**', 'node_modules/**', 'dist/**'],
    globalSetup: ['./src/test/sharedChromiumServer.js'],
    maxWorkers,
    retry,
    testTimeout: 30000,
    hookTimeout: 120000,
    teardownTimeout: 30000
  }
});
