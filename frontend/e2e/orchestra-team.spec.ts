import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { expect, test, type APIRequestContext, type Locator, type Page } from '@playwright/test';

const providerUrl = process.env.E2E_ORCHESTRA_PROVIDER_URL || '';

test.skip(!providerUrl, 'Run through npm run test:e2e:isolated, which starts the scripted model.');
// One scripted model serves the whole file, so its scenarios must not overlap.
test.describe.configure({ mode: 'default' });
test.use({ launchOptions: { executablePath: process.env.E2E_LOCAL_BROWSER } });

const MODEL = /DeepSeek V4 Flash/;
const git = (cwd: string, ...args: string[]) => execFileSync('git', ['-c', 'user.name=Test', '-c', 'user.email=test@example.invalid', ...args], { cwd, encoding: 'utf8' });
const read = (repo: string, file: string) => { try { return readFileSync(path.join(repo, file), 'utf8').trim(); } catch { return null; } };

let repo = '';

test.beforeEach(async ({ request }) => {
  await request.post(`${providerUrl}/reset`);
  repo = realpathSync(mkdtempSync(path.join(tmpdir(), 'v4-orchestra-e2e-')));
  git(repo, 'init', '-q', '-b', 'main');
  git(repo, 'config', 'user.name', 'Test');
  git(repo, 'config', 'user.email', 'test@example.invalid');
  writeFileSync(path.join(repo, 'README.md'), '# Fixture\n');
  git(repo, 'add', '-A');
  git(repo, 'commit', '-q', '-m', 'start');
});

test.afterEach(() => rmSync(repo, { recursive: true, force: true }));

async function signIn(page: Page, request: APIRequestContext) {
  await page.goto('/');
  await page.getByLabel('Username', { exact: true }).fill(`orc-${randomUUID().slice(0, 8)}`);
  await page.getByRole('button', { name: 'Open workspace', exact: true }).click();
  await page.waitForFunction(() => Boolean(localStorage.getItem('terminal_access_token')));
  const headers = { Authorization: `Bearer ${await page.evaluate(() => localStorage.getItem('terminal_access_token'))}` };
  expect((await request.post('/api/vault', { headers, data: { keyName: 'terminal-v4:provider:deepseek', keyValue: 'scripted-model' } })).ok()).toBe(true);
  expect((await request.patch('/api/settings', { headers, data: { recentFolders: [repo], sidebarProjects: [{ path: repo, name: 'Orchestra fixture' }] } })).ok()).toBe(true);
  await page.reload();
  return headers;
}

async function pick(page: Page, trigger: Locator, option: RegExp) {
  await trigger.click();
  await page.getByRole('menuitemradio', { name: option }).first().click();
}

async function startTeam(page: Page, text: string) {
  const start = page.getByRole('region', { name: 'Workspace start' });
  await start.getByRole('button', { name: 'Project', exact: true }).click();
  await page.getByRole('menuitemradio').filter({ hasText: repo }).first().click();
  await start.getByRole('button', { name: / model / }).click();
  await page.getByRole('tab', { name: 'DeepSeek' }).click();
  await page.getByRole('option', { name: MODEL }).click();
  await page.keyboard.press('Escape');
  await start.getByRole('group', { name: 'Start in' }).getByRole('button', { name: 'Orchestra', exact: true }).click();
  const team = start.getByRole('group', { name: 'Orchestra team' });
  await pick(page, team.getByRole('button', { name: 'Add a builder' }), MODEL);
  await pick(page, team.getByRole('button', { name: 'Add a builder' }), MODEL);
  await pick(page, team.getByRole('button', { name: 'Reviewer', exact: true }), MODEL);
  await start.getByRole('textbox', { name: 'Command composer' }).fill(text);
  await start.getByRole('button', { name: 'Start task', exact: true }).click();
}

async function proposePlan(page: Page, text: string) {
  await startTeam(page, text);
  const plan = page.getByRole('group', { name: 'Orchestra plan' });
  await expect(plan.getByRole('button', { name: 'Start', exact: true })).toBeEnabled({ timeout: 30_000 });
  return plan;
}

const taskButton = (page: Page, number: number) => page.getByRole('button', { name: new RegExp(`^Select task ${number}:`) });
const taskDetail = (page: Page, number: number) => page.getByRole('group', { name: `Task ${number} details` });

async function runs(request: APIRequestContext, headers: Record<string, string>) {
  const response = await request.get(`/api/orchestra/project-map?${new URLSearchParams({ path: repo })}`, { headers });
  expect(response.ok()).toBe(true);
  return (await response.json()).runs;
}

const summary = (run: { status: string; tasks: { state: string; attempt: number }[] }) => ({ status: run?.status, tasks: run?.tasks.map(task => `${task.state} ${task.attempt || 1}`) });

