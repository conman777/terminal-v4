import { act, fireEvent, render, screen, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import ChangePasswordModal from './ChangePasswordModal';
import { apiPost } from '../utils/api';
import * as AuthModule from '../contexts/AuthContext';

vi.mock('../utils/api', () => ({ apiPost: vi.fn() }));
beforeEach(() => vi.clearAllMocks());

describe('ChangePasswordModal', () => {
  it('contains focus, dismisses with Escape and restores its opener', () => {
    const onClose = vi.fn();
    const view = render(<><button>Account</button><ChangePasswordModal isOpen={false} onClose={onClose} /></>);
    const opener = screen.getByRole('button', { name: 'Account' });
    opener.focus();
    view.rerender(<><button>Account</button><ChangePasswordModal isOpen onClose={onClose} /></>);
    const dialog = screen.getByRole('dialog', { name: 'Change Password' });
    const close = within(dialog).getByRole('button', { name: 'Close' });
    const cancel = within(dialog).getByRole('button', { name: 'Cancel' });
    expect(dialog).toHaveFocus();
    close.focus();
    fireEvent.keyDown(close, { key: 'Tab', shiftKey: true });
    expect(cancel).toHaveFocus();
    fireEvent.keyDown(cancel, { key: 'Tab' });
    expect(close).toHaveFocus();
    fireEvent.keyDown(close, { key: 'Escape' });
    expect(onClose).toHaveBeenCalledTimes(1);
    view.rerender(<><button>Account</button><ChangePasswordModal isOpen={false} onClose={onClose} /></>);
    expect(opener).toHaveFocus();
  });

  it('announces a password mismatch without submitting a change', () => {
    render(<ChangePasswordModal isOpen onClose={vi.fn()} />);
    for (const [label, value] of [['Current Password', 'synthetic-current'], ['New Password', 'synthetic-new'], ['Confirm New Password', 'synthetic-mismatch']]) {
      fireEvent.change(screen.getByLabelText(label), { target: { value } });
    }
    fireEvent.click(screen.getByRole('button', { name: 'Change Password' }));
    expect(screen.getByRole('alert')).toHaveTextContent('New passwords do not match');
    expect(apiPost).not.toHaveBeenCalled();
  });

  it('asks for at least 10 characters in a new password without submitting a shorter one', () => {
    render(<ChangePasswordModal isOpen onClose={vi.fn()} />);
    for (const [label, value] of [['Current Password', 'synthetic-current'], ['New Password', '123456789'], ['Confirm New Password', '123456789']]) {
      fireEvent.change(screen.getByLabelText(label), { target: { value } });
    }
    fireEvent.click(screen.getByRole('button', { name: 'Change Password' }));
    expect(screen.getByRole('alert')).toHaveTextContent('Password must be at least 10 characters');
    expect(apiPost).not.toHaveBeenCalled();
  });

  describe('after a successful change', () => {
    afterEach(() => { vi.useRealTimers(); vi.restoreAllMocks(); });
    const fill = () => {
      for (const [label, value] of [['Current Password', 'synthetic-current'], ['New Password', 'synthetic-new'], ['Confirm New Password', 'synthetic-new']]) {
        fireEvent.change(screen.getByLabelText(label), { target: { value } });
      }
    };

    it('announces sign-out, then closes and signs out once after the confirmation delay', async () => {
      apiPost.mockResolvedValue({ success: true });
      const onClose = vi.fn();
      const onPasswordChanged = vi.fn();
      render(<ChangePasswordModal isOpen onClose={onClose} onPasswordChanged={onPasswordChanged} />);
      vi.useFakeTimers();
      fill();
      await act(async () => fireEvent.click(screen.getByRole('button', { name: 'Change Password' })));
      expect(screen.getByRole('status')).toHaveTextContent('Password changed. Signing you out…');
      expect(onPasswordChanged).not.toHaveBeenCalled();
      await act(async () => vi.advanceTimersByTime(1600));
      expect([onClose.mock.calls.length, onPasswordChanged.mock.calls.length]).toEqual([1, 1]);
    });

    it('still signs out immediately, only once, when dismissed before the delay ends', async () => {
      apiPost.mockResolvedValue({ success: true });
      const onClose = vi.fn();
      const onPasswordChanged = vi.fn();
      render(<ChangePasswordModal isOpen onClose={onClose} onPasswordChanged={onPasswordChanged} />);
      vi.useFakeTimers();
      fill();
      await act(async () => fireEvent.click(screen.getByRole('button', { name: 'Change Password' })));
      fireEvent.click(screen.getByRole('button', { name: 'Close' }));
      await act(async () => vi.advanceTimersByTime(1600));
      expect([onClose.mock.calls.length, onPasswordChanged.mock.calls.length]).toEqual([1, 1]);
    });

    it('does not sign out when the change fails', async () => {
      apiPost.mockRejectedValue(new Error('Current password is incorrect'));
      const onPasswordChanged = vi.fn();
      render(<ChangePasswordModal isOpen onClose={vi.fn()} onPasswordChanged={onPasswordChanged} />);
      fill();
      await act(async () => fireEvent.click(screen.getByRole('button', { name: 'Change Password' })));
      expect(screen.getByRole('alert')).toHaveTextContent('Current password is incorrect');
      fireEvent.click(screen.getByRole('button', { name: 'Cancel' }));
      expect(onPasswordChanged).not.toHaveBeenCalled();
    });

    it('falls back to a local-only AuthContext sign-out, never the revoked-token server logout', async () => {
      apiPost.mockResolvedValue({ success: true });
      const logout = vi.fn();
      const signOutLocally = vi.fn();
      vi.spyOn(AuthModule, 'useOptionalAuth').mockReturnValue({ logout, signOutLocally });
      render(<ChangePasswordModal isOpen onClose={vi.fn()} />);
      vi.useFakeTimers();
      fill();
      await act(async () => fireEvent.click(screen.getByRole('button', { name: 'Change Password' })));
      await act(async () => vi.advanceTimersByTime(1600));
      expect([signOutLocally.mock.calls.length, logout.mock.calls.length]).toEqual([1, 0]);
    });
  });
});
