import { render, waitFor } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { OrchestraWorkerWatch } from './OrchestraWorkerWatch';
import { useStructuredSession } from '../hooks/useStructuredSession';

vi.mock('../hooks/useStructuredSession', () => ({ useStructuredSession: vi.fn() }));
const approve = vi.fn(), reviewApproval = vi.fn();
beforeEach(() => { vi.clearAllMocks(); });

describe('OrchestraWorkerWatch', () => {
  it('reports the failed turn status and approval errors without publishing partial text', async () => {
    useStructuredSession.mockReturnValue({ messages: [{ role: 'user', content: 'Build it' }, { role: 'assistant', content: 'Partial output' }],
      currentToolCalls: [], isStreaming: false, turnStatus: 'failed', actionError: 'Decision was not accepted', approve, reviewApproval });
    const onReport = vi.fn();
    render(<OrchestraWorkerWatch worker={{ sessionId: 'worker', status: 'idle' }} onReport={onReport} onApprover={vi.fn()} />);
    await waitFor(() => expect(onReport).toHaveBeenLastCalledWith('worker', expect.objectContaining({ state: 'failed', reply: '', approvalError: 'Decision was not accepted' })));
  });

  it('uses a newer failed inventory status when the disconnected socket still looks busy', async () => {
    useStructuredSession.mockReturnValue({ messages: [{ role: 'user', content: 'Build it' }, { role: 'assistant', content: 'Partial output' }],
      currentToolCalls: [], isStreaming: true, turnStatus: 'running', turnStatusSeq: 10, approve, reviewApproval });
    const onReport = vi.fn();
    render(<OrchestraWorkerWatch worker={{ sessionId: 'worker', status: 'failed', statusSeq: 20 }} onReport={onReport} onApprover={vi.fn()} />);
    await waitFor(() => expect(onReport).toHaveBeenLastCalledWith('worker', expect.objectContaining({ state: 'failed', reply: '' })));
  });

  it('keeps a quiet worker working while the server says its task is running, and only then', async () => {
    useStructuredSession.mockReturnValue({ messages: [{ role: 'user', content: 'Build it' }], currentToolCalls: [], isStreaming: false, approve, reviewApproval });
    const onReport = vi.fn();
    const { rerender } = render(<OrchestraWorkerWatch worker={{ sessionId: 'worker', status: 'idle', taskRunning: true }} onReport={onReport} onApprover={vi.fn()} />);
    await waitFor(() => expect(onReport).toHaveBeenLastCalledWith('worker', expect.objectContaining({ state: 'working', activity: 'Working…' })));
    rerender(<OrchestraWorkerWatch worker={{ sessionId: 'worker', status: 'idle', taskRunning: false }} onReport={onReport} onApprover={vi.fn()} />);
    await waitFor(() => expect(onReport).toHaveBeenLastCalledWith('worker', expect.objectContaining({ state: 'failed' })));
  });

  it('forwards question answers and routes uncertain decisions to review', async () => {
    const pendingApproval = { approvalId: 'question', toolName: 'ask_user' };
    useStructuredSession.mockReturnValue({ messages: [], currentToolCalls: [], pendingApproval, isStreaming: false, approve, reviewApproval });
    const onApprover = vi.fn();
    render(<OrchestraWorkerWatch worker={{ sessionId: 'worker' }} onReport={vi.fn()} onApprover={onApprover} />);
    await waitFor(() => expect(onApprover).toHaveBeenCalled());
    const handler = onApprover.mock.calls.at(-1)[1];
    const answers = { choice: ['First'] };
    handler(true, answers);
    expect(approve).toHaveBeenCalledWith(true, pendingApproval, answers, undefined);
    handler('review');
    expect(reviewApproval).toHaveBeenCalledWith(pendingApproval);
  });

  it('reports the helpers a worker delegated to, and none when it has not', async () => {
    useStructuredSession.mockReturnValue({ messages: [{ role: 'user', content: 'Build it' },
      { role: 'tool', toolName: 'Task', toolCallId: 't1', toolInput: { description: 'Scan the tests', prompt: 'List the failing tests' }, result: 'Found 3 files' }],
    currentToolCalls: [{ toolName: 'Agent', toolCallId: 't2', toolInput: { description: 'Check the docs', prompt: 'Read README.md' }, status: 'running' }], isStreaming: true, approve, reviewApproval });
    const onReport = vi.fn();
    const { rerender } = render(<OrchestraWorkerWatch worker={{ sessionId: 'worker' }} onReport={onReport} onApprover={vi.fn()} />);
    await waitFor(() => expect(onReport).toHaveBeenLastCalledWith('worker', expect.objectContaining({ helpers: [
      expect.objectContaining({ title: 'Scan the tests', status: 'done', result: 'Found 3 files' }),
      expect.objectContaining({ title: 'Check the docs', status: 'working' }),
    ] })));
    useStructuredSession.mockReturnValue({ messages: [{ role: 'user', content: 'Build it' }], currentToolCalls: [], isStreaming: true, approve, reviewApproval });
    rerender(<OrchestraWorkerWatch worker={{ sessionId: 'worker2' }} onReport={onReport} onApprover={vi.fn()} />);
    await waitFor(() => expect(onReport).toHaveBeenLastCalledWith('worker2', expect.objectContaining({ helpers: [] })));
  });
});
