import { chromium } from '@playwright/test';
import { inject } from 'vitest';
import { managedChromiumPath } from './managedChromium';

// Connects to the browser pass's shared Chromium, or launches a private one
// when the file runs without that global setup. Closing a connected browser
// only disconnects, so callers keep their usual afterAll(browser.close()).
export async function launchSharedChromium() {
  const endpoint = inject('sharedChromiumWsEndpoint');
  if (endpoint) return chromium.connect(endpoint);
  return chromium.launch({ executablePath: await managedChromiumPath(), headless: true });
}
