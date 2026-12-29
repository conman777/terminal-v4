import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { expect, it, vi } from 'vitest';
import { DesktopStatusBar } from './DesktopStatusBar';
import { apiFetch } from '../utils/api';

vi.mock('../contexts/AutocorrectContext', () => ({ useAutocorrect: () => ({ autocorrectEnabled: false }) }));
vi.mock('./TerminalMicButton', () => ({ TerminalMicButton: () => null }));
vi.mock('../utils/api', () => ({ apiFetch: vi.fn() }));

const key = 'sk-proj-' + 'x'.repeat(30);
function setup(value = '') {
  const props = { sessionId: 'test', composerSubmitDisabled: true, composerValue: value, onComposerChange: vi.fn(), onComposerSubmit: vi.fn() };
  const view = render(<DesktopStatusBar {...props} />);
  const input = screen.getByLabelText('Command composer');
  return { ...props, input, view };
}

it('intercepts mixed text and multiple keys before draft or attachment handling', () => {
  const { input, onComposerChange, onComposerSubmit } = setup('hello!');
  input.setSelectionRange(5, 6);
  const text = ' use ' + key + ' and ghp_' + 'a'.repeat(36);
  expect(fireEvent.paste(input, { clipboardData: { getData: () => text } })).toBe(false);
  expect(screen.getAllByLabelText(/Secret name/)).toHaveLength(2);
  expect(document.body.innerHTML).not.toContain(key);
  expect(onComposerChange).not.toHaveBeenCalled();
  expect(apiFetch).not.toHaveBeenCalled();
  fireEvent.click(screen.getByText('Insert redacted text'));
  expect(onComposerChange.mock.calls).toEqual([['hello use [redacted] and [redacted]']]);
  expect(onComposerSubmit).not.toHaveBeenCalled();
});

it('handles /secret locally even with submission disabled and only saves on confirmation', async () => {
  const { input, onComposerSubmit, onComposerChange } = setup('/secret');
  apiFetch.mockResolvedValueOnce({ ok: true });
  fireEvent.keyDown(input, { key: 'Enter' });
  fireEvent.change(screen.getByLabelText('Secret name 1'), { target: { value: 'TOKEN' } });
  fireEvent.change(screen.getByLabelText('Secret value 1'), { target: { value: key } });
  fireEvent.click(screen.getByText('Save to vault'));
  await waitFor(() => expect(screen.getByText('Saved')).toBeTruthy());
  expect(apiFetch).toHaveBeenCalledWith('/api/vault', expect.objectContaining({
    home: true, redirect: 'error', method: 'POST', body: { keyName: 'TOKEN', keyValue: key },
  }));
  expect(onComposerSubmit).not.toHaveBeenCalled();
  expect(onComposerChange).toHaveBeenCalledWith('');
});

it('clears pending review on account or session changes', () => {
  const { input, view, onComposerChange } = setup();
  fireEvent.paste(input, { clipboardData: { getData: () => '/secret ' + key } });
  expect(screen.getByLabelText('Secret value 1')).toHaveValue(key);
  view.rerender(<DesktopStatusBar sessionId="other" composerValue="" />);
  expect(screen.queryByLabelText('Secret value 1')).toBeNull();
  expect(onComposerChange).not.toHaveBeenCalled();
});

it('saves only a 1Password reference to the vault and never passes it to a chat', async () => {
  apiFetch.mockClear().mockResolvedValueOnce({ ok: true });
  const { input, onComposerSubmit, onComposerChange } = setup();
  const reference = 'op://Demo Vault/Synthetic item/API key';
  fireEvent.paste(input, { clipboardData: { getData: () => reference } });
  const entry = screen.getByLabelText('Secret value 1');
  expect(entry).toHaveValue(reference);
  expect(entry).toHaveAttribute('type', 'password');
  expect(screen.getByText(/reference only/i)).toBeTruthy();
  fireEvent.change(screen.getByLabelText('Secret name 1'), { target: { value: 'SERVICE' } });
  fireEvent.click(screen.getByText('Save to vault'));
  await screen.findByText('Saved');
  expect(apiFetch.mock.calls).toEqual([['/api/vault', expect.objectContaining({
    body: { keyName: 'SERVICE', keyValue: reference },
  })]]);
  fireEvent.click(screen.getByText('Insert redacted text'));
  expect(onComposerChange.mock.calls).toEqual([['[redacted]']]);
  expect(onComposerSubmit).not.toHaveBeenCalled();
});

it('checks 1Password reference structure in the masked entry before saving', () => {
  apiFetch.mockClear();
  const { input, onComposerChange } = setup('/secret');
  fireEvent.keyDown(input, { key: 'Enter' });
  fireEvent.change(screen.getByLabelText('Secret name 1'), { target: { value: 'TEST' } });
  fireEvent.change(screen.getByLabelText('Secret value 1'), { target: { value: 'op://Demo/NoField' } });
  fireEvent.click(screen.getByText('Save to vault'));
  expect(screen.getByRole('alert', { hidden: true })).toHaveTextContent('op://vault/item/field');
  expect(apiFetch).not.toHaveBeenCalled();
  expect(onComposerChange.mock.calls).toEqual([['']]);
});