for (const viewport of [{ width: 1440, height: 900 }, { width: 390, height: 844 }]) {
  test.describe(`Orchestra team at ${viewport.width}px`, () => {
    test.use({ viewport, isMobile: viewport.width < 768, hasTouch: viewport.width < 768 });

    test('repairs the failed task once, survives a reload and revises one task without redoing the other', async ({ page, request }, testInfo) => {
      test.setTimeout(180_000);
      const errors: string[] = [];
      page.on('pageerror', error => errors.push(error.message));
      const headers = await signIn(page, request);
      const plan = await proposePlan(page, 'Create the two greeting files.');
      await plan.getByRole('switch', { name: 'Auto repair' }).click();
      await plan.getByRole('button', { name: 'Start', exact: true }).click();

      await expect.poll(async () => summary((await runs(request, headers))[0]), { timeout: 90_000 }).toEqual({ status: 'reported', tasks: ['done 2', 'done 1', 'done 2'] });
      expect([read(repo, 'greeting.txt'), read(repo, 'farewell.txt')]).toEqual(['hello', 'goodbye']);
      expect(git(repo, 'status', '--porcelain')).toBe('');
      await expect(page.getByRole('group', { name: 'Orchestra result' })).toContainText('The team finished the two files.', { timeout: 30_000 });
      await page.screenshot({ path: testInfo.outputPath('repaired.png') });

      await page.reload();
      await taskButton(page, 1).click();
      await expect(taskDetail(page, 1).getByText('Previous attempts (1)')).toBeVisible();

      await taskButton(page, 2).click();
      const detail = taskDetail(page, 2);
      await detail.getByRole('textbox', { name: 'Change task 2' }).fill('make it say goodbye friend');
      await detail.getByRole('button', { name: 'Revise task', exact: true }).click();
      await expect.poll(async () => summary((await runs(request, headers))[0]), { timeout: 90_000 }).toEqual({ status: 'reported', tasks: ['done 2', 'done 2', 'done 3'] });
      expect([read(repo, 'greeting.txt'), read(repo, 'farewell.txt')]).toEqual(['hello', 'goodbye friend']);

      await page.reload();
      await taskButton(page, 2).click();
      await expect(taskDetail(page, 2).getByText('make it say goodbye friend', { exact: true })).toBeVisible();
      expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
      await page.screenshot({ path: testInfo.outputPath('revised.png') });
      expect(errors).toEqual([]);
    });
  });
}

test('stops after one repair and asks for help when the task still fails', async ({ page, request }, testInfo) => {
  test.setTimeout(120_000);
  const headers = await signIn(page, request);
  const plan = await proposePlan(page, 'Create the two greeting files. [stubborn]');
  await plan.getByRole('switch', { name: 'Auto repair' }).click();
  await plan.getByRole('button', { name: 'Start', exact: true }).click();
  await expect.poll(async () => summary((await runs(request, headers))[0]), { timeout: 90_000 }).toEqual({ status: 'reported', tasks: ['done 2', 'done 1', 'failed 2'] });
  await taskButton(page, 3).click();
  await expect(taskDetail(page, 3)).toContainText('Task 1 still failed after one repair.', { timeout: 30_000 });
  await page.screenshot({ path: testInfo.outputPath('needs-attention.png') });
});

test('without Auto repair a failed review starts no new work and is not shown as done', async ({ page, request }) => {
  test.setTimeout(120_000);
  const headers = await signIn(page, request);
  const plan = await proposePlan(page, 'Create the two greeting files.');
  await plan.getByRole('button', { name: 'Start', exact: true }).click();
  await expect.poll(async () => summary((await runs(request, headers))[0]), { timeout: 90_000 }).toEqual({ status: 'reported', tasks: ['done 1', 'done 1', 'failed 1'] });
  expect(read(repo, 'greeting.txt')).toBe('helo');
  await taskButton(page, 3).click();
  const detail = taskDetail(page, 3);
  await expect(detail).toContainText('The reviewer found a problem. greeting.txt does not contain hello.', { timeout: 30_000 });
  await expect(detail).toContainText('I read both files.');
  await expect(detail).not.toContainText('"verdict"');
});

test('a change queued while a builder works runs after it finishes', async ({ page, request }) => {
  test.setTimeout(120_000);
  const headers = await signIn(page, request);
  const plan = await proposePlan(page, 'Create the two greeting files. [hold]');
  await plan.getByRole('button', { name: 'Start', exact: true }).click();
  await expect.poll(async () => (await runs(request, headers))[0]?.tasks[0].state, { timeout: 60_000 }).toBe('working');
  await taskButton(page, 1).click();
  const detail = taskDetail(page, 1);
  await detail.getByRole('textbox', { name: 'Change task 1' }).fill('make it say hello there');
  await detail.getByRole('button', { name: 'Queue revision', exact: true }).click();
  await expect(detail.getByText('Queued · make it say hello there')).toBeVisible();
  await page.reload();
  await request.post(`${providerUrl}/release`);
  await expect.poll(async () => summary((await runs(request, headers))[0]), { timeout: 90_000 }).toEqual({ status: 'reported', tasks: ['done 2', 'done 1', 'done 1'] });
  expect([read(repo, 'greeting.txt'), read(repo, 'farewell.txt')]).toEqual(['hello there', 'goodbye']);
});

