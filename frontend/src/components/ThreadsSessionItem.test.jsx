import userEvent from '@testing-library/user-event';
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import ThreadsSessionItem from './ThreadsSessionItem';

function buildSession(overrides = {}) {
  return {
    id: 'session-1',
    title: 'Old title',
    createdAt: '2026-03-05T18:00:00.000Z',
    thread: {
      topic: 'Old title',
      ...overrides.thread,
    },
    ...overrides,
  };
}

describe('ThreadsSessionItem', () => {
  beforeEach(() => {
    vi.restoreAllMocks();
  });

  it('wraps up and brings back a thread the server says can be wrapped up, without closing it', async () => {
    const user = userEvent.setup();
    const onUpdateThreadMetadata = vi.fn().mockResolvedValue({});
    const onClose = vi.fn();
    const lifecycle = { supported: true, settlementSupported: true, settled: false, canSettle: true, requiresAttention: false };
    const session = buildSession({ id: 'ss-work', runtime: 'v4', status: 'idle', threadLifecycle: lifecycle });
    const view = render(<ThreadsSessionItem session={session} onSelect={vi.fn()} onClose={onClose} onUpdateThreadMetadata={onUpdateThreadMetadata} />);
    await user.click(screen.getByRole('button', { name: 'Thread actions for Old title' }));
    await user.click(screen.getByRole('menuitem', { name: 'Wrap up' }));
    expect(onUpdateThreadMetadata).toHaveBeenCalledWith('ss-work', { settled: true });
    view.rerender(<ThreadsSessionItem session={{ ...session, threadLifecycle: { ...lifecycle, settled: true } }} onSelect={vi.fn()} onClose={onClose} onUpdateThreadMetadata={onUpdateThreadMetadata} />);
    await user.click(screen.getByRole('button', { name: 'Thread actions for Old title' }));
    await user.click(screen.getByRole('menuitem', { name: 'Bring back' }));
    expect(onUpdateThreadMetadata).toHaveBeenCalledWith('ss-work', { settled: false });
    expect(onClose).not.toHaveBeenCalled();
  });

  it('offers Later and Bring back only for supported structured threads', async () => {
    const user = userEvent.setup();
    const onUpdateThreadMetadata = vi.fn().mockResolvedValue({ snooze: { untilMs: 999999, afterSeq: 0 } });
    const session = buildSession({ id: 'ss-work', threadLifecycle: { supported: true, snoozed: false, requiresAttention: false } });
    const view = render(<ThreadsSessionItem session={session} onSelect={vi.fn()} onUpdateThreadMetadata={onUpdateThreadMetadata} />);
    await user.click(screen.getByRole('button', { name: 'Thread actions for Old title' }));
    await user.click(screen.getByRole('menuitem', { name: 'Later…' }));
    await user.click(screen.getByRole('menuitem', { name: /In 1 hour/ }));
    await waitFor(() => expect(onUpdateThreadMetadata).toHaveBeenCalledWith('ss-work', { snoozeForSeconds: 3600 }));
    view.rerender(<ThreadsSessionItem session={{ ...session, threadLifecycle: { supported: true, snoozed: true } }} onSelect={vi.fn()} onUpdateThreadMetadata={onUpdateThreadMetadata} />);
    await user.click(screen.getByRole('button', { name: 'Thread actions for Old title' }));
    await user.click(screen.getByRole('menuitem', { name: 'Bring back' }));
    await waitFor(() => expect(onUpdateThreadMetadata).toHaveBeenCalledWith('ss-work', { wakeSnooze: true }));
    view.rerender(<ThreadsSessionItem session={{ ...session, threadLifecycle: undefined }} onSelect={vi.fn()} onUpdateThreadMetadata={onUpdateThreadMetadata} />);
    await user.click(screen.getByRole('button', { name: 'Thread actions for Old title' }));
    expect(screen.queryByRole('menuitem', { name: /Later|Bring back/ })).not.toBeInTheDocument();
  });
  it('marks the provider and says how long a thread has been working', () => {
    vi.spyOn(Date, 'now').mockReturnValue(Date.parse('2026-03-05T18:10:00.000Z'));
    render(<ThreadsSessionItem session={buildSession({ id: 'ss-codex', runtime: 'codex' })} isBusy busySince={Date.parse('2026-03-05T18:06:30.000Z')} onSelect={vi.fn()} />);
    expect({
      provider: screen.getByRole('img', { name: 'Codex' }).classList.contains('thread-provider-codex'),
      working: screen.getByRole('img', { name: 'Working for 3m' }).textContent,
    }).toEqual({ provider: true, working: 'Working3m' });
  });

  it('links only https pull requests and keeps the row click from selecting the thread', () => {
    const onSelect = vi.fn();
    const pullRequest = { number: 5, title: 'Draft', state: 'OPEN', isDraft: true, checks: {} };
    const view = render(<ThreadsSessionItem session={buildSession()} gitDetails={{ pullRequest: { ...pullRequest, url: 'https://github.com/a/b/pull/5' }, diff: null }} onSelect={onSelect} />);
    fireEvent.click(screen.getByRole('link', { name: 'Pull request #5 is a draft: Draft' }));
    view.rerender(<ThreadsSessionItem session={buildSession()} gitDetails={{ pullRequest: { ...pullRequest, url: 'javascript:alert(1)' }, diff: null }} onSelect={onSelect} />);
    expect({ links: screen.queryAllByRole('link').length, selected: onSelect.mock.calls.length, chip: Boolean(screen.getByRole('img', { name: 'Pull request #5 is a draft: Draft' })) })
      .toEqual({ links: 0, selected: 0, chip: true });
  });

  it('prioritizes a pending request over the working indicator', () => {
    render(<ThreadsSessionItem session={buildSession({ id: 'ss-work', threadLifecycle: { supported: true, snoozed: false, requiresAttention: true } })} isBusy onSelect={vi.fn()} />);
    expect(screen.getByRole('img', { name: 'Needs attention' })).toBeVisible();
    expect(screen.queryByRole('img', { name: 'Working' })).not.toBeInTheDocument();
  });

  it('shows the title and status word on top, with project and branch underneath', () => {
    vi.spyOn(Date, 'now').mockReturnValue(new Date('2026-03-05T18:38:00.000Z').getTime());
    const { container, rerender } = render(
      <ThreadsSessionItem
        session={buildSession({ thread: { topic: 'Review the desktop UI' } })}
        projectName="terminal-v4"
        branch="fix/macos-app-verification"
        isBusy={true}
        isActive={false}
        onSelect={vi.fn()}
      />
    );
    const card = container.querySelector('.threads-session-item');
    const read = () => ({
      top: [...card.querySelector('.threads-row-main').children].map(node => node.textContent).filter(Boolean),
      foot: [...card.querySelector('.threads-card-foot').children].map(node => node.textContent),
    });
    const busy = read();
    rerender(<ThreadsSessionItem session={buildSession({ thread: { topic: 'Review the desktop UI' } })} projectName="terminal-v4" branch="fix/macos-app-verification" isBusy={false} isActive={false} onSelect={vi.fn()} />);
    expect([busy, read(), screen.queryByRole('img', { name: 'Working' })]).toEqual([
      { top: ['Review the desktop UI', 'Working'], foot: ['TV', 'terminal-v4', 'fix/macos-app-verification'] },
      { top: ['Review the desktop UI', '38m'], foot: ['TV', 'terminal-v4', 'fix/macos-app-verification'] },
      null,
    ]);
  });

  it('keeps pin and activity visible on inactive rows with working actions', async () => {
    const user = userEvent.setup();
    const onUnpin = vi.fn();
    const onArchive = vi.fn();
    const { container } = render(<ThreadsSessionItem session={buildSession({thread: {topic: 'Pinned work', pinned: true}})} projectName="Repo" branch="main" isActive={false} hasActivity onUnpin={onUnpin} onArchive={onArchive} onSelect={vi.fn()} />);
    expect(container.querySelector('.threads-session-item').className).toBe('threads-session-item threads-card');
    expect(screen.getByRole('img', {name: 'Pinned'})).toBeInTheDocument();
    expect(screen.getByRole('img', {name: 'Ready to review'})).toBeInTheDocument();
    await user.click(screen.getByRole('button', {name: 'Thread actions for Pinned work'}));
    await user.click(screen.getByRole('menuitem', {name: 'Unpin'}));
    await user.click(screen.getByRole('button', {name: 'Thread actions for Pinned work'}));
    await user.click(screen.getByRole('menuitem', {name: 'Archive'}));
    expect([onUnpin.mock.calls, onArchive.mock.calls]).toEqual([[['session-1']], [['session-1']]]);
  });

  it('renames the terminal label from the explicit rename action', () => {
    const onRenameSession = vi.fn();

    render(
      <ThreadsSessionItem
        session={buildSession()}
        isBusy={false}
        isActive={true}
        hasActivity={false}
        onSelect={vi.fn()}
        onPin={vi.fn()}
        onUnpin={vi.fn()}
        onArchive={vi.fn()}
        onUnarchive={vi.fn()}
        onTopicChange={vi.fn()}
        onRenameSession={onRenameSession}
        onClose={vi.fn()}
      />
    );

    fireEvent.mouseEnter(screen.getByText('Old title').closest('.threads-session-item'));
    fireEvent.click(screen.getByRole('button', { name: 'Thread actions for Old title' }));
    fireEvent.click(screen.getByRole('menuitem', { name: 'Rename thread' }));

    const input = screen.getByDisplayValue('Old title');
    fireEvent.change(input, { target: { value: 'New title' } });
    fireEvent.keyDown(input, { key: 'Enter' });

    expect(onRenameSession.mock.calls).toEqual([['session-1', 'New title']]);
  });

  it('shows a ready dot for inactive threads with completed activity', () => {
    const { container } = render(
      <ThreadsSessionItem
        session={buildSession()}
        isBusy={false}
        isActive={false}
        hasActivity={true}
        onSelect={vi.fn()}
        onPin={vi.fn()}
        onUnpin={vi.fn()}
        onArchive={vi.fn()}
        onUnarchive={vi.fn()}
        onTopicChange={vi.fn()}
        onRenameSession={vi.fn()}
        onClose={vi.fn()}
      />
    );

    expect(container.querySelector('.threads-session-indicator.ready')).toBeTruthy();
    expect(screen.getByLabelText('Ready to review')).toBeInTheDocument();
  });

  it('does not show the ready dot for the active thread', () => {
    const { container } = render(
      <ThreadsSessionItem
        session={buildSession()}
        isBusy={false}
        isActive={true}
        hasActivity={true}
        onSelect={vi.fn()}
        onPin={vi.fn()}
        onUnpin={vi.fn()}
        onArchive={vi.fn()}
        onUnarchive={vi.fn()}
        onTopicChange={vi.fn()}
        onRenameSession={vi.fn()}
        onClose={vi.fn()}
      />
    );

    expect(container.querySelector('.threads-session-indicator.ready')).toBeNull();
  });

  it('keeps sandbox launch controls out of the thread row actions', () => {
    render(
      <ThreadsSessionItem
        session={buildSession({
          sandbox: { mode: 'off' },
          thread: { sandboxMode: 'off', projectPath: 'C:\\repo' }
        })}
        isBusy={false}
        isActive={true}
        hasActivity={false}
        onSelect={vi.fn()}
        onPin={vi.fn()}
        onUnpin={vi.fn()}
        onArchive={vi.fn()}
        onUnarchive={vi.fn()}
        onUpdateThreadMetadata={vi.fn()}
        onTopicChange={vi.fn()}
        onRenameSession={vi.fn()}
        onClose={vi.fn()}
      />
    );

    fireEvent.mouseEnter(screen.getByText('Old title').closest('.threads-session-item'));

    expect(screen.queryByRole('button', { name: /sandbox/i })).not.toBeInTheDocument();
  });

  it('does not show stale sandbox badges from legacy session metadata', () => {
    const { container } = render(
      <ThreadsSessionItem
        session={buildSession({
          sandbox: { mode: 'workspace-write', workspaceRoot: 'C:\\repo' },
          thread: { sandboxMode: 'workspace-write', projectPath: 'C:\\repo' }
        })}
        isBusy={false}
        isActive={true}
        hasActivity={false}
        onSelect={vi.fn()}
        onPin={vi.fn()}
        onUnpin={vi.fn()}
        onArchive={vi.fn()}
        onUnarchive={vi.fn()}
        onUpdateThreadMetadata={vi.fn()}
        onTopicChange={vi.fn()}
        onRenameSession={vi.fn()}
        onClose={vi.fn()}
      />
    );

    expect(container.querySelector('.threads-session-sandbox-badge')).toBeNull();
  });
});


