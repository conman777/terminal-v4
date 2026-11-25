import { lazy } from 'react';
import { afterEach, expect, it, vi } from 'vitest';
import { render, screen } from '@testing-library/react';
import { LazyPanel } from './LazyPanel';

afterEach(() => vi.restoreAllMocks());

it('renders a lazy child once its chunk resolves', async () => {
  const Panel = lazy(() => Promise.resolve({ default: () => <p>Panel ready</p> }));
  render(<LazyPanel name="the panel"><Panel /></LazyPanel>);
  expect(await screen.findByText('Panel ready')).toBeInTheDocument();
});

it('contains a failed chunk to a notice and leaves siblings running', async () => {
  vi.spyOn(console, 'error').mockImplementation(() => {});
  const Broken = lazy(() => Promise.reject(new Error('synthetic chunk failure')));
  render(<><p>Workspace</p><LazyPanel name="the panel"><Broken /></LazyPanel></>);
  expect(await screen.findByRole('alert')).toHaveTextContent('Couldn’t load the panel');
  expect(screen.getByText('Workspace')).toBeInTheDocument();
});
