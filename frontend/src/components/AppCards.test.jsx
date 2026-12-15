import { beforeEach, describe, expect, it, vi } from 'vitest';
import { act, fireEvent, render, screen, within } from '@testing-library/react';
import { AppCard } from './AppCards';
import ThreadsSessionItem from './ThreadsSessionItem';
import { resetAppCardPreferences, useCollapsedApps } from '../utils/appCardPreferences';
import { resetProjectAppearanceCache } from '../utils/projectIcon';
import { appColorFor } from '../utils/appCards';

const apiFetch = vi.fn();
vi.mock('../utils/api', () => ({ apiFetch: (...args) => apiFetch(...args) }));

const card = (extra = {}) => ({ key: '/dev/portal3', projectName: 'portal3', projectPath: '/dev/portal3', noProject: false, threadCount: 3, needs: 0, working: 0, ...extra });

function Harness({ appCard }) {
  const [collapsed, update] = useCollapsedApps();
  const open = !collapsed.has(appCard.key);
  return <AppCard card={appCard} expanded={open} onToggle={() => update(previous => { const next = new Set(previous); if (next.has(appCard.key)) next.delete(appCard.key); else next.add(appCard.key); return next; })}>
    <p>thread rows</p>
  </AppCard>;
}

beforeEach(() => {
  localStorage.clear();
  resetAppCardPreferences();
  resetProjectAppearanceCache();
  apiFetch.mockReset();
  apiFetch.mockResolvedValue({ ok: true, json: async () => ({}) });
});

describe('AppCard heading', () => {
  it('shows orange and indigo counters only when there is something to count', () => {
    const { rerender } = render(<Harness appCard={card({ needs: 2, working: 1 })} />);
    const both = screen.getAllByRole('img').map(node => node.getAttribute('aria-label'));
    rerender(<Harness appCard={card()} />);
    expect([both, screen.queryAllByRole('img')]).toEqual([['2 waiting on you', '1 working'], []]);
  });

  it('folds to a heading with the thread count, and remembers the fold after a remount', () => {
    const first = render(<Harness appCard={card()} />);
    fireEvent.click(screen.getByRole('button', { name: 'portal3' }));
    const folded = [screen.queryByText('thread rows'), screen.getByRole('img', { name: '3 threads' }).textContent];
    first.unmount();
    resetAppCardPreferences();
    render(<Harness appCard={card()} />);
    expect([folded, screen.queryByText('thread rows'), screen.getByRole('button', { name: 'portal3' }).getAttribute('aria-expanded')]).toEqual([[null, '3'], null, 'false']);
  });

  it('folds when the heading itself, not just the name, is clicked', () => {
    render(<Harness appCard={card({ needs: 1 })} />);
    fireEvent.click(screen.getByRole('img', { name: '1 waiting on you' }));
    expect(screen.queryByText('thread rows')).toBeNull();
  });

  it('draws the folderless card with a dashed tile, a neutral edge and no customise button', () => {
    render(<Harness appCard={card({ key: '__ungrouped__', projectName: 'No project', projectPath: '', noProject: true })} />);
    const section = screen.getByRole('region', { name: 'No project' });
    expect([section.querySelector('.app-tile-empty') !== null, section.style.getPropertyValue('--app-c'), screen.queryByRole('button', { name: /Customize/ })]).toEqual([true, 'var(--text-muted)', null]);
  });

  it('offers Remove from sidebar in the card menu only when the card can be removed', () => {
    const onRemove = vi.fn();
    const { rerender } = render(<AppCard card={card({ threadCount: 0 })} expanded onToggle={() => {}} />);
    fireEvent.click(screen.getByRole('button', { name: 'Customize portal3' }));
    const withoutHandler = screen.queryByRole('button', { name: 'Remove portal3 from sidebar' });
    rerender(<AppCard card={card({ threadCount: 0 })} expanded onToggle={() => {}} onRemove={onRemove} />);
    fireEvent.click(screen.getByRole('button', { name: 'Remove portal3 from sidebar' }));
    expect([withoutHandler, onRemove.mock.calls.length, screen.queryByRole('dialog', { name: 'Customize portal3' })]).toEqual([null, 1, null]);
  });
});

