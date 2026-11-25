import { chromium } from '@playwright/test';
import { managedChromiumPath } from './managedChromium';

// Vitest globalSetup for the browser pass: one managed Chromium serves every
// worker, so test files open contexts instead of launching their own browser.
export default async function setup(project) {
  const server = await chromium.launchServer({ executablePath: await managedChromiumPath(), headless: true });
  project.provide('sharedChromiumWsEndpoint', server.wsEndpoint());
  return async () => { await server.close(); };
}
