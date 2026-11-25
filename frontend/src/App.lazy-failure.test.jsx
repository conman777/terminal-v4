import { afterEach, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import App from './App.jsx';
import { installSelectionPaneR1Fixture, R1 } from './test/selectionPaneR1Fixture.js';

vi.mock('./components/CommandPalette', () => { throw new Error('synthetic chunk failure'); });

let fixture;
afterEach(() => { cleanup(); fixture?.restore(); vi.restoreAllMocks(); });

it('keeps the workspace running when an on-demand panel fails to load', async () => {
  fixture = installSelectionPaneR1Fixture();
  vi.spyOn(console, 'error').mockImplementation(() => {});
  vi.spyOn(navigator, 'platform', 'get').mockReturnValue('MacIntel');
  Object.defineProperty(window, 'visualViewport', { configurable: true, value: { width: 1440, height: 900, addEventListener() {}, removeEventListener() {} } });
  vi.stubGlobal('ResizeObserver', class { observe() {} disconnect() {} });
  render(<App />);
  fireEvent.change(await screen.findByLabelText('Username'), { target: { value: R1.username } });
  fireEvent.change(screen.getByLabelText('Password'), { target: { value: R1.password } });
  fireEvent.click(screen.getByRole('button', { name: 'Initialize Session' }));
  await screen.findAllByRole('textbox', { name: 'Command composer' });
  fireEvent.keyDown(document.body, { key: 'k', metaKey: true });
  expect(await screen.findByRole('alert')).toHaveTextContent('Couldn’t load the command palette');
  expect(screen.queryByText(/Unable to display workspace/)).not.toBeInTheDocument();
  expect(screen.getAllByRole('textbox', { name: 'Command composer' }).length).toBeGreaterThan(0);
});
