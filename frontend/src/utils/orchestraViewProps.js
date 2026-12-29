export function buildOrchestraViewProps({
  sessionId, session, graph, structured, sessionInputAllowed, agentExecutionAllowed,
  isCodexSession, isClaudeChat, onSend, selectedStep, onSelectStep, workspacePath, onFileClick, onOpenThread, team, teamEdit, modelLabel, sharedFolder,
}) {
  return {
    sessionId,
    onReviewApproval: agentExecutionAllowed ? structured.reviewApproval : undefined,
    requiresCleanup: structured.requiresCleanup,
    isInterrupting: structured.isInterrupting,
    steps: graph.steps,
    flow: graph.flow,
    allowApprovalForSession: isCodexSession || isClaudeChat,
    onSend: sessionInputAllowed ? onSend : undefined,
    model: session?.model || '',
    ...(modelLabel ? { modelLabel } : {}),
    ...(sharedFolder ? { sharedFolder } : {}),
    isStreaming: structured.isStreaming,
    onApprove: agentExecutionAllowed ? structured.approve : undefined,
    isApproving: structured.isApproving,
    approvalError: structured.actionError,
    selectedKey: selectedStep?.key ?? null,
    onSelect: sessionInputAllowed ? onSelectStep : undefined,
    workspacePath,
    onFileClick,
    ...(onOpenThread ? { onOpenThread } : {}),
    team,
    ...(teamEdit ? { teamEdit } : {}),
  };
}
