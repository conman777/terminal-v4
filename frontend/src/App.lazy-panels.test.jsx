import { afterEach, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import App from './App.jsx';
import { installSelectionPaneR1Fixture, R1 } from './test/selectionPaneR1Fixture.js';

let fixture;
afterEach(() => { cleanup(); fixture?.restore(); vi.restoreAllMocks(); });

async function openWorkspace() {
  fixture = installSelectionPaneR1Fixture();
  vi.spyOn(navigator, 'platform', 'get').mockReturnValue('MacIntel');
  Object.defineProperty(window, 'visualViewport', { configurable: true, value: { width: 1440, height: 900, addEventListener() {}, removeEventListener() {} } });
  vi.stubGlobal('ResizeObserver', class { observe() {} disconnect() {} });
  const view = render(<App />);
  fireEvent.change(await screen.findByLabelText('Username'), { target: { value: R1.username } });
  fireEvent.change(screen.getByLabelText('Password'), { target: { value: R1.password } });
  fireEvent.click(screen.getByRole('button', { name: 'Initialize Session' }));
  await screen.findAllByRole('textbox', { name: 'Command composer' });
  return view;
}

it('loads the command palette on demand, closes it, and reopens it', async () => {
  await openWorkspace();
  expect(screen.queryByRole('dialog', { name: 'Command palette' })).not.toBeInTheDocument();
  fireEvent.keyDown(document.body, { key: 'k', metaKey: true });
  const search = await screen.findByRole('combobox', { name: 'Search commands and threads' });
  fireEvent.keyDown(search, { key: 'Escape' });
  await waitFor(() => expect(screen.queryByRole('dialog', { name: 'Command palette' })).not.toBeInTheDocument());
  fireEvent.keyDown(document.body, { key: 'k', metaKey: true });
  expect(await screen.findByRole('dialog', { name: 'Command palette' })).toBeInTheDocument();
});

it.each([
  ['Open Files', 'Files'],
  ['Open Changes & Diff Inspector', 'Changes'],
])('reveals %s immediately when chosen in fullscreen', async (command, tab) => {
  await openWorkspace();
  fireEvent.click(await screen.findByRole('button', { name: 'More pane actions', exact: true }));
  fireEvent.click(screen.getByRole('button', { name: 'Fullscreen', exact: true }));
  expect(await screen.findByRole('button', { name: 'Exit fullscreen', exact: true })).toBeVisible();

  fireEvent.keyDown(document.body, { key: 'k', metaKey: true });
  fireEvent.click(await screen.findByRole('option', { name: command, exact: true }));

  expect(await screen.findByRole('tab', { name: tab, selected: true })).toBeVisible();
  expect(screen.queryByRole('button', { name: 'Exit fullscreen', exact: true })).toBeNull();
});

it('loads the project folder picker on demand from the New terminal shortcut', async () => {
  await openWorkspace();
  expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
  fireEvent.keyDown(document.body, { key: 't', metaKey: true });
  expect(await screen.findByRole('dialog', { name: 'New terminal' })).toBeInTheDocument();
});
