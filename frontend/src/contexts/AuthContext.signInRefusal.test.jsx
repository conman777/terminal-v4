import { act, render, screen, waitFor } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { AuthProvider, useAuth } from './AuthContext';
import { clearTokens, setAuthInitializing } from '../utils/auth';

let auth;
function Probe() {
  auth = useAuth();
  return <output data-testid="auth-error">{auth.error || ''}</output>;
}

const response = (status, body, headers = {}) => ({
  status,
  ok: status < 300,
  headers: { get: name => headers[name] ?? null },
  json: async () => body,
});

describe('AuthProvider sign-in refusals', () => {
  beforeEach(() => {
    vi.stubGlobal('navigator', { locks: { request: async (_name, _options, run) => run() } });
    clearTokens(true);
    localStorage.clear();
    setAuthInitializing(false);
  });

  it('shows the 429 message with the wait on the sign-in form and keeps the user signed out', async () => {
    global.fetch = vi.fn(async url => {
      if (String(url).endsWith('/api/auth/login')) {
        return response(429, { error: 'Too many sign-in attempts. Try again in 2 minutes.' }, { 'Retry-After': '95' });
      }
      return response(401, {});
    });
    render(<AuthProvider><Probe /></AuthProvider>);
    await waitFor(() => expect(auth.loading).toBe(false));

    let failure;
    await act(async () => {
      try { await auth.login('conor', 'wrong-password'); } catch (error) { failure = error; }
    });

    expect({ thrown: failure?.message, shown: screen.getByTestId('auth-error').textContent, signedIn: auth.isAuthenticated }).toEqual({
      thrown: 'Too many sign-in attempts. Try again in 2 minutes.',
      shown: 'Too many sign-in attempts. Try again in 2 minutes.',
      signedIn: false,
    });
  });

  it('builds the wait from Retry-After when the refusal has no body message', async () => {
    global.fetch = vi.fn(async url => (String(url).endsWith('/api/auth/login')
      ? response(429, {}, { 'Retry-After': '30' })
      : response(401, {})));
    render(<AuthProvider><Probe /></AuthProvider>);
    await waitFor(() => expect(auth.loading).toBe(false));

    await act(async () => { await auth.login('conor', 'x').catch(() => {}); });

    expect(screen.getByTestId('auth-error').textContent).toBe('Too many sign-in attempts. Try again in 30 seconds.');
  });
});
