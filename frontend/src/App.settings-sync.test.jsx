import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import App from './App';
import { installSelectionPaneR1Fixture, R1 } from './test/selectionPaneR1Fixture';
import { DESKTOP_TERMINAL_INPUT_MIGRATION_KEY, DESKTOP_TERMINAL_INPUT_MIGRATION_VERSION } from './utils/desktopTypingPreference';
import { getEnvironmentStorage } from './utils/remoteEnvironments';

// Starting the app must not write back to the server what the server just said.
describe('settings the app reads on start', () => {
  let fixture, host;
  beforeEach(() => {
    fixture = installSelectionPaneR1Fixture();
    const served = globalThis.fetch;
    const settings = {
      theme: 'dark', tabOrder: [R1.b.id, R1.a.id], terminalFontSize: 14, terminalWebglEnabled: false, desktopAllowTerminalInput: false, sidebarCollapsed: false,
      recentFolders: [R1.cwd], pinnedFolders: [], sidebarProjects: [{ path: R1.cwd, name: 'selection-pane-r1' }], previewUrl: null,
    };
    vi.stubGlobal('fetch', vi.fn(async (input, options = {}) => {
      const url = new URL(typeof input === 'string' || input instanceof URL ? input : input.url, window.location.href);
      if (url.pathname === '/api/settings' && String(options.method || 'GET').toUpperCase() === 'GET') {
        fixture.fetchCalls.push({ method: 'GET', url: url.href, path: url.pathname });
        return new Response(JSON.stringify(settings), { status: 200, headers: { 'Content-Type': 'application/json' } });
      }
      return served(input, options);
    }));
    // The one-time move of the old terminal-input default is not what is under test.
    getEnvironmentStorage().setItem(DESKTOP_TERMINAL_INPUT_MIGRATION_KEY, DESKTOP_TERMINAL_INPUT_MIGRATION_VERSION);
    host = document.createElement('div'); document.body.appendChild(host);
  });
  afterEach(() => { cleanup(); host?.remove(); fixture?.restore(); });

  it('saves nothing when the server already holds the theme, the tab order and the open folder', async () => {
    render(<App />, { container: host });
    fireEvent.change(await screen.findByLabelText('Username'), { target: { value: R1.username } });
    fireEvent.change(screen.getByLabelText('Password'), { target: { value: R1.password } });
    fireEvent.click(screen.getByRole('button', { name: 'Initialize Session' }));
    await waitFor(() => expect(host.querySelector('.threads-card')).toBeInTheDocument());
    await waitFor(() => expect(fixture.fetchCalls.filter(call => call.method === 'GET' && call.path === '/api/settings').length).toBeGreaterThan(0));
    await new Promise(resolve => setTimeout(resolve, 1500));
    expect(fixture.fetchCalls.filter(call => call.method === 'PATCH' && call.path === '/api/settings').map(call => call.body)).toEqual([]);
  });
});
