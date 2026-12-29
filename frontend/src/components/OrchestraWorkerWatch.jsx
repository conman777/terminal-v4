import { useEffect, useMemo } from 'react';
import { useStructuredSession } from '../hooks/useStructuredSession';
import { workerSnapshot } from '../utils/orchestraGraph';

// Follows one Orchestra worker thread and reports what it is doing to the lead's canvas.
export function OrchestraWorkerWatch({ worker, onReport, onApprover }) {
  const { messages, currentToolCalls, pendingApproval, isStreaming, isApproving, approve, reviewApproval, actionError, requiresCleanup, isInterrupting, turnStatus, turnStatusSeq } = useStructuredSession({
    sessionId: worker.sessionId, active: true,
    ...(worker.runtime ? { runtime: worker.runtime } : {}),
    ...(worker.status ? { status: worker.status, statusSeq: worker.statusSeq } : {}),
  });
  const status = worker.statusSeq > (turnStatusSeq || 0) ? worker.status : turnStatus || worker.status;
  const snapshot = useMemo(() => workerSnapshot({ messages, toolCalls: currentToolCalls, pendingApproval, isStreaming, status, taskRunning: worker.taskRunning }),
    [messages, currentToolCalls, pendingApproval, isStreaming, status, worker.taskRunning]);
  useEffect(() => {
    onReport(worker.sessionId, { ...snapshot, helpers: snapshot.helpers || [], approval: pendingApproval, isApproving: Boolean(isApproving || requiresCleanup || isInterrupting), isStreaming, approvalError: actionError });
  }, [onReport, worker.sessionId, snapshot, pendingApproval, isApproving, requiresCleanup, isInterrupting, isStreaming, actionError]);
  useEffect(() => {
    onApprover(worker.sessionId, pendingApproval ? (approved, answers, options) => approved === 'review' ? reviewApproval(pendingApproval) : approve(approved, pendingApproval, answers, options) : null);
    return () => onApprover(worker.sessionId, null);
  }, [onApprover, worker.sessionId, pendingApproval, approve, reviewApproval]);
  return null;
}
