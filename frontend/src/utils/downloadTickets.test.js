import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createTicketedUrl, startDownload } from './downloadTickets';
import { apiFetch } from './api';
import { setActiveEnvironment } from './remoteEnvironments';

vi.mock('./api', () => ({ apiFetch: vi.fn() }));

const reply = (status, body) => ({ ok: status < 300, status, json: async () => body });

describe('createTicketedUrl', () => {
  beforeEach(() => apiFetch.mockReset());
  afterEach(() => setActiveEnvironment(null));

  it('asks the home server for a ticket for the exact request and appends only the ticket', async () => {
    apiFetch.mockResolvedValue(reply(200, { ticket: 'abc123' }));

    const url = await createTicketedUrl('/api/files/download?path=%2Ftmp%2Fa%20b.txt');

    expect({ url, call: apiFetch.mock.calls }).toEqual({
      url: '/api/files/download?path=%2Ftmp%2Fa%20b.txt&ticket=abc123',
      call: [['/api/download-tickets', { method: 'POST', home: true, body: { path: '/api/files/download?path=%2Ftmp%2Fa%20b.txt' } }]],
    });
  });

  it('starts the query string when the request has none', async () => {
    apiFetch.mockResolvedValue(reply(200, { ticket: 't' }));

    expect(await createTicketedUrl('/api/latency/ws')).toBe('/api/latency/ws?ticket=t');
  });

  it('asks for a ticket for the proxied request when a paired environment is active', async () => {
    setActiveEnvironment({ id: 'env 1' });
    apiFetch.mockResolvedValue(reply(200, { ticket: 't' }));

    const url = await createTicketedUrl('/api/files/download?path=%2Ftmp');

    expect({ url, body: apiFetch.mock.calls[0][1].body }).toEqual({
      url: '/api/environments/env%201/proxy/api/files/download?path=%2Ftmp&ticket=t',
      body: { path: '/api/environments/env%201/proxy/api/files/download?path=%2Ftmp' },
    });
  });

  it('never puts the account access token in the link', async () => {
    localStorage.setItem('terminal_access_token', 'secret-access-token');
    apiFetch.mockResolvedValue(reply(200, { ticket: 't' }));

    const url = await createTicketedUrl('/api/fs/download?path=%2Ftmp');
    localStorage.removeItem('terminal_access_token');

    expect(url).not.toContain('secret-access-token');
    expect(url).not.toContain('token=');
  });

  it('reports the server message when no ticket is issued', async () => {
    apiFetch.mockResolvedValue(reply(403, { error: 'This device is not allowed to make that request' }));

    await expect(createTicketedUrl('/api/files/download?path=%2Ftmp')).rejects.toThrow('This device is not allowed to make that request');
  });
});

describe('startDownload', () => {
  afterEach(() => vi.useRealTimers());

  it('loads the link in a hidden frame, so an error page never replaces the app, and removes the frame later', () => {
    vi.useFakeTimers();

    startDownload('/api/files/download?path=a&ticket=t');
    const frames = () => [...document.querySelectorAll('iframe')].map(frame => frame.getAttribute('src'));
    const during = frames();
    vi.advanceTimersByTime(60_000);

    expect({ during, after: frames(), location: window.location.pathname }).toEqual({
      during: ['/api/files/download?path=a&ticket=t'],
      after: [],
      location: '/',
    });
  });
});
