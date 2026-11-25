// Test files that drive a real Chromium. They run in their own pass
// (vitest.browser.config.js) with a worker cap, not in the jsdom unit pass.
export const browserTestFiles = [
  'src/**/*.browser.test.{js,jsx,ts,tsx}',
  'src/**/*.browser-layout.test.{js,jsx,ts,tsx}',
  'src/**/*.pending-layout.test.{js,jsx,ts,tsx}'
];
