import { fireEvent, render, screen } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';
import { DesktopConversationView } from './DesktopConversationView';
import { OutsideFolderApproval } from './OutsideFolderApproval';

const folder = '~/.codex/sessions';
const approval = {
  approvalId: 'outside-1', toolName: 'Read', toolInput: { file_path: '/Users/x/.codex/sessions/a.jsonl' },
  description: 'Claude wants to use Read.', outsideFolder: { path: folder, grantable: true },
};

describe('OutsideFolderApproval', () => {
  it('names the folder and offers allow once, allow the folder for this chat, and deny', () => {
    render(<OutsideFolderApproval approval={approval} onApprove={vi.fn()} />);
    expect([
      screen.getByText('Claude wants to read outside this project').tagName,
      screen.getByText(folder, { selector: 'code' }).tagName,
      screen.getAllByRole('button').map(button => button.getAttribute('aria-label') || button.textContent),
    ]).toEqual(['P', 'CODE', ['Allow once', `Allow ${folder} for this chat`, 'Deny']]);
  });

  it('sends each button\'s decision', () => {
    const onApprove = vi.fn();
    render(<OutsideFolderApproval approval={approval} onApprove={onApprove} />);
    fireEvent.click(screen.getByRole('button', { name: 'Allow once' }));
    fireEvent.click(screen.getByRole('button', { name: `Allow ${folder} for this chat` }));
    fireEvent.click(screen.getByRole('button', { name: 'Deny' }));
    expect(onApprove.mock.calls).toEqual([
      [true, approval, undefined, undefined],
      [true, approval, undefined, { forSession: true }],
      [false, approval, undefined, undefined],
    ]);
  });

  it('offers only allow once and deny when the folder is the whole disk or home', () => {
    const wide = { ...approval, outsideFolder: { path: '~', grantable: false } };
    render(<OutsideFolderApproval approval={wide} onApprove={vi.fn()} />);
    expect(screen.getAllByRole('button').map(button => button.textContent)).toEqual(['Allow once', 'Deny']);
  });

  it('answers Enter with allow once and Escape with deny while the card has focus', () => {
    const onApprove = vi.fn();
    render(<OutsideFolderApproval approval={approval} onApprove={onApprove} />);
    const card = screen.getByRole('group', { name: 'Approval required' });
    fireEvent.keyDown(card, { key: 'Enter' });
    fireEvent.keyDown(card, { key: 'Escape' });
    expect(onApprove.mock.calls).toEqual([[true, approval, undefined, undefined], [false, approval, undefined, undefined]]);
  });

  it('leaves Enter on a focused button to that button and ignores keys outside the card', () => {
    const onApprove = vi.fn();
    render(<><OutsideFolderApproval approval={approval} onApprove={onApprove} /><input aria-label="composer" /></>);
    fireEvent.keyDown(screen.getByRole('button', { name: 'Deny' }), { key: 'Enter' });
    fireEvent.keyDown(screen.getByLabelText('composer'), { key: 'Enter' });
    fireEvent.keyDown(screen.getByLabelText('composer'), { key: 'Escape' });
    expect(onApprove).not.toHaveBeenCalled();
  });

  it('does nothing while a decision is being submitted', () => {
    const onApprove = vi.fn();
    render(<OutsideFolderApproval approval={approval} disabled onApprove={onApprove} />);
    fireEvent.keyDown(screen.getByRole('group', { name: 'Approval required' }), { key: 'Escape' });
    fireEvent.click(screen.getByRole('button', { name: 'Allow once' }));
    expect(onApprove).not.toHaveBeenCalled();
  });
});

describe('DesktopConversationView outside-folder approvals', () => {
  const props = { turns: [], mode: 'structured', aiType: 'claude', connectionState: 'online', isSendReady: true, showHeader: false, isStreaming: true, allowApprovalForSession: true, exactSessionAllow: true };

  it('shows the outside-folder card instead of the generic approval', () => {
    const onApprove = vi.fn();
    render(<DesktopConversationView {...props} pendingApproval={approval} onApprove={onApprove} />);
    fireEvent.click(screen.getByRole('button', { name: `Allow ${folder} for this chat` }));
    expect([onApprove.mock.calls, screen.queryByRole('button', { name: 'Approve' }), screen.queryByRole('button', { name: 'Reject' })]).toEqual([[[true, approval, undefined, { forSession: true }]], null, null]);
  });

  it('keeps the usual approval card for requests inside the project', () => {
    const { outsideFolder, ...ordinary } = approval;
    render(<DesktopConversationView {...props} pendingApproval={{ ...ordinary, toolName: 'Edit', toolInput: { file_path: '/work/a.txt' } }} onApprove={vi.fn()} />);
    expect(screen.getAllByRole('button').map(button => button.textContent).filter(text => ['Approve', 'Reject', 'Allow all edits for this chat'].includes(text))).toEqual(['Approve', 'Allow all edits for this chat', 'Reject']);
    expect(screen.queryByRole('button', { name: 'Allow once' })).toBeNull();
  });
});