describe('ThreadsSessionItem keyboard navigation', () => {
  it('selects with Enter and Space and opens independent actions from the keyboard', async () => {
    const user = userEvent.setup();
    const onSelect = vi.fn();
    const onPin = vi.fn();
    render(<ThreadsSessionItem session={buildSession()} onSelect={onSelect} onPin={onPin} />);
    await user.tab();
    expect(screen.getByRole('button', { name: 'Select Old title' })).toHaveFocus();
    await user.keyboard('{Enter} ');
    expect(onSelect.mock.calls).toEqual([['session-1'], ['session-1']]);
    await user.tab();
    const actions = screen.getByRole('button', { name: 'Thread actions for Old title' });
    expect(actions).toHaveFocus();
    await user.keyboard('{Enter}');
    expect(screen.getByRole('menuitem', { name: 'Rename thread' })).toHaveFocus();
    await user.keyboard('{ArrowDown}{Enter}');
    expect(onPin.mock.calls).toEqual([['session-1']]);
    expect(onSelect).toHaveBeenCalledTimes(2);
    expect(actions).toHaveFocus();
    expect(screen.queryByRole('menu')).not.toBeInTheDocument();
  });

  it('copies the thread folder, branch and ID, and marks it unread', async () => {
    const writeText = vi.fn().mockResolvedValue();
    Object.defineProperty(navigator, 'clipboard', { configurable: true, value: { writeText } });
    const onMarkUnread = vi.fn();
    render(<ThreadsSessionItem session={buildSession({ cwd: '/work/app' })} branch="main" onMarkUnread={onMarkUnread} />);
    for (const action of ['Copy folder path', 'Copy branch name', 'Copy thread ID', 'Mark as unread']) {
      fireEvent.click(screen.getByRole('button', { name: 'Thread actions for Old title' }));
      await act(async () => { fireEvent.click(screen.getByRole('menuitem', { name: action })); });
    }
    await waitFor(() => expect(onMarkUnread).toHaveBeenCalled());
    expect([writeText.mock.calls, onMarkUnread.mock.calls]).toEqual([[['/work/app'], ['main'], ['session-1']], [['session-1']]]);
  });

  it('copies the thread link from the menu and says so', async () => {
    const writeText = vi.fn().mockResolvedValue();
    Object.defineProperty(navigator, 'clipboard', { configurable: true, value: { writeText } });
    render(<ThreadsSessionItem session={buildSession({ id: 'ss-0c4e8a1b' })} />);
    fireEvent.click(screen.getByRole('button', { name: 'Thread actions for Old title' }));
    await act(async () => { fireEvent.click(screen.getByRole('menuitem', { name: 'Copy link' })); });
    expect([writeText.mock.calls, screen.getByRole('status').textContent]).toEqual([[[`${window.location.origin}/?thread=ss-0c4e8a1b`]], 'Link copied']);
  });

  it('shows the usual error row with Retry when the link cannot be copied', async () => {
    const writeText = vi.fn().mockRejectedValue(new Error('denied'));
    Object.defineProperty(navigator, 'clipboard', { configurable: true, value: { writeText } });
    document.execCommand = vi.fn(() => false);
    render(<ThreadsSessionItem session={buildSession({ id: 'ss-0c4e8a1b' })} />);
    fireEvent.click(screen.getByRole('button', { name: 'Thread actions for Old title' }));
    await act(async () => { fireEvent.click(screen.getByRole('menuitem', { name: 'Copy link' })); });
    expect(screen.getByRole('alert').textContent).toBe('Could not copy link. Clipboard access was unavailable.');
    writeText.mockResolvedValue();
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Retry' })); });
    expect([screen.queryByRole('alert'), screen.getByRole('status').textContent]).toEqual([null, 'Link copied']);
    delete document.execCommand;
  });

  it('offers no link for a plain terminal session', () => {
    render(<ThreadsSessionItem session={buildSession({ id: 'term-1' })} />);
    fireEvent.click(screen.getByRole('button', { name: 'Thread actions for Old title' }));
    expect(screen.queryByRole('menuitem', { name: 'Copy link' })).toBe(null);
  });

  it('supports context-menu keys and returns focus after Escape', async () => {
    const user = userEvent.setup();
    render(<ThreadsSessionItem session={buildSession()} />);
    const select = screen.getByRole('button', { name: 'Select Old title' });
    select.focus();
    await user.keyboard('{Shift>}{F10}{/Shift}');
    expect(screen.getByRole('menu', {name: 'Actions for Old title'})).toBeInTheDocument();
    await user.keyboard('{End}');
    expect(screen.getByRole('menuitem', {name: 'Close thread'})).toHaveFocus();
    await user.keyboard('{Escape}');
    expect(screen.queryByRole('menu')).not.toBeInTheDocument();
    expect(select).toHaveFocus();
  });

  it('cancels a rename without changing the session or selecting it', async () => {
    const user = userEvent.setup();
    const onRenameSession = vi.fn();
    const onSelect = vi.fn();
    render(<ThreadsSessionItem session={buildSession()} onRenameSession={onRenameSession} onSelect={onSelect} />);
    await user.click(screen.getByRole('button', {name: 'Thread actions for Old title'}));
    await user.click(screen.getByRole('menuitem', {name: 'Rename thread'}));
    await user.clear(screen.getByRole('textbox', {name: 'Thread title'}));
    await user.type(screen.getByRole('textbox', {name: 'Thread title'}), 'Discarded{Escape}');
    expect(screen.getByRole('button', {name: 'Select Old title'})).toHaveFocus();
    expect(onRenameSession).not.toHaveBeenCalled();
    expect(onSelect).not.toHaveBeenCalled();
  });

  it('offers unpin and unarchive for a pinned archived thread without selecting it', async () => {
    const user = userEvent.setup();
    const onUnpin = vi.fn();
    const onUnarchive = vi.fn();
    const onClose = vi.fn();
    const onSelect = vi.fn();
    render(<ThreadsSessionItem session={buildSession({thread: {pinned: true, archived: true}})} onUnpin={onUnpin} onUnarchive={onUnarchive} onClose={onClose} onSelect={onSelect} />);
    for (const action of ['Unpin', 'Unarchive', 'Close thread']) {
      await user.click(screen.getByRole('button', {name: 'Thread actions for Old title'}));
      await user.click(screen.getByRole('menuitem', {name: action}));
    }
    expect([onUnpin.mock.calls, onUnarchive.mock.calls, onClose.mock.calls, onSelect.mock.calls]).toEqual([[['session-1']], [['session-1']], [['session-1']], []]);
  });
});


