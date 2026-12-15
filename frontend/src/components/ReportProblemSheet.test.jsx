import { render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { beforeEach, expect, it, vi } from 'vitest';

const apiFetch = vi.fn();
vi.mock('../utils/api', () => ({ apiFetch: (...args) => apiFetch(...args) }));
const { ReportProblemSheet } = await import('./ReportProblemSheet');

const context = { screen: '/', thread: { id: 'ss-1', title: 'Fix login bug' }, errors: [{ source: 'error', message: 'x' }], requests: [], device: { viewport: '390×844 @3x' } };

beforeEach(() => {
  apiFetch.mockReset();
  globalThis.URL.createObjectURL = vi.fn(() => 'blob:shot');
  globalThis.URL.revokeObjectURL = vi.fn();
});

it('waits for the screenshot, then sends the note, context and picture', async () => {
  const user = userEvent.setup();
  apiFetch.mockResolvedValue({ ok: true, json: async () => ({ problem: { id: 'p1' } }) });
  const onSent = vi.fn();
  const view = render(<ReportProblemSheet open screenshot="pending" context={context} onClose={vi.fn()} onSent={onSent} />);
  expect(screen.getByRole('status')).toHaveTextContent('Taking screenshot…');
  await user.type(screen.getByRole('textbox', { name: 'What went wrong?' }), 'Send stays grey');
  expect(screen.getByRole('button', { name: 'Send' })).toBeDisabled();
  expect(screen.getByText('Thread "Fix login bug"')).toBeVisible();
  expect(screen.getByText('1 error in the last 10 minutes')).toBeVisible();

  const shot = new Blob(['jpeg'], { type: 'image/jpeg' });
  view.rerender(<ReportProblemSheet open screenshot={shot} context={context} onClose={vi.fn()} onSent={onSent} />);
  await user.click(screen.getByRole('button', { name: 'Send' }));

  await waitFor(() => expect(onSent).toHaveBeenCalledWith({ id: 'p1' }));
  const [url, options] = apiFetch.mock.calls[0];
  expect([url, options.method, options.body.get('note'), JSON.parse(options.body.get('context')), options.body.get('screenshot').size])
    .toEqual(['/api/problems', 'POST', 'Send stays grey', context, shot.size]);
  expect(screen.getByRole('status')).toHaveTextContent('Saved on your Mac');
});

it('can send a note without the screenshot and keeps the note when saving fails', async () => {
  const user = userEvent.setup();
  apiFetch.mockResolvedValue({ ok: false, json: async () => ({ error: 'Disk full' }) });
  render(<ReportProblemSheet open screenshot={new Blob(['jpeg'])} context={context} onClose={vi.fn()} />);
  await user.type(screen.getByRole('textbox', { name: 'What went wrong?' }), 'Layout jumps');
  await user.click(screen.getByRole('checkbox', { name: 'Include screenshot' }));
  await user.click(screen.getByRole('button', { name: 'Send' }));
  expect(await screen.findByRole('alert')).toHaveTextContent('Disk full');
  expect(apiFetch.mock.calls[0][1].body.get('screenshot')).toBeNull();
  expect(screen.getByRole('textbox', { name: 'What went wrong?' })).toHaveValue('Layout jumps');
});

it('needs a note or a screenshot before sending', () => {
  render(<ReportProblemSheet open screenshot={null} context={context} onClose={vi.fn()} />);
  expect(screen.getByRole('button', { name: 'Send' })).toBeDisabled();
  expect(screen.getByText('No screenshot')).toBeVisible();
});
