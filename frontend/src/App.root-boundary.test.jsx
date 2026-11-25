import { afterEach, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import App from './App.jsx';
import { installSelectionPaneR1Fixture, R1 } from './test/selectionPaneR1Fixture.js';

vi.mock('./components/ThreadsSidebar', () => ({ default: () => { throw new Error('synthetic workspace crash'); } }));

let fixture;
afterEach(() => { cleanup(); fixture?.restore(); vi.restoreAllMocks(); });

it('shows a recoverable workspace error with a reload action instead of a blank screen', async () => {
  fixture = installSelectionPaneR1Fixture();
  vi.spyOn(console, 'error').mockImplementation(() => {});
  Object.defineProperty(window, 'visualViewport', { configurable: true, value: { width: 1440, height: 900, addEventListener() {}, removeEventListener() {} } });
  vi.stubGlobal('ResizeObserver', class { observe() {} disconnect() {} });
  const reload = vi.fn();
  vi.spyOn(window, 'location', 'get').mockReturnValue({ ...window.location, reload });
  render(<App />);
  fireEvent.change(await screen.findByLabelText('Username'), { target: { value: R1.username } });
  fireEvent.change(screen.getByLabelText('Password'), { target: { value: R1.password } });
  fireEvent.click(screen.getByRole('button', { name: 'Initialize Session' }));
  expect(await screen.findByRole('alert')).toHaveTextContent('Unable to display workspace');
  fireEvent.click(screen.getByRole('button', { name: 'Reload app' }));
  expect(reload).toHaveBeenCalledTimes(1);
});
