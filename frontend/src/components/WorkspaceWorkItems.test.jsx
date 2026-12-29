import { act, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { setActiveEnvironment, setEnvironmentIdentity } from '../utils/remoteEnvironments';
import { WorkspaceToolsButton } from './WorkspaceToolsButton';

vi.mock('./WorkspaceGitPanel', () => ({ WorkspaceGitPanel: () => null }));
beforeEach(() => setEnvironmentIdentity('links-owner'));
afterEach(() => { localStorage.clear(); setEnvironmentIdentity(null); });

async function open(session, props) {
  const view = render(<WorkspaceToolsButton workspacePath="/app" currentSessionId={session} initialTool="git" {...props}/>);
  fireEvent.click(screen.getByRole('button', { name: 'Workspace tools' }));
  fireEvent.click(await screen.findByRole('button', { name: 'Links' }));
  return view;
}

function link(url) {
  fireEvent.change(screen.getByRole('textbox'), { target: { value: url } });
  fireEvent.click(screen.getByRole('button', { name: 'Link to thread' }));
}

it('saves a sanitized URL locally, adds it to a draft only when asked, and reopens the linked thread', async () => {
  const onInsertPrompt = vi.fn();
  const onSelectSession = vi.fn();
  const view = await open('thread-one', { onInsertPrompt });
  link('https://linear.app/team/issue/APP-9/title?token=secret');
  expect(onInsertPrompt).not.toHaveBeenCalled();
  expect(JSON.stringify(localStorage)).not.toContain('secret');
  expect(screen.getByRole('link')).toHaveAttribute('href', 'https://linear.app/team/issue/APP-9');
  fireEvent.click(screen.getByRole('button', { name: 'Add to draft' }));
  expect(onInsertPrompt).toHaveBeenCalledWith('Linear · team APP-9\nhttps://linear.app/team/issue/APP-9');
  view.unmount();
  await open('thread-two', { onSelectSession });
  fireEvent.click(screen.getByRole('button', { name: 'Open thread' }));
  expect(onSelectSession).toHaveBeenCalledWith('thread-one');
});

it('separates paired machines and accounts, rejects duplicates and unlinks locally', async () => {
  await open('current');
  const url = 'https://gitlab.com/test/team/-/merge_requests/7';
  link(url);
  link(url);
  expect(screen.getByRole('alert')).toHaveTextContent('already linked');
  act(() => setActiveEnvironment({ id: 'other' }));
  expect(screen.queryByRole('link')).toBeNull();
  act(() => setActiveEnvironment(null));
  fireEvent.click(screen.getByRole('button', { name: /Unlink/ }));
  expect(screen.queryByRole('link')).toBeNull();
  link(url);
  act(() => setEnvironmentIdentity('other-account'));
  expect(screen.queryByRole('link')).toBeNull();
});
