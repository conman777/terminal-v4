import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import { ThemeProvider } from '../contexts/ThemeContext';
import { AppearanceSetting } from './AppearanceSetting';

const apiFetch = vi.fn(() => Promise.resolve({ ok: true }));
vi.mock('../utils/api', () => ({ apiFetch: (...args) => apiFetch(...args) }));

const pressed = group => within(group).getAllByRole('button').map(button => [button.textContent, button.getAttribute('aria-pressed')]);

describe('AppearanceSetting', () => {
  beforeEach(() => { localStorage.setItem('theme', 'dark'); apiFetch.mockClear(); });
  afterEach(() => { cleanup(); localStorage.removeItem('theme'); document.documentElement.removeAttribute('data-theme'); });

  it('switches between light and dark and saves the choice', () => {
    render(<ThemeProvider><AppearanceSetting /></ThemeProvider>);
    const mode = screen.getByRole('group', { name: 'Light or dark' });
    const before = pressed(mode);
    fireEvent.click(within(mode).getByRole('button', { name: 'Light' }));
    expect([before, pressed(mode), document.documentElement.getAttribute('data-theme'), JSON.parse(apiFetch.mock.calls[0][1].body)]).toEqual([
      [['Light', 'false'], ['Dark', 'true']],
      [['Light', 'true'], ['Dark', 'false']],
      'light',
      { theme: 'light' },
    ]);
  });

  it('leaves the light and dark switch out when no theme is available', () => {
    render(<AppearanceSetting />);
    expect([screen.queryByRole('group', { name: 'Light or dark' }), screen.getByRole('group', { name: 'Accent colour' }) !== null]).toEqual([null, true]);
  });
});
