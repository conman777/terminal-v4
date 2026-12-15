import { expect, it, vi } from 'vitest';
import { isMacPlatform } from './utils/keybindings';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import App from './App';
import { installSelectionPaneR1Fixture, R1 } from './test/selectionPaneR1Fixture';

// Command bookmarks are managed from the command palette (Notes moved into Ideas).
it.each(['bookmarks'])('exposes %s initial-load failure and retries through the real provider', async kind => {
  const fixture = installSelectionPaneR1Fixture();
  const originalFetch = globalThis.fetch;
  let failed = true;
  const item = { id: 'recovered-bookmark', name: 'Recovered bookmark', command: 'printf test', category: 'General' };
  vi.stubGlobal('fetch', vi.fn((input, options = {}) => {
    if (new URL(String(input), window.location.origin).pathname === `/api/${kind}` && (!options.method || options.method === 'GET')) {
      return Promise.resolve(new Response(JSON.stringify(failed ? { error: 'Synthetic list unavailable' } : { [kind]: [item] }), { status: failed ? 503 : 200, headers: { 'Content-Type': 'application/json' } }));
    }
    return originalFetch(input, options);
  }));
  try {
    render(<App />);
    fireEvent.change(await screen.findByLabelText('Username'), { target: { value: R1.username } });
    fireEvent.change(screen.getByLabelText('Password'), { target: { value: R1.password } });
    fireEvent.click(screen.getByRole('button', { name: 'Initialize Session' }));
    await screen.findByRole('button', { name: /^(Hide|Show) threads$/ });
    fireEvent.keyDown(document, { key: 'k', [isMacPlatform() ? 'metaKey' : 'ctrlKey']: true });
    fireEvent.click(await screen.findByRole('option', { name: /Open Bookmarks/ }));
    expect(await screen.findByRole('alert')).toHaveTextContent(`Could not load ${kind}`);
    failed = false;
    fireEvent.click(screen.getByRole('button', { name: `Retry loading ${kind}`, exact: true }));
    expect(await screen.findByText(item.name, { exact: true })).toBeInTheDocument();
    await waitFor(() => expect(screen.queryByRole('alert')).not.toBeInTheDocument());
    expect(fixture.sendCalls()).toEqual([]);
  } finally { cleanup(); fixture.restore(); }
});