describe('ThreadsSessionItem actions and metadata', () => {
  it('catches a rejected rename, lets the draft change, and saves the corrected value', async () => {
    const user = userEvent.setup();
    const onRenameSession = vi.fn().mockRejectedValueOnce(new Error('Rename denied')).mockResolvedValueOnce(undefined);
    render(<ThreadsSessionItem session={buildSession()} onRenameSession={onRenameSession} />);
    await user.dblClick(screen.getByRole('button', {name: 'Select Old title'}));
    const input = screen.getByRole('textbox', {name: 'Thread title'});
    await user.clear(input);
    await user.type(input, 'First draft{Enter}');
    expect(await screen.findByRole('alert')).toHaveTextContent('Rename denied');
    expect(input).toHaveAttribute('aria-invalid', 'true');
    await user.clear(input);
    await user.type(input, 'Corrected draft{Enter}');
    expect(onRenameSession.mock.calls).toEqual([['session-1', 'First draft'], ['session-1', 'Corrected draft']]);
    expect(screen.queryByRole('textbox')).not.toBeInTheDocument();
    expect(screen.getByRole('button', {name: 'Select Old title'})).toHaveFocus();
    expect(screen.queryByRole('alert')).not.toBeInTheDocument();
  });

  it.each(['rejected promise', 'synchronous throw'])('catches a menu %s and clears feedback after retry', async failureMode => {
    const user = userEvent.setup();
    const error = new Error('Pin denied');
    const onPin = vi.fn().mockImplementationOnce(() => {
      if (failureMode === 'synchronous throw') throw error;
      return Promise.reject(error);
    }).mockResolvedValueOnce(undefined);
    render(<ThreadsSessionItem session={buildSession()} onPin={onPin} />);
    await user.click(screen.getByRole('button', {name: 'Thread actions for Old title'}));
    await user.click(screen.getByRole('menuitem', {name: 'Pin'}));
    expect(await screen.findByRole('alert')).toHaveTextContent('Pin denied');
    await user.click(screen.getByRole('button', {name: 'Retry'}));
    await waitFor(() => expect(screen.queryByRole('alert')).not.toBeInTheDocument());
    expect(onPin.mock.calls).toEqual([['session-1'], ['session-1']]);
  });

  it('preserves a pending rename across Escape and double click without taking focus after an async blur save', async () => {
    const user = userEvent.setup();
    let finishRename;
    const onRenameSession = vi.fn(() => new Promise(resolve => { finishRename = resolve; }));
    render(<><ThreadsSessionItem session={buildSession()} onRenameSession={onRenameSession} /><button>Next control</button></>);
    await user.dblClick(screen.getByRole('button', {name: 'Select Old title'}));
    const input = screen.getByRole('textbox', {name: 'Thread title'});
    await user.clear(input);
    await user.type(input, 'Saved draft{Enter}{Escape}');
    expect(input).toHaveValue('Saved draft');
    expect(input).toHaveAttribute('readonly');
    fireEvent.doubleClick(input.closest('.threads-session-item'));
    expect(input).toHaveValue('Saved draft');
    await user.click(screen.getByRole('button', {name: 'Next control'}));
    await act(async () => finishRename());
    expect(onRenameSession.mock.calls).toEqual([['session-1', 'Saved draft']]);
    expect(screen.queryByRole('textbox')).not.toBeInTheDocument();
    expect(screen.getByRole('button', {name: 'Next control'})).toHaveFocus();
  });

  it('retains the rename draft after failure and retries without duplicate pending submissions', async () => {
    const user = userEvent.setup();
    let finishRename;
    const onRenameSession = vi.fn()
      .mockImplementationOnce(() => new Promise(resolve => { finishRename = resolve; }))
      .mockResolvedValueOnce(undefined);
    render(<ThreadsSessionItem session={buildSession()} onRenameSession={onRenameSession} />);
    await user.dblClick(screen.getByRole('button', {name: 'Select Old title'}));
    const input = screen.getByRole('textbox', {name: 'Thread title'});
    await user.clear(input);
    await user.type(input, 'Retained draft{Enter}');
    expect(screen.getByRole('textbox', {name: 'Thread title'})).toHaveValue('Retained draft');
    fireEvent.keyDown(input, {key: 'Enter'});
    fireEvent.blur(input);
    expect(onRenameSession.mock.calls).toEqual([['session-1', 'Retained draft']]);
    await act(async () => finishRename({ok: false, error: new Error('Rename unavailable')}));
    expect(screen.getByRole('alert')).toHaveTextContent('Rename unavailable');
    expect(input).toHaveValue('Retained draft');
    await user.click(screen.getByRole('button', {name: 'Retry'}));
    await waitFor(() => expect(screen.queryByRole('textbox')).not.toBeInTheDocument());
    expect(screen.getByRole('button', {name: 'Select Old title'})).toHaveFocus();
    expect(onRenameSession.mock.calls).toEqual([['session-1', 'Retained draft'], ['session-1', 'Retained draft']]);
    expect(screen.queryByRole('alert')).not.toBeInTheDocument();
  });

  it.each([
    ['Pin', 'onPin', {}],
    ['Unpin', 'onUnpin', {pinned: true}],
    ['Archive', 'onArchive', {}],
    ['Unarchive', 'onUnarchive', {archived: true}],
    ['Close thread', 'onClose', {}],
  ])('reports %s failure and allows one retry while preserving selection', async (label, callback, thread) => {
    const user = userEvent.setup();
    let finishAction;
    const action = vi.fn()
      .mockImplementationOnce(() => new Promise(resolve => { finishAction = resolve; }))
      .mockResolvedValueOnce(undefined);
    const onSelect = vi.fn();
    render(<ThreadsSessionItem session={buildSession({thread})} onSelect={onSelect} {...{[callback]: action}} />);
    const actions = screen.getByRole('button', {name: 'Thread actions for Old title'});
    await user.click(actions);
    await user.click(screen.getByRole('menuitem', {name: label}));
    expect(actions).toBeDisabled();
    await user.click(actions);
    expect(screen.queryByRole('menu')).not.toBeInTheDocument();
    await act(async () => finishAction({ok: false, error: new Error('Action unavailable')}));
    expect(screen.getByRole('alert')).toHaveTextContent('Action unavailable');
    await user.click(screen.getByRole('button', {name: 'Retry'}));
    await waitFor(() => expect(screen.queryByRole('alert')).not.toBeInTheDocument());
    expect([action.mock.calls, onSelect.mock.calls]).toEqual([[['session-1'], ['session-1']], []]);
    expect(actions).toBeEnabled();
  });

  it('commits a rename on blur without taking focus from the next control', async () => {
    const user = userEvent.setup();
    const onRenameSession = vi.fn();
    render(<><ThreadsSessionItem session={buildSession()} onRenameSession={onRenameSession} /><button>Next control</button></>);
    await user.click(screen.getByRole('button', {name: 'Thread actions for Old title'}));
    await user.click(screen.getByRole('menuitem', {name: 'Rename thread'}));
    await user.clear(screen.getByRole('textbox', {name: 'Thread title'}));
    await user.type(screen.getByRole('textbox', {name: 'Thread title'}), '  Saved title  ');
    const next = screen.getByRole('button', {name: 'Next control'});
    await user.click(next);
    expect(onRenameSession.mock.calls).toEqual([['session-1', 'Saved title']]);
    expect(next).toHaveFocus();
  });

  it('dismisses actions on an outside click without changing session state', async () => {
    const user = userEvent.setup();
    const onClose = vi.fn();
    const onSelect = vi.fn();
    render(<><ThreadsSessionItem session={buildSession()} onClose={onClose} onSelect={onSelect} /><button>Outside</button></>);
    await user.click(screen.getByRole('button', {name: 'Thread actions for Old title'}));
    const outside = screen.getByRole('button', {name: 'Outside'});
    await user.click(outside);
    expect(screen.queryByRole('menu')).not.toBeInTheDocument();
    expect(outside).toHaveFocus();
    expect([onClose.mock.calls, onSelect.mock.calls]).toEqual([[], []]);
  });

  it('uses last activity for the timestamp and omits invalid dates', () => {
    const updatedAt = '2026-10-24T18:00:00.000Z';
    const {rerender, container} = render(<ThreadsSessionItem session={buildSession({updatedAt})} />);
    expect(container.querySelector('time')).toHaveAttribute('datetime', updatedAt);
    rerender(<ThreadsSessionItem session={buildSession({updatedAt: 'invalid'})} />);
    expect(container.querySelector('time')).not.toBeInTheDocument();
  });

  it('offers the Later times and a validated picked time, and sends only seconds', async () => {
    const user = userEvent.setup();
    const onUpdateThreadMetadata = vi.fn().mockResolvedValue({});
    const session = buildSession({ id: 'ss-work', threadLifecycle: { supported: true, snoozed: false, requiresAttention: false } });
    render(<ThreadsSessionItem session={session} onSelect={vi.fn()} onUpdateThreadMetadata={onUpdateThreadMetadata} />);
    const openLater = async () => {
      await user.click(screen.getByRole('button', { name: 'Thread actions for Old title' }));
      await user.click(screen.getByRole('menuitem', { name: 'Later…' }));
    };
    await openLater();
    const labels = screen.getAllByRole('menuitem').map(item => item.querySelector('span')?.textContent);
    expect(labels.slice(0, 2)).toEqual(['In 1 hour', 'In 3 hours']);
    expect(labels).toContain('Tomorrow morning');
    expect(labels.at(-1)).toBe('Pick a time…');
    await user.click(screen.getByRole('menuitem', { name: /In 3 hours/ }));
    await waitFor(() => expect(onUpdateThreadMetadata).toHaveBeenLastCalledWith('ss-work', { snoozeForSeconds: 10800 }));
    await openLater();
    await user.click(screen.getByRole('menuitem', { name: /Tomorrow morning/ }));
    await waitFor(() => expect(onUpdateThreadMetadata).toHaveBeenCalledTimes(2));
    const tomorrow = onUpdateThreadMetadata.mock.calls[1][1].snoozeForSeconds;
    expect(tomorrow).toBeGreaterThan(3600 * 9 - 1);
    expect(tomorrow).toBeLessThanOrEqual(3600 * 33);
    await openLater();
    await user.click(screen.getByRole('menuitem', { name: 'Pick a time…' }));
    const input = screen.getByLabelText('Bring it back at');
    fireEvent.change(input, { target: { value: '2999-01-01T09:00' } });
    await user.click(screen.getByRole('button', { name: 'Set' }));
    expect(await screen.findByRole('alert')).toHaveTextContent('between 1 minute and 30 days');
    expect(onUpdateThreadMetadata).toHaveBeenCalledTimes(2);
    const soon = new Date(Date.now() + 2 * 3600 * 1000);
    const local = `${soon.getFullYear()}-${String(soon.getMonth() + 1).padStart(2, '0')}-${String(soon.getDate()).padStart(2, '0')}T${String(soon.getHours()).padStart(2, '0')}:${String(soon.getMinutes()).padStart(2, '0')}`;
    fireEvent.change(input, { target: { value: local } });
    await user.click(screen.getByRole('button', { name: 'Set' }));
    await waitFor(() => expect(onUpdateThreadMetadata).toHaveBeenCalledTimes(3));
    expect(onUpdateThreadMetadata.mock.calls[2][1].snoozeForSeconds).toBeGreaterThan(2 * 3600 - 120);
    expect(onUpdateThreadMetadata.mock.calls[2][1].snoozeForSeconds).toBeLessThanOrEqual(2 * 3600);
  });

  it('shows an honest disabled reason for sessions that can never be settled', async () => {
    const user = userEvent.setup();
    const native = buildSession({ id: 'ss-native', runtime: 'claude', threadLifecycle: { supported: true, settlementSupported: false, requiresAttention: false } });
    const view = render(<ThreadsSessionItem session={native} onSelect={vi.fn()} onUpdateThreadMetadata={vi.fn()} />);
    await user.click(screen.getByRole('button', { name: 'Thread actions for Old title' }));
    const item = screen.getByRole('menuitem', { name: 'Wrap up unavailable' });
    expect(item).toBeDisabled();
    expect(item).toHaveAttribute('title', expect.stringContaining('cannot be verified'));
    expect(screen.queryByRole('menuitem', { name: 'Wrap up' })).not.toBeInTheDocument();
    view.rerender(<ThreadsSessionItem session={buildSession({ id: 'term-1' })} onSelect={vi.fn()} />);
    await user.click(screen.getByRole('button', { name: 'Thread actions for Old title' }));
    expect(screen.getByRole('menuitem', { name: 'Wrap up unavailable' })).toHaveAttribute('title', expect.stringContaining('Terminal sessions'));
  });
});