describe('customising an app', () => {
  it('paints the card with the palette colour for its path until the user picks another, then saves the choice', async () => {
    render(<Harness appCard={card()} />);
    const section = screen.getByRole('region', { name: 'portal3' });
    const automatic = section.style.getPropertyValue('--app-c');
    fireEvent.click(screen.getByRole('button', { name: 'Customize portal3' }));
    const dialog = screen.getByRole('dialog', { name: 'Customize portal3' });
    fireEvent.click(within(dialog).getByRole('button', { name: 'Colour #e879f9' }));
    fireEvent.click(within(dialog).getByRole('button', { name: 'Brush' }));
    await act(async () => {});
    expect([automatic, section.style.getPropertyValue('--app-c'), JSON.parse(localStorage.getItem('projectAppearance'))]).toEqual([
      appColorFor('/dev/portal3'), '#e879f9', { '/dev/portal3': { color: '#e879f9', glyph: 'brush' } },
    ]);
    const patches = apiFetch.mock.calls.filter(([url, options]) => url === '/api/settings' && options?.method === 'PATCH');
    expect(patches.at(-1)[1].body).toEqual({ projectAppearance: { '/dev/portal3': { color: '#e879f9', glyph: 'brush' } } });
  });

  it('goes back to automatic colour and icon on reset', async () => {
    localStorage.setItem('projectAppearance', JSON.stringify({ '/dev/portal3': { color: '#e879f9' } }));
    render(<Harness appCard={card()} />);
    fireEvent.click(screen.getByRole('button', { name: 'Customize portal3' }));
    fireEvent.click(screen.getByRole('button', { name: 'Use automatic colour and icon' }));
    await act(async () => {});
    expect([screen.getByRole('region', { name: 'portal3' }).style.getPropertyValue('--app-c'), localStorage.getItem('projectAppearance')]).toEqual([appColorFor('/dev/portal3'), '{}']);
  });

  it('takes saved choices from the server settings', async () => {
    apiFetch.mockImplementation(async url => ({ ok: true, json: async () => (url === '/api/settings' ? { projectAppearance: { '/dev/portal3': { color: '#a3e635' } } } : {}) }));
    render(<Harness appCard={card()} />);
    await act(async () => {});
    expect(screen.getByRole('region', { name: 'portal3' }).style.getPropertyValue('--app-c')).toBe('#a3e635');
  });
});

describe('thread row in a card', () => {
  const session = { id: 's1', title: 'Fix login', cwd: '/dev/portal3', updatedAt: new Date(Date.now() - 3 * 3600000).toISOString(), thread: { topic: 'Fix login', projectPath: '/dev/portal3' } };
  const row = props => render(<ThreadsSessionItem session={session} cardLayout machineName="This Mac" onSelect={vi.fn()} {...props} />);

  it('says "This Mac" in plain text for this device and hides a main or master branch', () => {
    row({ branch: 'main' });
    const foot = document.querySelector('.threads-card-foot');
    expect([foot.textContent, foot.querySelector('.app-machine-home') !== null, foot.querySelector('.threads-card-branch')]).toEqual(['This Mac', true, null]);
  });

  it('shows a coloured computer tag for another machine, then the branch when it is not the default', () => {
    row({ machineName: 'Mac mini', machineColor: '#f59e0b', branch: 'feat/cards' });
    const foot = document.querySelector('.threads-card-foot');
    expect([foot.querySelector('.app-machine-remote').textContent, foot.querySelector('.threads-card-branch').textContent, foot.querySelector('.app-machine-home')]).toEqual(['Mac mini', 'feat/cards', null]);
  });

  it('abbreviates large diff counts beside the pull request', () => {
    row({ branch: 'feat/cards', gitDetails: { diff: { files: 9, added: 2214, removed: 38120 }, pullRequest: { number: 7, state: 'OPEN', checks: {} } } });
    expect(document.querySelector('.threads-card-foot').textContent).toBe('This Macfeat/cards#7+2.2k−38k');
  });

  it('writes the status on the right of the title: Working with its time, Needs you, or Done', () => {
    const { unmount } = row({ isBusy: true, busySince: Date.now() - 125000 });
    const working = document.querySelector('.threads-session-indicator').textContent;
    unmount();
    const needs = render(<ThreadsSessionItem session={{ ...session, threadLifecycle: { requiresAttention: true } }} cardLayout machineName="This Mac" />);
    const attention = document.querySelector('.threads-session-indicator').textContent;
    needs.unmount();
    render(<ThreadsSessionItem session={session} cardLayout machineName="This Mac" hasActivity />);
    expect([working, attention, document.querySelector('.threads-session-indicator').textContent]).toEqual(['Working2m', 'Needs you', '✓ Done']);
  });
});
