import { readFile } from 'node:fs/promises';
import { chromium } from '@playwright/test';
import { render, fireEvent, screen } from '@testing-library/react';
import { expect, inject, it } from 'vitest';
import { SettingsModal } from './SettingsModal';

it.each([390, 1440])('keeps the settings search and footer in place at %ipx', async width => {
  const browser = await chromium.connect(inject('sharedChromiumWsEndpoint'));
  const page = await browser.newPage({ viewport: { width, height: 844 }, hasTouch: width < 500 });
  try {
    await page.route('**/*', route => route.abort());
    const css = await Promise.all(['styles.css', 'WorkspaceUI.css', 'components/SettingsModal.css', 'components/UtilityDialogs.css', 'broadcastMode.css']
      .map(file => readFile('src/' + file, 'utf8')));
    const view = render(<SettingsModal isOpen currentCwd="/private/project" recentFolders={[]} terminalFontSize={14} />);
    await page.setContent('<style>' + css.join('\n') + '</style><main></main>');
    const mount = () => page.locator('main').evaluate((el, markup) => { el.innerHTML = markup; }, view.container.innerHTML);
    await mount();
    const search = page.getByRole('searchbox');
    const top = (await search.boundingBox()).y;
    expect(await page.locator('.session-settings-nav-group-items').evaluateAll(groups => groups.every(g => g.scrollWidth <= g.clientWidth + 1))).toBe(true);
    await page.locator('html').evaluate(el => el.setAttribute('data-broadcast', ''));
    expect(await page.locator('#working-dir').evaluate(el => getComputedStyle(el).color)).toBe('rgba(0, 0, 0, 0)');
    fireEvent.change(screen.getByRole('searchbox'), { target: { value: 'font' } });
    await mount();
    expect((await search.boundingBox()).y).toBeCloseTo(top);
    expect(await search.getAttribute('type')).toBe('text');
    const clear = await page.getByRole('button', { name: 'Clear settings filter' }).boundingBox();
    if (width < 500) expect(clear.width).toBeGreaterThanOrEqual(44);
    const footer = await page.locator('.session-settings-footer').boundingBox();
    expect(footer.y + footer.height).toBeLessThanOrEqual(844);
  } finally {
    await page.close();
    await browser.close();
  }
});