test('shows why the lead could not start', async ({ page, request }) => {
  test.setTimeout(60_000);
  await signIn(page, request);
  await startTeam(page, 'Create the two greeting files. [broken]');
  const canvas = page.getByRole('region', { name: 'Orchestra canvas' });
  await expect(canvas).toContainText('Create the two greeting files.');
  await expect(canvas).toContainText('Provider returned HTTP 401', { timeout: 20_000 });
});

for (const viewport of [{ width: 1440, height: 900 }, { width: 390, height: 844 }]) {
  test.describe(`Result cards at ${viewport.width}px`, () => {
    test.use({ viewport, isMobile: viewport.width < 768, hasTouch: viewport.width < 768 });

    test('result cards show the files that V4 agents changed', async ({ page, request }, testInfo) => {
      test.setTimeout(120_000);
      const headers = await signIn(page, request);
      const plan = await proposePlan(page, 'Create the two greeting files.');
      await plan.getByRole('button', { name: 'Start', exact: true }).click();
      await expect.poll(async () => (await runs(request, headers))[0]?.status, { timeout: 90_000 }).toBe('reported');
      expect(read(repo, 'farewell.txt')).toBe('goodbye');
      const card = page.getByRole('listitem').filter({ has: page.getByRole('button', { name: 'Results of task 2: Write the farewell' }) });
      await expect(card).toContainText('merged', { timeout: 30_000 });
      for (const text of ['farewell.txt', '+1', '1 file']) await expect(card).toContainText(text);
      await card.scrollIntoViewIfNeeded();
      await page.screenshot({ path: testInfo.outputPath('results.png') });
    });
  });
}

test("a message sent while V4's agent is busy waits its turn, also after Stop", async ({ page, request }) => {
  test.setTimeout(90_000);
  await signIn(page, request);
  const start = page.getByRole('region', { name: 'Workspace start' });
  await start.getByRole('button', { name: 'Project', exact: true }).click();
  await page.getByRole('menuitemradio').filter({ hasText: repo }).first().click();
  await start.getByRole('button', { name: / model / }).click();
  await page.getByRole('tab', { name: 'DeepSeek' }).click();
  await page.getByRole('option', { name: MODEL }).click();
  await page.keyboard.press('Escape');
  await start.getByRole('textbox', { name: 'Command composer' }).fill('First question [wait]');
  await start.getByRole('button', { name: 'Start task', exact: true }).click();

  const composer = page.getByRole('textbox', { name: 'Command composer' });
  const answers = page.getByText('Scripted reply.', { exact: true });
  const stop = page.getByRole('button', { name: /^(Stop|Interrupt)/ }).first();
  const sendWhileBusy = async (text: string) => {
    await expect(stop).toBeVisible({ timeout: 30_000 });
    await composer.fill(text);
    await composer.press('Enter');
    await expect(composer).toHaveValue('');
  };
  await sendWhileBusy('Second question');
  await expect(answers).toHaveCount(0);
  await request.post(`${providerUrl}/release`);
  await expect(answers).toHaveCount(2, { timeout: 30_000 });
  await expect(stop).toHaveCount(0, { timeout: 30_000 });

  await request.post(`${providerUrl}/reset`);
  await composer.fill('Third question [wait]');
  await composer.press('Enter');
  await expect(page.getByText('Third question [wait]')).toBeVisible();
  await stop.click();
  await expect(stop).toHaveCount(0, { timeout: 30_000 });
  await composer.fill('Fourth question [wait]');
  await composer.press('Enter');
  await sendWhileBusy('Fifth question');
  await request.post(`${providerUrl}/release`);
  await expect(answers).toHaveCount(4, { timeout: 60_000 });
});

test('a revision keeps internal instructions out of the conversation', async ({ page, request }) => {
  test.setTimeout(150_000);
  const headers = await signIn(page, request);
  const plan = await proposePlan(page, 'Create the two greeting files.');
  await plan.getByRole('button', { name: 'Start', exact: true }).click();
  await expect.poll(async () => (await runs(request, headers))[0]?.status, { timeout: 90_000 }).toBe('reported');
  await page.reload();
  await taskButton(page, 1).click();
  const detail = taskDetail(page, 1);
  await detail.getByRole('textbox', { name: 'Change task 1' }).fill('make it say hello');
  await detail.getByRole('button', { name: 'Revise task', exact: true }).click();
  await expect.poll(async () => summary((await runs(request, headers))[0]), { timeout: 90_000 }).toEqual({ status: 'reported', tasks: ['done 2', 'done 1', 'done 2'] });
  await page.reload();
  await expect(taskButton(page, 1)).toBeVisible();
  await expect(page.getByText('Updated team report #2.')).toHaveCount(0);
});
