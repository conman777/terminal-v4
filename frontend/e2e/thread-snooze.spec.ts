import { expect, test } from '@playwright/test';

test.skip(process.env.E2E_THREAD_SNOOZE_FIXTURE !== '1', 'Requires the isolated thread snooze fixture.');
test.use({ launchOptions: { executablePath: process.env.E2E_LOCAL_BROWSER } });
test.beforeEach(async ({ page }) => {
  await page.route('**/api/**', route => route.fulfill({ json: { branches: {} } }));
});

for (const width of [320, 393]) {
  test(`Later and a request that brings it back remain reachable at ${width}px`, async ({ page }) => {
    await page.setViewportSize({ width, height: 700 });
    await page.goto('/e2e/fixtures/thread-snooze.html');
    await page.getByLabel('Unsent draft').fill('A draft I want to keep');
    await page.getByRole('button', { name: 'More actions' }).click();
    const later = page.getByRole('button', { name: 'Later…' });
    await expect(later).toBeVisible();
    expect((await later.boundingBox())!.height).toBeGreaterThanOrEqual(44);
    await later.click();
    const inOneHour = page.getByRole('menuitem', { name: /In 1 hour/ });
    expect((await inOneHour.boundingBox())!.height).toBeGreaterThanOrEqual(44);
    await inOneHour.click();
    await page.getByRole('button', { name: 'Menu', exact: true }).click();
    const drawer = page.getByRole('dialog', { name: 'Mobile menu' });
    await expect(drawer.getByRole('button', { name: /^Shelf,/ })).toBeVisible();
    await expect(drawer.getByRole('button', { name: /Synthetic thread/ })).toContainText('Shelf');
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
    await page.getByRole('button', { name: 'Close menu' }).click();
    await page.getByRole('button', { name: 'Simulate pending request' }).click();
    await page.getByRole('button', { name: 'Menu', exact: true }).click();
    await expect(page.getByRole('button', { name: /^Shelf,/ })).toHaveCount(0);
    await expect(page.getByRole('dialog', { name: 'Mobile menu' }).getByRole('button', { name: /Synthetic thread/ })).toBeVisible();
    await page.getByRole('button', { name: 'Close menu' }).click();
    await expect(page.getByLabel('Unsent draft')).toHaveValue('A draft I want to keep');
  });
}

test('desktop Later keeps the open row visible and restores focus after a request', async ({ page }) => {
  await page.setViewportSize({ width: 1200, height: 800 });
  await page.goto('/e2e/fixtures/thread-snooze.html?layout=desktop');
  await page.getByRole('button', { name: 'Thread actions for Synthetic thread' }).click();
  await page.getByRole('menuitem', { name: 'Later…' }).click();
  await page.getByRole('menuitem', { name: /In 1 hour/ }).click();
  await expect(page.getByRole('button', { name: /^Shelf,/ })).toBeVisible();
  await expect(page.getByRole('button', { name: 'Select Synthetic thread' }).locator('xpath=ancestor::*[contains(@class,"threads-card")][1]')).toContainText('Shelf');
  await page.getByRole('button', { name: 'Select Synthetic thread' }).focus();
  await page.getByRole('button', { name: 'Simulate pending request' }).click();
  await expect(page.getByRole('button', { name: /^Shelf,/ })).toHaveCount(0);
  await expect(page.getByRole('button', { name: 'Select Synthetic thread' })).toBeVisible();
});
