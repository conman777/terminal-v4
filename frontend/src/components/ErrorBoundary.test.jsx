import { afterEach, expect, it, vi } from 'vitest';
import { fireEvent, render, screen } from '@testing-library/react';
import { ErrorBoundary } from './ErrorBoundary';

afterEach(() => vi.restoreAllMocks());

it('announces a failed view and lets Retry recover without showing internal errors', () => {
  vi.spyOn(console, 'error').mockImplementation(() => {});
  let fails = true;
  function View() { if (fails) throw new Error('synthetic internal diagnostic'); return <p>Terminal ready</p>; }
  render(<ErrorBoundary name="terminal"><View /></ErrorBoundary>);
  expect(screen.getByRole('alert')).toHaveTextContent('Unable to display terminal');
  expect(screen.queryByText('synthetic internal diagnostic')).not.toBeInTheDocument();
  fails = false;
  fireEvent.click(screen.getByRole('button', { name: 'Retry', exact: true }));
  expect(screen.getByText('Terminal ready')).toBeVisible();
  expect(screen.queryByRole('alert')).not.toBeInTheDocument();
});

it('offers a reload action only when asked, and calls window.location.reload', () => {
  vi.spyOn(console, 'error').mockImplementation(() => {});
  const reload = vi.fn();
  vi.spyOn(window, 'location', 'get').mockReturnValue({ ...window.location, reload });
  function Broken() { throw new Error('synthetic crash'); }
  const view = render(<ErrorBoundary name="workspace"><Broken /></ErrorBoundary>);
  expect(screen.queryByRole('button', { name: 'Reload app' })).not.toBeInTheDocument();
  view.unmount();
  render(<ErrorBoundary name="workspace" showReload><Broken /></ErrorBoundary>);
  fireEvent.click(screen.getByRole('button', { name: 'Reload app' }));
  expect(reload).toHaveBeenCalledTimes(1);
});

it('clears a failure when resetKey changes without disturbing a sibling boundary', () => {
  vi.spyOn(console, 'error').mockImplementation(() => {});
  function View({ id }) { if (id === 'bad') throw new Error('synthetic crash'); return <p>{`Ready ${id}`}</p>; }
  const tree = key => <><ErrorBoundary name="a" resetKey={key}><View id={key} /></ErrorBoundary><ErrorBoundary name="b" resetKey="b"><View id="sibling" /></ErrorBoundary></>;
  const view = render(tree('bad'));
  expect([screen.getAllByRole('alert').length, screen.getByText('Ready sibling') !== null]).toEqual([1, true]);
  view.rerender(tree('good'));
  expect([screen.queryByRole('alert'), screen.getByText('Ready good') !== null, screen.getByText('Ready sibling') !== null]).toEqual([null, true, true]);
});
