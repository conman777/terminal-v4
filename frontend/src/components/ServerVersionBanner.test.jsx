import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import ServerVersionBanner from './ServerVersionBanner';
import { resetServerCapabilitiesForTests } from '../utils/serverCapabilities';

const apiFetch = vi.fn();
vi.mock('../utils/api', () => ({ apiFetch: (...args) => apiFetch(...args) }));

const health = body => apiFetch.mockResolvedValue({ ok: true, json: async () => body });
const message = /The server is older than this screen, so some features won.t work\. Restart the server to update\./;

beforeEach(() => {
  resetServerCapabilitiesForTests();
  sessionStorage.clear();
  apiFetch.mockReset();
});
afterEach(cleanup);

describe('ServerVersionBanner', () => {
  it('shows with the server build date when the server reports a lower level', async () => {
    health({ status: 'ok', apiLevel: 1, builtAt: '2026-10-01T12:00:00Z' });
    render(<ServerVersionBanner />);
    expect(await screen.findByRole('status')).toHaveTextContent(message);
    expect(screen.getByRole('status')).toHaveTextContent('Server built');
    expect(screen.getByRole('status')).toHaveTextContent('2026');
  });

  it('treats a server that sends no apiLevel as older, and leaves out a build date it does not have', async () => {
    health({ status: 'ok' });
    render(<ServerVersionBanner />);
    const banner = await screen.findByRole('status');
    expect([banner.textContent.match(message) !== null, banner.textContent.includes('Server built')]).toEqual([true, false]);
  });

  it('stays hidden for a current server and while nothing is known yet', async () => {
    apiFetch.mockReturnValue(new Promise(() => {}));
    const first = render(<ServerVersionBanner />);
    const whileUnknown = screen.queryByRole('status');
    first.unmount();
    resetServerCapabilitiesForTests();
    health({ status: 'ok', apiLevel: 2, builtAt: '2026-12-01T00:00:00Z' });
    render(<ServerVersionBanner />);
    await act(async () => { await Promise.resolve(); });
    expect([whileUnknown, screen.queryByRole('status')]).toEqual([null, null]);
  });

  it('stays hidden when the health check fails', async () => {
    apiFetch.mockRejectedValue(new Error('offline'));
    render(<ServerVersionBanner />);
    await act(async () => { await Promise.resolve(); });
    expect(screen.queryByRole('status')).toBeNull();
  });

  it('is dismissed for the rest of the session', async () => {
    health({ status: 'ok', apiLevel: 1 });
    const first = render(<ServerVersionBanner />);
    fireEvent.click(await screen.findByRole('button', { name: 'Dismiss this notice' }));
    const afterDismiss = screen.queryByRole('status');
    first.unmount();
    resetServerCapabilitiesForTests();
    health({ status: 'ok', apiLevel: 1 });
    render(<ServerVersionBanner />);
    await act(async () => { await Promise.resolve(); });
    expect([afterDismiss, screen.queryByRole('status')]).toEqual([null, null]);
  });
});
