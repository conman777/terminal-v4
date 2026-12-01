import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import App from './App';
import { installSelectionPaneR1Fixture, R1 } from './test/selectionPaneR1Fixture';

const json = (body, status = 200) => new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });

describe('opening a thread from a push notification', () => {
  let fixture, workerListener, previousWorker;
  beforeEach(() => {
    fixture = installSelectionPaneR1Fixture();
    workerListener = null;
    previousWorker = Object.getOwnPropertyDescriptor(navigator, 'serviceWorker');
    Object.defineProperty(navigator, 'serviceWorker', {
      configurable: true,
      value: { addEventListener: (_, listener) => { workerListener = listener; }, removeEventListener() {} },
    });
    const fetch = globalThis.fetch;
    vi.stubGlobal('fetch', (input, options = {}) => {
      const url = new URL(String(input), location.href);
      if (options.method === 'PATCH' && url.pathname.endsWith(`/api/structured/sessions/${R1.b.id}/thread`)) {
        return Promise.resolve(json({ thread: { topic: R1.b.topic, projectPath: R1.cwd, archived: false } }));
      }
      if (options.method === 'PATCH' && url.pathname.endsWith('/api/structured/sessions/ss-deleted-thread/thread')) {
        return Promise.resolve(json({ error: 'not found' }, 404));
      }
      return fetch(input, options);
    });
  });
  afterEach(() => {
    cleanup();
    fixture.restore();
    window.history.replaceState(null, '', '/');
    if (previousWorker) Object.defineProperty(navigator, 'serviceWorker', previousWorker);
    else delete navigator.serviceWorker;
  });

  async function signIn() {
    render(<App />);
    fireEvent.change(await screen.findByLabelText('Username'), { target: { value: R1.username } });
    fireEvent.change(screen.getByLabelText('Password'), { target: { value: R1.password } });
    fireEvent.click(screen.getByRole('button', { name: 'Initialize Session' }));
  }

  const threadInAddress = () => new URL(window.location.href).searchParams.get('thread');

  it('opens the thread named in the launch address once sessions load and keeps the link in the address', async () => {
    window.history.replaceState(null, '', `/?thread=${encodeURIComponent(R1.b.id)}`);
    await signIn();
    await waitFor(() => expect(screen.getByRole('textbox', { name: 'Command composer' })).toHaveValue(R1.b.text));
    await waitFor(() => expect(threadInAddress()).toBe(R1.b.id));
  });

  it('falls back to the normal start thread and drops the parameter for an unknown or deleted id', async () => {
    window.history.replaceState(null, '', '/?x=1&thread=ss-deleted-thread');
    await signIn();
    await waitFor(() => expect(screen.getByRole('textbox', { name: 'Command composer' })).toHaveValue(R1.a.text));
    await waitFor(() => expect(window.location.search).toBe(`?x=1&thread=${R1.a.id}`));
  });

  it('shows the link of the active thread in the address bar as the user switches threads, without new history entries', async () => {
    const length = window.history.length;
    await signIn();
    await waitFor(() => expect(threadInAddress()).toBe(R1.a.id));
    fireEvent.click(await screen.findByRole('button', { name: `Select ${R1.b.topic}`, exact: true }));
    await waitFor(() => expect(threadInAddress()).toBe(R1.b.id));
    expect(window.history.length).toBe(length);
  });

  it('opens the thread a notification names while the app is already open', async () => {
    await signIn();
    await waitFor(() => expect(screen.getByRole('textbox', { name: 'Command composer' })).toHaveValue(R1.a.text));
    expect(workerListener).toBeTypeOf('function');
    act(() => workerListener({ data: { type: 'v4-open-thread', sessionId: R1.b.id } }));
    await waitFor(() => expect(screen.getByRole('textbox', { name: 'Command composer' })).toHaveValue(R1.b.text));
  });
});
