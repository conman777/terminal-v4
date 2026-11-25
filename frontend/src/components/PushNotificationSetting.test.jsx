import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';

const push = vi.hoisted(() => ({
  pushSupport: vi.fn(), currentPushSubscription: vi.fn(), enablePush: vi.fn(), disablePush: vi.fn(), sendTestPush: vi.fn(),
}));
vi.mock('../utils/pushNotifications', () => push);

const { PushNotificationSetting } = await import('./PushNotificationSetting');

afterEach(() => vi.resetAllMocks());

describe('PushNotificationSetting', () => {
  it('tells iPhone users to add the app to the Home Screen before offering a toggle', () => {
    push.pushSupport.mockReturnValue('ios-install');
    render(<PushNotificationSetting />);
    expect(screen.getByText(/add V4 to your Home Screen first/)).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'On' })).toBeNull();
  });

  it('asks for the secure address on plain HTTP', () => {
    push.pushSupport.mockReturnValue('insecure');
    render(<PushNotificationSetting />);
    expect(screen.getByText(/Open V4 at its https:\/\/ address/)).toBeInTheDocument();
  });

  it('subscribes this device, then offers a test notification and turning it off', async () => {
    push.pushSupport.mockReturnValue('ready');
    push.currentPushSubscription.mockResolvedValue(null);
    push.enablePush.mockResolvedValue('subscribed');
    push.sendTestPush.mockResolvedValue({ sent: 1 });
    render(<PushNotificationSetting />);
    fireEvent.click(await screen.findByRole('button', { name: 'On' }));
    await waitFor(() => expect(screen.getByRole('button', { name: 'On' })).toHaveAttribute('aria-pressed', 'true'));
    fireEvent.click(screen.getByRole('button', { name: 'Send a test' }));
    expect(await screen.findByText('Test notification sent.')).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Off' }));
    await waitFor(() => expect(screen.getByRole('button', { name: 'Off' })).toHaveAttribute('aria-pressed', 'true'));
    expect(push.disablePush).toHaveBeenCalled();
  });

  it('explains a declined permission prompt and stays off', async () => {
    push.pushSupport.mockReturnValue('ready');
    push.currentPushSubscription.mockResolvedValue(null);
    push.enablePush.mockResolvedValue('denied');
    render(<PushNotificationSetting />);
    fireEvent.click(await screen.findByRole('button', { name: 'On' }));
    expect(await screen.findByText(/Notifications are blocked for this site/)).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Off' })).toHaveAttribute('aria-pressed', 'true');
  });

  it('shows the server error when subscribing fails', async () => {
    push.pushSupport.mockReturnValue('ready');
    push.currentPushSubscription.mockResolvedValue({ endpoint: 'x' });
    push.sendTestPush.mockRejectedValue(new Error('The push service did not accept the test notification'));
    render(<PushNotificationSetting />);
    fireEvent.click(await screen.findByRole('button', { name: 'Send a test' }));
    expect(await screen.findByRole('alert')).toHaveTextContent('The push service did not accept the test notification');
  });
});
