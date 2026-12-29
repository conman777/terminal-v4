import { fireEvent, render, screen } from '@testing-library/react';
import { expect, it, vi } from 'vitest';
import { ProblemsPanel } from './ProblemsPanel';

vi.mock('../utils/problemReport', () => ({ listProblems: async () => ({ problems: [] }) }));
vi.mock('../utils/api', () => ({ apiGet: async () => ({ ready: true, checks: [] }) }));

it('lets users run diagnostics from an empty report list', async () => {
  render(<ProblemsPanel open />);
  await screen.findByText(/No problems reported yet/);
  fireEvent.click(screen.getByRole('button', { name: 'Run diagnostics' }));
  expect(await screen.findByRole('button', { name: 'Check again' })).toBeEnabled();
});
