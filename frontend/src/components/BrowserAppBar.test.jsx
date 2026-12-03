import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const apiFetch = vi.fn();
vi.mock('../utils/api', () => ({ apiFetch: (...args) => apiFetch(...args) }));

import BrowserAppBar, { DevServerBar, OPEN_BROWSER_URL_EVENT, OPEN_TERMINAL_EVENT } from './BrowserAppBar';
import { publishBrowserAppFolder } from '../utils/browserAppFolder';

const FOLDER = '/work/site';
const SUGGESTION = { command: 'npm run dev', relativeCwd: '', port: 5173, source: 'package.json', name: 'dev' };
const runAt = (status, extra = {}) => ({
  status, command: 'npm run dev', relativeCwd: '', sessionId: 'term-1', startedAt: 1,
  port: status === 'running' ? 5174 : null, url: status === 'running' ? 'http://localhost:5174/' : null,
  lastLines: [], ...extra,
});
const view = (extra = {}) => ({ folder: FOLDER, suggestion: SUGGESTION, blocked: null, remembered: false, run: null, ...extra });
const ok = body => ({ ok: true, status: 200, json: async () => body });

function serve(routes) {
  apiFetch.mockImplementation(async (url, options = {}) => {
    const key = `${options.method || 'GET'} ${String(url).split('?')[0]}`;
    const handler = routes[key];
    if (!handler) throw new Error(`Unexpected ${key}`);
    return handler(url, options);
  });
}

beforeEach(() => { apiFetch.mockReset(); });
afterEach(() => { vi.useRealTimers(); });

describe('BrowserAppBar', () => {
  it('follows the folder the app shell publishes and stays empty without one', async () => {
    serve({ 'GET /api/dev-servers': () => ok(view()) });
    publishBrowserAppFolder('');
    const { container } = render(<BrowserAppBar />);
    expect(container).toBeEmptyDOMElement();
    act(() => publishBrowserAppFolder(FOLDER));
    expect(await screen.findByRole('button', { name: 'Start' })).toBeInTheDocument();
    expect(apiFetch).toHaveBeenCalledWith(`/api/dev-servers?path=${encodeURIComponent(FOLDER)}`, expect.objectContaining({ home: true }));
    act(() => publishBrowserAppFolder(''));
  });
});

