import { describe, expect, it, vi } from 'vitest';
import { buildOrchestraViewProps } from './orchestraViewProps';

const approve = vi.fn(); const reviewApproval = vi.fn(); const onSend = vi.fn(); const onSelectStep = vi.fn(); const onFileClick = vi.fn();
const base = () => ({
  sessionId: 'ss-1', session: { model: 'gpt-x' }, graph: { steps: [{ key: 'a' }], flow: { id: 'f' } }, workspacePath: '/repo',
  structured: { reviewApproval, requiresCleanup: true, isInterrupting: false, isStreaming: true, approve, isApproving: false, actionError: 'boom' },
  sessionInputAllowed: true, agentExecutionAllowed: true, isCodexSession: true, isClaudeChat: false,
  onSend, selectedStep: { key: 'a' }, onSelectStep, onFileClick, team: { members: [] },
});

describe('buildOrchestraViewProps', () => {
  it('assembles every OrchestraView prop from session, graph and structured state', () => {
    expect(buildOrchestraViewProps(base())).toEqual({
      sessionId: 'ss-1', onReviewApproval: reviewApproval, requiresCleanup: true, isInterrupting: false,
      steps: [{ key: 'a' }], flow: { id: 'f' }, allowApprovalForSession: true, onSend, model: 'gpt-x', isStreaming: true,
      onApprove: approve, isApproving: false, approvalError: 'boom', selectedKey: 'a', onSelect: onSelectStep,
      workspacePath: '/repo', onFileClick, team: { members: [] },
    });
  });

  it('passes the lead\'s friendly model label along only when there is one', () => {
    expect([buildOrchestraViewProps({ ...base(), modelLabel: 'Claude Code · Sonnet 4.6' }).modelLabel, 'modelLabel' in buildOrchestraViewProps(base())]).toEqual(['Claude Code · Sonnet 4.6', false]);
  });

  it('passes the team the user can edit along only when there is one', () => {
    const teamEdit = { team: null, members: [], agents: [], onChange: vi.fn() };
    expect([buildOrchestraViewProps({ ...base(), teamEdit }).teamEdit, 'teamEdit' in buildOrchestraViewProps(base())]).toEqual([teamEdit, false]);
  });

  it('tells the canvas when the folder is not a Git project', () => {
    expect([buildOrchestraViewProps({ ...base(), sharedFolder: true }).sharedFolder, 'sharedFolder' in buildOrchestraViewProps(base())]).toEqual([true, false]);
  });

  it('drops write actions for a read-only viewer and tolerates a missing model or selection', () => {
    const props = buildOrchestraViewProps({ ...base(), session: null, selectedStep: null, sessionInputAllowed: false, agentExecutionAllowed: false, isCodexSession: false });
    expect({ send: props.onSend, select: props.onSelect, approve: props.onApprove, review: props.onReviewApproval, model: props.model, selectedKey: props.selectedKey, session: props.allowApprovalForSession })
      .toEqual({ send: undefined, select: undefined, approve: undefined, review: undefined, model: '', selectedKey: null, session: false });
  });
});