describe('DevServerBar', () => {
  it('asks once with the exact command, then starts and opens the app when it listens', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    let polls = 0;
    serve({
      'GET /api/dev-servers': () => ok(view(polls++ === 0 ? {} : { remembered: true, run: runAt('running') })),
      'POST /api/dev-servers/start': () => ok(view({ remembered: true, run: runAt('starting') })),
    });
    const opened = vi.fn();
    window.addEventListener(OPEN_BROWSER_URL_EVENT, opened);
    render(<DevServerBar folder={FOLDER} />);
    expect(await screen.findByRole('status')).toHaveTextContent('Run npm run dev to open your app here?');
    fireEvent.click(screen.getByRole('button', { name: 'Start' }));
    expect(await screen.findByText('Starting', { exact: false })).toBeInTheDocument();
    expect(apiFetch).toHaveBeenCalledWith('/api/dev-servers/start', expect.objectContaining({ method: 'POST', body: { path: FOLDER, auto: false }, home: true }));
    await act(async () => { await vi.advanceTimersByTimeAsync(1600); });
    await waitFor(() => expect(screen.getByRole('status')).toHaveTextContent('npm run dev · started for you'));
    expect(opened.mock.calls.map(([event]) => event.detail)).toEqual([{ url: 'http://localhost:5174/' }]);
    window.removeEventListener(OPEN_BROWSER_URL_EVENT, opened);
  });

  it('keeps polling after a failed check and opens the app only once per run', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    const answers = [
      () => ok(view({ remembered: true, run: runAt('starting') })),
      () => ({ ok: false, status: 500, json: async () => ({ error: 'busy' }) }),
      () => ok(view({ remembered: true, run: runAt('running') })),
      () => ok(view({ remembered: true, run: runAt('starting') })),
      () => ok(view({ remembered: true, run: runAt('running') })),
    ];
    let index = 0;
    serve({
      'GET /api/dev-servers': () => answers[Math.min(index++, answers.length - 1)](),
      'GET /api/tailnet-shares': () => ok([]),
    });
    const opened = vi.fn();
    window.addEventListener(OPEN_BROWSER_URL_EVENT, opened);
    render(<DevServerBar folder={FOLDER} />);
    expect(await screen.findByText('Starting', { exact: false })).toBeInTheDocument();
    for (let step = 0; step < 3; step += 1) await act(async () => { await vi.advanceTimersByTimeAsync(1600); });
    await act(async () => { await vi.advanceTimersByTimeAsync(16000); });
    await act(async () => { await vi.advanceTimersByTimeAsync(1600); });
    await waitFor(() => expect(screen.getByRole('status')).toHaveTextContent('started for you'));
    expect(index).toBeGreaterThanOrEqual(5);
    expect(opened).toHaveBeenCalledTimes(1);
    window.removeEventListener(OPEN_BROWSER_URL_EVENT, opened);
  });

  it('ends the phone link when the dev server is stopped', async () => {
    serve({
      'GET /api/dev-servers': () => ok(view({ remembered: true, run: runAt('running') })),
      'GET /api/tailnet-shares': () => ok([{ id: 'share-1', targetPort: 5174, url: 'http://100.77.116.11:51234/', expiresAt: Date.now() + 60000 }]),
      'DELETE /api/tailnet-shares/share-1': () => ({ ok: true, status: 204 }),
      'POST /api/dev-servers/stop': () => ok(view({ remembered: true })),
    });
    render(<DevServerBar folder={FOLDER} />);
    await screen.findByText(/^until /);
    fireEvent.click(screen.getByRole('button', { name: 'Stop' }));
    expect(await screen.findByRole('status')).toHaveTextContent('npm run dev is off');
    expect(apiFetch.mock.calls.map(([url, options]) => `${options?.method || 'GET'} ${url.split('?')[0]}`).slice(-2))
      .toEqual(['DELETE /api/tailnet-shares/share-1', 'POST /api/dev-servers/stop']);
  });

  it('starts a confirmed command by itself and never an unconfirmed one', async () => {
    serve({
      'GET /api/dev-servers': () => ok(view({ remembered: true })),
      'POST /api/dev-servers/start': () => ok(view({ remembered: true, run: runAt('starting') })),
    });
    const { unmount } = render(<DevServerBar folder={FOLDER} />);
    await waitFor(() => expect(apiFetch).toHaveBeenCalledWith('/api/dev-servers/start', expect.objectContaining({ body: { path: FOLDER, auto: true } })));
    unmount();
    apiFetch.mockReset();
    serve({ 'GET /api/dev-servers': () => ok(view()) });
    render(<DevServerBar folder="/work/other" />);
    expect(await screen.findByRole('button', { name: 'Start' })).toBeInTheDocument();
    expect(apiFetch.mock.calls.map(([url, options]) => `${options?.method || 'GET'} ${url.split('?')[0]}`)).toEqual(['GET /api/dev-servers']);
  });

  it('does not navigate the Browser when the app was already running', async () => {
    serve({
      'GET /api/dev-servers': () => ok(view({ remembered: true, run: runAt('running') })),
      'GET /api/tailnet-shares': () => ok([]),
    });
    const opened = vi.fn();
    window.addEventListener(OPEN_BROWSER_URL_EVENT, opened);
    render(<DevServerBar folder={FOLDER} />);
    expect(await screen.findByRole('button', { name: 'Open in Safari on your phone' })).toBeInTheDocument();
    expect(opened).not.toHaveBeenCalled();
    window.removeEventListener(OPEN_BROWSER_URL_EVENT, opened);
  });

  it('opens the phone link in a tab opened during the tap and shows when it ends', async () => {
    const expiresAt = Date.now() + 30 * 60 * 1000;
    serve({
      'GET /api/dev-servers': () => ok(view({ remembered: true, run: runAt('running') })),
      'GET /api/tailnet-shares': () => ok([]),
      'POST /api/tailnet-shares': () => ok({ id: 'share-1', targetPort: 5174, url: 'http://100.77.116.11:51234/', expiresAt }),
      'DELETE /api/tailnet-shares/share-1': () => ({ ok: true, status: 204 }),
    });
    const tab = { location: { href: 'about:blank' }, close: vi.fn(), opener: window };
    const open = vi.spyOn(window, 'open').mockReturnValue(tab);
    render(<DevServerBar folder={FOLDER} />);
    fireEvent.click(await screen.findByRole('button', { name: 'Open in Safari on your phone' }));
    expect(open).toHaveBeenCalledWith('about:blank', '_blank');
    await waitFor(() => expect(tab.location.href).toBe('http://100.77.116.11:51234/'));
    expect(apiFetch).toHaveBeenCalledWith('/api/tailnet-shares', expect.objectContaining({ method: 'POST', body: { port: 5174 } }));
    expect(tab.opener).toBeNull();
    expect(screen.getByText(/^until /)).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Stop sharing to your phone' }));
    await waitFor(() => expect(screen.queryByText(/^until /)).toBeNull());
    open.mockRestore();
  });

  it('closes the blank tab and explains Tailscale when the link cannot be made', async () => {
    serve({
      'GET /api/dev-servers': () => ok(view({ remembered: true, run: runAt('running') })),
      'GET /api/tailnet-shares': () => ok([]),
      'POST /api/tailnet-shares': () => ({ ok: false, status: 409, json: async () => ({ error: 'Tailscale isn’t connected on this computer' }) }),
    });
    const tab = { location: { href: 'about:blank' }, close: vi.fn() };
    const open = vi.spyOn(window, 'open').mockReturnValue(tab);
    render(<DevServerBar folder={FOLDER} />);
    fireEvent.click(await screen.findByRole('button', { name: 'Open in Safari on your phone' }));
    expect(await screen.findByRole('alert')).toHaveTextContent('Tailscale isn’t connected on this computer Phone links use this computer’s Tailscale address');
    expect(tab.close).toHaveBeenCalledTimes(1);
    open.mockRestore();
  });

  it('asks the app to show the terminal, and shows the output itself when nothing does', async () => {
    serve({
      'GET /api/dev-servers': (url) => ok(view({ remembered: true, run: runAt('exited', { lastLines: String(url).includes('logs=true') ? ['> vite', 'Error: EADDRINUSE'] : ['Error: EADDRINUSE'] }) })),
    });
    const handled = vi.fn(event => event.preventDefault());
    window.addEventListener(OPEN_TERMINAL_EVENT, handled);
    render(<DevServerBar folder={FOLDER} />);
    expect(await screen.findByRole('status')).toHaveTextContent('npm run dev stopped · Error: EADDRINUSE');
    fireEvent.click(screen.getByRole('button', { name: 'Logs' }));
    expect(handled.mock.calls.map(([event]) => event.detail)).toEqual([{ sessionId: 'term-1' }]);
    expect(screen.queryByLabelText('Latest output')).toBeNull();
    window.removeEventListener(OPEN_TERMINAL_EVENT, handled);
    fireEvent.click(screen.getByRole('button', { name: 'Logs' }));
    expect(await screen.findByLabelText('Latest output')).toHaveTextContent('> vite Error: EADDRINUSE');
  });

  it('shows why a reserved port cannot be used and offers no start', async () => {
    serve({ 'GET /api/dev-servers': () => ok(view({ blocked: 'This app is set to use port 3030, which V4 needs. Change its port to start it here.' })) });
    render(<DevServerBar folder={FOLDER} />);
    expect(await screen.findByRole('status')).toHaveTextContent('port 3030, which V4 needs');
    expect(screen.queryByRole('button')).toBeNull();
  });
});
