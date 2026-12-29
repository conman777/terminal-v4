import { environmentAllows } from '../utils/runtimePermissions';
import { getActiveEnvironment, getEnvironmentSignal, subscribeEnvironment } from '../utils/remoteEnvironments';
import { captureAuthScope, isAuthScopeCurrent } from '../utils/auth';
import { resolveAgentLaunchCommand } from '../utils/agentLauncher';
import { useRef, useState, useCallback, useEffect, useMemo, useId, memo, useSyncExternalStore } from 'react';
import './TerminalPane.css';
import { LazyTerminalChat } from './LazyTerminalChat';
import { AgentModelPicker } from './AgentModelPicker';
import { serviceTierEntry } from '../utils/agentServiceTier';
import { ComposerPicker } from './ComposerPicker';
import { FollowupQueueButton } from './FollowupQueueButton';
import { RemoteDraftNotice } from './RemoteDraftNotice';
import { ErrorBoundary } from './ErrorBoundary';
import { ConversationContextButton } from './ConversationContextButton';
import { DesktopStatusBar } from './DesktopStatusBar';
import { latestWorkspaceResponse } from '../utils/workspaceResponse';
import { useMobileChatTurns } from '../hooks/useMobileChatTurns';
import { useStructuredSession } from '../hooks/useStructuredSession';
import { useSessionBrowserApprovals } from '../hooks/useSessionBrowserApprovals';
import { useComposerDraft } from '../hooks/useComposerDraft';
import { useComposerFileAttachments } from '../hooks/useComposerFileAttachments';
import AttachmentDraftStatus from './AttachmentDraftStatus';
import { useSupervisedInputCapability } from '../hooks/useSupervisedInputCapability';
import { supervisedInputQueue } from '../utils/supervisedRawInputQueue';
import { useUserImageComposer } from '../hooks/useUserImageComposer';
import { LazyDesktopConversationView } from './LazyDesktopConversationView';
import { shouldFallbackToTerminalView } from '../utils/conversationMode';
import { getAiInitialCommand, getAiTypeOptions, inferSessionAiType } from '../utils/aiProviders';
import { useReadyAiOptions } from '../hooks/useReadyAiOptions';
import { isStructuredSessionId, getStructuredAgentLabel, getComposerPlaceholder, getStructuredModelAgentId } from '../utils/structuredSessions';
import { ThreadHandoff } from './ThreadHandoff';
import { buildThreadHandoff } from '../utils/nativeHandoff';
import { buildMentionThreads } from './composer-context/mentionThreads';
import { TerminalAddToChat, useTerminalAddToChat } from './composer-context/TerminalAddToChat';
import { resolveTerminalOwner } from './composer-context/addToChatState';
import { useCurrentPullRequest } from '../hooks/useCurrentPullRequest';
import { parseTerminalRuntimeInfo, resolveForegroundAiType } from '../utils/terminalRuntimeInfo';
import { ProjectBadge } from './ProjectBadge';
import { ThreadDetailsCard } from './ThreadDetailsCard';
import { withOrchestraInstructions } from '../utils/orchestraMode';
import { useOrchestraView } from '../hooks/useOrchestraView';
import { buildOrchestraGraph } from '../utils/orchestraGraph';
import { modelLabelFor } from '../utils/orchestraTeam';
import { useCatalogAgents } from '../hooks/useCatalogAgents';
import { OrchestraMark } from './OrchestraMark';
import { LazyOrchestraView } from './LazyOrchestraView';
import { OrchestraIdeasButton } from './OrchestraIdeasButton';
import { LazyOrchestraIdeasPanel } from './LazyOrchestraIdeasPanel';
import { useOrchestraIdeas } from '../hooks/useOrchestraIdeas';
import { registerIdeasPad } from '../utils/ideasPadRequests';
import { buildOrchestraViewProps } from '../utils/orchestraViewProps';
import { OrchestraWorkerWatch } from './OrchestraWorkerWatch';
import { useOrchestraTeam } from '../hooks/useOrchestraTeam';
import { useOrchestraResults } from '../hooks/useOrchestraResults';
import { useOrchestraThreadTeam } from '../hooks/useOrchestraThreadTeam';
import { apiFetch } from '../utils/api';
import { notifyAgent } from '../utils/agentNotifications';
import { loadStash, stashDraft, takeStashed } from '../utils/draftStash';
import { getNativeFollowupQueue } from '../utils/nativeFollowupQueue';
import { useServerFollowupQueue } from '../hooks/useServerFollowupQueue';
import { useStructuredComposerSubmit } from '../hooks/useStructuredComposerSubmit';
import { dismissLearningNudge, shouldNudgeLearning } from '../utils/learningNudge';
import { contextMeter } from '../utils/contextUsage';
import { OpenInEditorRow, PullRequestStatus, ThreadGitActions } from './ThreadCardActions';
import { ProjectScripts } from './ProjectScripts';
import { WorkspaceToolsButton } from './WorkspaceToolsButton';
import { useWorkspaceGitStatus } from '../hooks/useWorkspaceGitStatus';
import { useInstalledSkills } from '../hooks/useInstalledSkills';
import { useThreadDrawerTerminal } from '../hooks/useThreadDrawerTerminal';
import { ThreadTerminalDrawer } from './ThreadTerminalDrawer';
import { isCompanionSession } from '../utils/sidebarSessionScope';
import { projectNameFromPath } from '../utils/projectBadge';
import { useTerminalSession } from '../contexts/TerminalSessionContext';
import { extractTerminalPreviewLines, getPaneSessionLabel, isReasonablePaneSummary } from '../utils/terminalPaneSummary';
import { setVisibleInterval } from '../utils/visibleInterval';

const ACCESS_OPTIONS = [
  { value: 'supervised', label: 'Supervised', description: 'Ask before editing files or running commands' },
  { value: 'auto-edit', label: 'Auto', description: 'Run safe actions without asking, like Claude Code and Codex; ask before risky ones' },
  { value: 'full', label: 'Full access', description: 'Edit and run anything without asking' },
];

const TerminalPaneContent = function TerminalPaneContent({
  pane,
  isActive,
  isFullscreen,
  sessions,
  canSplit,
  canClose,
  onSessionSelect,
  onSplit,
  onClose,
  onFocus,
  onFullscreen,
  showPreview,
  showBrowser = false,
  onToggleBrowser,
  onOpenFiles,
  onRevealProjectFile,
  onFindInThread,
  onStartThreadWithPrompt,
  onMinimizeMainTerminal,
  keybarOpen,
  viewportHeight,
  onUrlDetected,
  fontSize,
  webglEnabled,
  sessionActivity,
  projectInfo,
  sessionAiTypes,
  customAiProviders = [],
  onSetSessionAiType,
  onAddCustomAiProvider,
  onStartWorkspaceTask,
  onSelectHistorySession,
  onWorkspaceResponseChange,
  desktopAllowTerminalInput = false,
  onCwdChange,
  onSessionBusyChange,
  currentDesktopId,
  fitSignal
}) {
  const environment = useSyncExternalStore(subscribeEnvironment, getActiveEnvironment);
  const terminalInputAllowed = environmentAllows(environment, 'terminalInput');
  const agentExecutionAllowed = environmentAllows(environment, 'agentExecute');
  const paneRef = useRef(null);
  const imageInputRef = useRef(null);
  const menuRef = useRef(null);
  const sessionTriggerRef = useRef(null);
  const sessionMenuId = useId();
  const detailsWrapRef = useRef(null);
  const detailsTriggerRef = useRef(null);
  const detailsPopoverId = useId();
  const moreMenuRef = useRef(null);
  const moreTriggerRef = useRef(null);
  const moreMenuId = useId();
  const prevActiveRef = useRef(isActive);
  const [isDragOver, setIsDragOver] = useState(false);
  const [isHeaderDragging, setIsHeaderDragging] = useState(false);
  const [showSessionMenu, setShowSessionMenu] = useState(false);
  const [moreMenuOpen, setMoreMenuOpen] = useState(false);
  const [threadAction, setThreadAction] = useState(null);
  const [threadRename, setThreadRename] = useState(null);
  const threadActionsRef = useRef(new Map());
  const [connectionState, setConnectionState] = useState('connecting');
  const [cwdSnapshot, setCwdSnapshot] = useState(null);
  const [refreshToken, setRefreshToken] = useState(0);
  const [isSessionBusy, setIsSessionBusy] = useState(false);
  const [launchQueued, setLaunchQueued] = useState(false);
  const { value: composerValue, setValue: setComposerValue, revision: composerDraftRevision, clearIfUnchanged: clearComposerDraft, error: composerDraftError, store: composerStore } = useComposerDraft(pane.sessionId);
  const [composerAttachments, setComposerAttachments, attachmentDraftError, retryAttachmentDraft, restoredAttachments, attachmentConflict, useSavedAttachments, validateAttachmentDraft, getAttachmentSelectionToken, isAttachmentSelectionTokenCurrent, attachmentDraftSaving, dispatchWithAttachmentDraft, waitForAttachmentPersistence] = useComposerFileAttachments(pane.sessionId);
  const [composerSubmitting, setComposerSubmitting] = useState(false);
  const composerRequestRef = useRef(null);
  const composerSessionRef = useRef(pane.sessionId);
  composerSessionRef.current = pane.sessionId;
  const [modelUpdate, setModelUpdate] = useState(null);
  const modelRequestRef = useRef(null);
  const [viewModeNotice, setViewModeNotice] = useState('');
  const [isNoticePersistent, setIsNoticePersistent] = useState(false);
  const [terminalPreview, setTerminalPreview] = useState('');
  const [terminalScreenSnapshot, setTerminalScreenSnapshot] = useState('');
  const [interactivePromptEvent, setInteractivePromptEvent] = useState(null);
  const [isTerminalPanelOpen, setIsTerminalPanelOpen] = useState(false);
  // Terminal v4 stable: PTY is always the primary surface for terminal-backed sessions.
  // Codex dual-mode UI has been removed.
  // VS Code parity: once the terminal host has mounted for this session,
  // keep it alive while the dock is collapsed so WebGL/xterm aren't torn down.
  const [terminalRuntimeLatched, setTerminalRuntimeLatched] = useState(false);
  const [gitBranchInfo, setGitBranchInfo] = useState(null);
  const [isLoadingGitBranches, setIsLoadingGitBranches] = useState(false);
  const [isSwitchingGitBranch, setIsSwitchingGitBranch] = useState(false);
  const conversationFallbackRef = useRef(false);
  const interactivePromptRef = useRef(null);
  const outputProbeRef = useRef('');
  const hasConnectedOnceRef = useRef(false);
  const focusTerminalRef = useRef(null);
  const handleToggleTerminalPanel = useCallback(() => {
    setIsTerminalPanelOpen((isOpen) => {
      const next = !isOpen;
      if (next) {
        conversationFallbackRef.current = false;
        setIsNoticePersistent(false);
        setViewModeNotice('');
      }
      return next;
    });
  }, []);

  const { activeSessionId, listSessionGitBranches, checkoutSessionGitBranch, sendToSession, sendRawToSession, renameSession, updateThreadMetadata, updateStructuredSessionSelection, updateStructuredSessionAccess, removeStructuredSessionFolder, createSession, selectSession, closeSession, restoreSession } = useTerminalSession();

  const selectableSessions = useMemo(
    () => sessions.filter((session) => !session.thread?.archived && !isCompanionSession(session)),
    [sessions]
  );
  const mentionThreads = useMemo(() => buildMentionThreads(selectableSessions, pane.sessionId), [selectableSessions, pane.sessionId]);
  const currentSession = selectableSessions.find(s => s.id === pane.sessionId);
  const isV4Session = isStructuredSessionId(pane.sessionId) && currentSession?.runtime === 'v4';
  const isCodexSession = currentSession?.runtime === 'codex';
  const isManagedConversation = isV4Session || isCodexSession;
  const shouldHighlightActiveChrome = isActive && selectableSessions.length > 1;
  const inferredAiType = isManagedConversation ? inferSessionAiType(currentSession) : sessionAiTypes?.[pane.sessionId] ?? inferSessionAiType(currentSession);
  const rawTopic = currentSession?.thread?.topic || null;
  const useTopic = isReasonablePaneSummary(rawTopic, currentSession?.thread?.topicAutoGenerated);
  const paneSummaryText = (useTopic ? rawTopic : null) || currentSession?.title || null;
  const currentSessionLabel = getPaneSessionLabel(currentSession);
  const paneProjectName = projectNameFromPath(currentSession?.thread?.projectPath || currentSession?.cwd);
  const runtimeInfo = useMemo(
    () => parseTerminalRuntimeInfo(terminalScreenSnapshot || terminalPreview, inferredAiType),
    [inferredAiType, terminalPreview, terminalScreenSnapshot]
  );
  const currentAiType = isManagedConversation ? inferredAiType : resolveForegroundAiType(inferredAiType, runtimeInfo, terminalScreenSnapshot);
  const launchCommand = getAiInitialCommand(currentAiType, customAiProviders);
  const allAiOptions = useMemo(() => getAiTypeOptions(customAiProviders), [customAiProviders]);
  const aiOptions = useReadyAiOptions(allAiOptions, currentAiType);
  const showSessionSelector = Boolean(currentSession);
  const isStructuredSession = isStructuredSessionId(pane.sessionId);
  const rawInputMode = useSupervisedInputCapability(isStructuredSession, pane.sessionId);
  const isClaudeChat = isStructuredSession && !isManagedConversation && currentSession?.aiType === 'claude';
  const modelAgentId = getStructuredModelAgentId(currentSession);
  const cwdSession = useRef({ id: pane.sessionId, generation: 0 });
  if (cwdSession.current.id !== pane.sessionId) cwdSession.current = { id: pane.sessionId, generation: cwdSession.current.generation + 1 };
  const cwdGeneration = cwdSession.current.generation;
  const currentCwd = cwdSnapshot?.sessionId === pane.sessionId && cwdSnapshot?.generation === cwdGeneration ? cwdSnapshot.cwd : null;

  const sessionCwd = isStructuredSession ? currentSession?.cwd || ''
    : currentCwd || currentSession?.cwd || (isActive ? projectInfo?.cwd : '') || '';
  const matchingProjectInfo = !isStructuredSession && sessionCwd && projectInfo?.cwd === sessionCwd ? projectInfo : null;
  const [detailsOpen, setDetailsOpen] = useState(false);
  const [drawerOpen, setDrawerOpen] = useState(false);
  const installedSkills = useInstalledSkills(isStructuredSession ? sessionCwd : '');
  const [planMode, setPlanMode] = useState(false);
  const [orchestraStep, setOrchestraStep] = useState(null);
  useEffect(() => { setOrchestraStep(null); }, [pane.sessionId]);
  const nativeQueue = useMemo(() => getNativeFollowupQueue(pane.sessionId), [pane.sessionId, composerStore]);
  const { items: queuedMessages, error: queueError } = useSyncExternalStore(nativeQueue.subscribe, nativeQueue.getSnapshot);
  const serverQueue = useServerFollowupQueue(isClaudeChat || isManagedConversation ? pane.sessionId : null);
  const [stashed, setStashed] = useState(loadStash);
  useEffect(() => { setPlanMode(false); }, [pane.sessionId]);
  const detailsVisible = Boolean(pane.sessionId) && detailsOpen;
  const threadGit = useWorkspaceGitStatus(sessionCwd, { enabled: Boolean(pane.sessionId) && (isActive || detailsOpen) });
  const drawerTerminal = useThreadDrawerTerminal({
    threadId: isStructuredSession ? pane.sessionId : null, cwd: sessionCwd, open: drawerOpen && terminalInputAllowed, enabled: terminalInputAllowed,
    sessions, createSession, closeSession, updateThreadMetadata, restoreSession,
  });
  const mentionPullRequests = useCurrentPullRequest(sessionCwd, threadGit.branch, { enabled: isStructuredSession && isActive });
  const mainTerminalOwner = useMemo(() => resolveTerminalOwner({ terminalId: pane.sessionId, sessions, activeThreadId: activeSessionId }), [activeSessionId, pane.sessionId, sessions]);
  const mainAddToChat = useTerminalAddToChat({ terminalId: pane.sessionId, owner: mainTerminalOwner, label: 'Terminal' });
  const drawerOwnerTitle = currentSession ? resolveTerminalOwner({ terminalId: pane.sessionId, sessions: [currentSession] })?.title : null;
  const drawerOwner = useMemo(() => (isStructuredSession && drawerOwnerTitle ? { threadId: pane.sessionId, title: drawerOwnerTitle } : null), [drawerOwnerTitle, isStructuredSession, pane.sessionId]);
  const sessionGitBranchInfo = gitBranchInfo?.sessionId === pane.sessionId ? gitBranchInfo : null;

  const sessionInputAllowed = isStructuredSession ? agentExecutionAllowed : terminalInputAllowed;
  const isTerminalBackedSession = Boolean(pane.sessionId) && !isStructuredSession;
  // Terminal v4 stable: terminal-backed sessions are always full-bleed PTY.
  // Structured (non-PTY) agent sessions keep the conversation surface.
  const useConversationFirstLayout = isStructuredSession;
  const useTerminalFirstLayout = isTerminalBackedSession;
  const findLabel = isTerminalBackedSession ? 'Find in terminal' : 'Find in thread';
  const shouldForcePromptDock = false;
  const isTerminalDockVisible = !isManagedConversation && (useTerminalFirstLayout || isTerminalPanelOpen);
  const shouldRenderTerminalRuntime = !isManagedConversation && (
    isTerminalBackedSession
    || isTerminalPanelOpen
    || terminalRuntimeLatched
  );

  useEffect(() => {
    if (isTerminalBackedSession || isTerminalPanelOpen) {
      setTerminalRuntimeLatched(true);
    }
  }, [isTerminalBackedSession, isTerminalPanelOpen]);

  const {
    turns,
    isLoading: isConversationHistoryLoading,
    isSendReady,
    handleTurn,
    handleRegisterSendText,
    handleChatSend,
    handleRawSend,
    handleInterrupt,
  } = useMobileChatTurns({
    sessionId: pane.sessionId ?? null,
    chatMode: Boolean(pane.sessionId) && !isStructuredSession,
  });

  const {
    messages: structuredMessages,
    currentToolCalls: structuredToolCalls,
    pendingApproval,
    pendingApprovals = [],
    isStreaming: structuredIsStreaming,
    connectionState: structuredConnectionState,
    reconnect: structuredReconnect,
    isHistoryOnly: structuredHistoryOnly,
    sendMessage: structuredSendMessage,
    checkPendingMessage: structuredCheckPendingMessage,
    retryPendingMessage: structuredRetryPendingMessage,
    interrupt: structuredInterrupt,
    approve: structuredApprove,
    reviewApproval: structuredReviewApproval,
    isSending: structuredIsSending,
    isApproving: structuredIsApproving,
    isInterrupting: structuredIsInterrupting,
    requiresCleanup: structuredRequiresCleanup,
    actionError: structuredActionError,
    controlState: structuredControlState,
    contextUsage: structuredContextUsage,
    controlError: structuredControlError,
  } = useStructuredSession({
    sessionId: isStructuredSession ? pane.sessionId : null,
    active: isStructuredSession,
    ...(isV4Session ? { aiType: currentSession.aiType, model: currentSession.model } : {}),
    ...(isClaudeChat ? { provider: 'claude' } : {}),
    ...(currentSession?.runtime ? { runtime: currentSession.runtime } : {}),
    ...(currentSession?.status ? { status: currentSession.status, statusSeq: currentSession.statusSeq } : {}),
  });
  const [orchestraOn, setOrchestraEnabled] = useOrchestraView(pane.sessionId, structuredMessages);
  const orchestraAvailable = isV4Session || isClaudeChat || isCodexSession;
  const orchestraActive = orchestraAvailable && orchestraOn;
  const [ideasOpen, setIdeasOpen] = useState(false);
  // Outside Orchestra the pad loads on first open and stays loaded, so closing it never drops a pending save.
  const [ideasRequested, setIdeasRequested] = useState(false);
  useEffect(() => {
    setIdeasOpen(false);
  }, [pane.sessionId]);
  const toggleIdeas = useCallback(() => {
    setIdeasRequested(true);
    setIdeasOpen(open => !open);
  }, []);
  useEffect(() => (sessionCwd ? registerIdeasPad(pane.sessionId, () => { setIdeasRequested(true); setIdeasOpen(true); }) : undefined), [pane.sessionId, sessionCwd]);
  const insertIdeasPlan = useCallback((prompt) => {
    setComposerValue(current => (current?.trim() ? `${current.trimEnd()}\n\n${prompt}` : prompt));
  }, [setComposerValue]);
  const orchestraIdeas = useOrchestraIdeas({
    workspacePath: sessionCwd,
    sessionId: pane.sessionId,
    currentSession,
    enabled: Boolean(sessionCwd) && (orchestraActive || ideasRequested),
    canExecute: sessionInputAllowed && agentExecutionAllowed,
  });
  const setOrchestraView = useCallback((enabled) => {
    setOrchestraEnabled(enabled);
    if (!enabled) setOrchestraStep(null);
  }, [setOrchestraEnabled]);
  const [orchestraTasks, setOrchestraTasks] = useState([]);
  const orchestraGraph = useMemo(
    () => (orchestraActive ? buildOrchestraGraph({ messages: structuredMessages, toolCalls: structuredToolCalls, pendingApproval, tasks: orchestraTasks }) : { steps: [], flow: null }),
    [orchestraActive, structuredMessages, structuredToolCalls, pendingApproval, orchestraTasks]
  );
  const leadCatalog = useCatalogAgents(orchestraActive);
  const orchestraModelLabel = useMemo(() => modelLabelFor(leadCatalog, currentSession?.model, currentSession?.aiType), [leadCatalog, currentSession?.model, currentSession?.aiType]);
  const orchestraTeam = useOrchestraTeam({
    lead: currentSession ? { id: currentSession.id } : null,
    messages: structuredMessages, steps: orchestraGraph.steps, sessions, leadStreaming: structuredIsStreaming,
  });
  const orchestraResults = useOrchestraResults({ tasks: orchestraTeam.control.tasks, workers: orchestraTeam.workers, workspacePath: sessionCwd, lookOnly: orchestraTeam.control.lookOnly === true });
  const orchestraTeamView = useMemo(() => (orchestraTeam.team ? {
    members: orchestraTeam.team.members, workers: orchestraTeam.workers, snapshots: orchestraTeam.snapshots, states: orchestraTeam.states, results: orchestraResults,
    failures: orchestraTeam.failures, unmerged: orchestraTeam.unmerged, notice: orchestraTeam.notice, control: sessionInputAllowed && agentExecutionAllowed ? orchestraTeam.control : undefined, onApproveWorker: orchestraTeam.approveWorker, onRetryWorker: orchestraTeam.retryWorker, onOpenWorker: selectSession,
  } : null), [sessionInputAllowed, agentExecutionAllowed, orchestraTeam.team, orchestraTeam.workers, orchestraTeam.snapshots, orchestraTeam.states, orchestraTeam.failures, orchestraTeam.unmerged, orchestraTeam.notice, orchestraTeam.control,
    orchestraTeam.approveWorker, orchestraTeam.retryWorker, selectSession, orchestraResults]);
  // What the thread's team will be for the next message: the one set up on the canvas before Start, else its history's.
  const threadTeam = useOrchestraThreadTeam(pane.sessionId, orchestraTeam.team);
  const orchestraTeamEdit = useMemo(() => ({ team: threadTeam.team, members: threadTeam.members, agents: leadCatalog, onChange: threadTeam.setMembers }),
    [threadTeam.team, threadTeam.members, threadTeam.setMembers, leadCatalog]);
  const markOrchestraStart = orchestraTeam.markStart;
  const sendOrchestraReply = useCallback(async (text) => {
    // Pressing Start is what asks the server to run the plan; the mark goes back if the message is not sent.
    const unmarkStart = markOrchestraStart(text);
    try {
      const result = await structuredSendMessage(withOrchestraInstructions(text, { team: threadTeam.team || undefined }));
      if (result?.completion) await result.completion;
      if (result?.accepted !== true) throw new Error('Orchestra did not get that. Try again.');
    } catch (error) {
      unmarkStart();
      throw error;
    }
  }, [structuredSendMessage, threadTeam.team, markOrchestraStart]);
  const orchestraWatchesTasks = orchestraActive && Boolean(sessionCwd) && orchestraGraph.steps.some(step => step.kind === 'branch' && step.source === 'background' && step.tasks.some(task => task.status === 'running'));
  useEffect(() => {
    if (!orchestraWatchesTasks) return undefined;
    const controller = new AbortController();
    const load = async () => {
      try {
        const response = await apiFetch('/api/workspace/tasks?' + new URLSearchParams({ path: sessionCwd }), { signal: controller.signal });
        const data = await response.json();
        if (response.ok && Array.isArray(data?.tasks)) setOrchestraTasks(data.tasks.filter(task => task?.parentSessionId === pane.sessionId));
      } catch { /* the canvas keeps the last known task state */ }
    };
    void load();
    const stopPolling = setVisibleInterval(load, 5000);
    return () => { controller.abort(); stopPolling(); };
  }, [orchestraWatchesTasks, pane.sessionId, sessionCwd]);
  const latestResponse = latestWorkspaceResponse(isStructuredSession ? structuredMessages : turns, isStructuredSession ? structuredIsStreaming : isSessionBusy);
  const composerContext = contextMeter(structuredContextUsage);
  const userTurns = isStructuredSession ? structuredMessages.filter(message => message.role === 'user').length : 0;
  const [learningNudgeHidden, setLearningNudgeHidden] = useState(0);
  const showLearningNudge = isStructuredSession && !structuredIsStreaming && sessionInputAllowed && Boolean(sessionCwd)
    && learningNudgeHidden !== userTurns && shouldNudgeLearning(pane.sessionId, userTurns);
  useEffect(() => { onWorkspaceResponseChange?.(pane.sessionId, latestResponse); }, [pane.sessionId, latestResponse, onWorkspaceResponseChange]);
  const canReviewBrowser = sessionInputAllowed && agentExecutionAllowed && !structuredIsInterrupting
    && !structuredRequiresCleanup && !structuredHistoryOnly && structuredConnectionState === 'online';
  const browserReview = useSessionBrowserApprovals({
    sessionId: pane.sessionId, enabled: isStructuredSession && !isV4Session, canDecide: canReviewBrowser,
    busy: Boolean(structuredIsStreaming || ['accepted', 'running'].includes(currentSession?.status)),
  });
  const { userImages, sendDraft: sendImageDraft } = useUserImageComposer({
    session: isV4Session ? currentSession : null, active: isStructuredSession,
    store: composerStore, sendMessage: structuredSendMessage,
    checkPendingMessage: structuredCheckPendingMessage, retryPendingMessage: structuredRetryPendingMessage,
    conversationBusy: Boolean(structuredIsStreaming || ['accepted', 'running'].includes(currentSession?.status)),
    requiresCleanup: structuredRequiresCleanup, readOnly: !sessionInputAllowed,
  });
  const pendingApprovalKey = pendingApproval ? pendingApproval.approvalId || pendingApproval.seq || 'pending' : null;
  useEffect(() => { if (pendingApprovalKey) notifyAgent('approval', currentSession?.title); }, [pendingApprovalKey]); // eslint-disable-line react-hooks/exhaustive-deps
  const resolvedConnectionState = isStructuredSession ? structuredConnectionState : connectionState;
  const headerStatus = !pane.sessionId ? 'No session'
    : resolvedConnectionState === 'unavailable' ? 'Unavailable'
    : resolvedConnectionState === 'offline' ? 'Offline'
    : resolvedConnectionState !== 'online' ? 'Connecting'
    : isStructuredSession && structuredIsInterrupting ? 'Stopping…'
    : isStructuredSession && structuredRequiresCleanup ? 'Needs attention'
    : isStructuredSession && pendingApproval?.toolName === 'ask_user' ? 'Waiting for your answer'
    : isStructuredSession && (pendingApproval || browserReview.requests.length > 0) ? 'Waiting for approval'
    : (isStructuredSession ? structuredIsStreaming : isSessionBusy) ? 'Working'
    : isStructuredSession ? 'Ready' : 'Connected';
  const headerStatusState = ['Needs attention', 'Waiting for approval', 'Waiting for your answer'].includes(headerStatus) ? 'attention'
    : ['Working', 'Stopping…'].includes(headerStatus) ? 'working'
    : resolvedConnectionState === 'online' ? 'ready' : resolvedConnectionState;

  useEffect(() => {
    if (isStructuredSession && pane.sessionId && structuredConnectionState === 'online') onSessionBusyChange?.(pane.sessionId, Boolean(structuredIsStreaming || structuredRequiresCleanup));
  }, [pane.sessionId, isStructuredSession, structuredConnectionState, structuredIsStreaming, structuredRequiresCleanup, onSessionBusyChange]);

  useEffect(() => {
    if (!viewModeNotice || isNoticePersistent) return;
    const timer = setTimeout(() => setViewModeNotice(''), 5000);
    return () => clearTimeout(timer);
  }, [viewModeNotice, isNoticePersistent]);

  useEffect(() => {
    setIsSessionBusy(false);
    setShowSessionMenu(false);
    setDetailsOpen(false);
    setMoreMenuOpen(false);
    setThreadRename(null);
    setThreadAction(threadActionsRef.current.has(pane.sessionId) ? { sessionId: pane.sessionId, pending: true } : null);
    setIsTerminalPanelOpen(false);
    setTerminalRuntimeLatched(false);
    setConnectionState('connecting');
    setLaunchQueued(false);
    setComposerSubmitting(false); composerRequestRef.current = null;
    setModelUpdate(null); modelRequestRef.current = null;
    setTerminalPreview('');
    setTerminalScreenSnapshot('');
    setInteractivePromptEvent(null);
    setViewModeNotice('');
    setIsNoticePersistent(false);
    setGitBranchInfo(null);
    setIsLoadingGitBranches(false);
    setIsSwitchingGitBranch(false);
    conversationFallbackRef.current = false;
    interactivePromptRef.current = null;
    focusTerminalRef.current = null;
    outputProbeRef.current = '';
    hasConnectedOnceRef.current = false;
    return () => { composerRequestRef.current = null; modelRequestRef.current = null; };
  }, [pane.sessionId]);

  useEffect(() => {
    if (!shouldForcePromptDock) return undefined;

    if (typeof requestAnimationFrame === 'function') {
      const frameId = requestAnimationFrame(() => {
        focusTerminalRef.current?.();
      });
      return () => cancelAnimationFrame(frameId);
    }

    focusTerminalRef.current?.();
    return undefined;
  }, [shouldForcePromptDock]);

  useEffect(() => {
    if (!isSendReady || !launchQueued) return;
    setLaunchQueued(false);
    setIsNoticePersistent(false);
    setViewModeNotice('');
  }, [isSendReady, launchQueued]);

  // Close header popovers when this pane loses focus to another pane
  useEffect(() => {
    if (prevActiveRef.current && !isActive) {
      setDetailsOpen(false);
      setMoreMenuOpen(false);
      setShowSessionMenu(false);
    }
    prevActiveRef.current = isActive;
  }, [isActive]);

  // Close session menu on outside click
  useEffect(() => {
    if (!showSessionMenu) return;
    const handleClickOutside = (e) => {
      if (menuRef.current && !menuRef.current.contains(e.target)) {
        setShowSessionMenu(false);
      }
    };
    document.addEventListener('mousedown', handleClickOutside);
    return () => document.removeEventListener('mousedown', handleClickOutside);
  }, [showSessionMenu]);

  // Close thread details popover on outside click or Escape
  useEffect(() => {
    if (!detailsVisible) return;
    const handleClickOutside = (e) => {
      if (e.target instanceof Element && e.target.closest('.workspace-tools-overlay, [role="dialog"]')) return;
      if (detailsWrapRef.current && !detailsWrapRef.current.contains(e.target)) {
        setDetailsOpen(false);
      }
    };
    const handleKeyDown = (e) => {
      if (e.defaultPrevented || e.key !== 'Escape') return;
      if (document.querySelector('.workspace-tools-overlay')) return;
      e.preventDefault();
      setDetailsOpen(false);
      detailsTriggerRef.current?.focus();
    };
    document.addEventListener('mousedown', handleClickOutside);
    document.addEventListener('keydown', handleKeyDown);
    return () => {
      document.removeEventListener('mousedown', handleClickOutside);
      document.removeEventListener('keydown', handleKeyDown);
    };
  }, [detailsVisible]);

  // Close more pane actions menu on outside click or Escape
  useEffect(() => {
    if (!moreMenuOpen) return;
    const handleClickOutside = (e) => {
      if (moreMenuRef.current && !moreMenuRef.current.contains(e.target)) {
        setMoreMenuOpen(false);
      }
    };
    const handleKeyDown = (e) => {
      if (e.defaultPrevented || e.key !== 'Escape') return;
      e.preventDefault();
      setMoreMenuOpen(false);
      moreTriggerRef.current?.focus();
    };
    document.addEventListener('mousedown', handleClickOutside);
    document.addEventListener('keydown', handleKeyDown);
    return () => {
      document.removeEventListener('mousedown', handleClickOutside);
      document.removeEventListener('keydown', handleKeyDown);
    };
  }, [moreMenuOpen]);

  useEffect(() => {
    if (!pane.sessionId) return;
    if (isStructuredSession) {
      setGitBranchInfo(null);
      setIsLoadingGitBranches(false);
      return;
    }

    let cancelled = false;
    setIsLoadingGitBranches(true);
    listSessionGitBranches(pane.sessionId)
      .then((data) => {
        if (!cancelled) {
          setGitBranchInfo({ ...data, sessionId: pane.sessionId });
        }
      })
      .finally(() => {
        if (!cancelled) {
          setIsLoadingGitBranches(false);
        }
      });

    return () => {
      cancelled = true;
    };
  }, [isStructuredSession, listSessionGitBranches, pane.sessionId, projectInfo?.gitBranch]);

  const handleSelectGitBranch = useCallback(async (nextBranch) => {
    if (!pane.sessionId || !nextBranch || nextBranch === sessionGitBranchInfo?.currentBranch) return;
    setIsSwitchingGitBranch(true);
    try {
      const result = await checkoutSessionGitBranch(pane.sessionId, nextBranch);
      if (result) {
        setGitBranchInfo({ ...result, sessionId: pane.sessionId });
      }
    } finally {
      setIsSwitchingGitBranch(false);
    }
  }, [checkoutSessionGitBranch, sessionGitBranchInfo?.currentBranch, pane.sessionId]);

  const handlePaneClick = (e) => {
    if (!e.target.closest('.ph-controls') && !e.target.closest('.ph-session-menu')) {
      onFocus(pane.id);
    }
  };

  const handleDragOver = useCallback((e) => {
    e.preventDefault();
    e.dataTransfer.dropEffect = 'move';
    setIsDragOver(true);
  }, []);

  const handleDragLeave = useCallback(() => {
    setIsDragOver(false);
  }, []);

  const handleDrop = useCallback((e) => {
    e.preventDefault();
    setIsDragOver(false);
    const sessionId = e.dataTransfer.getData('session-id');
    if (sessionId) {
      onSessionSelect(pane.id, sessionId);
    }
  }, [pane.id, onSessionSelect]);

  const handleSessionClick = useCallback((e) => {
    e.stopPropagation();
    setDetailsOpen(false);
    setMoreMenuOpen(false);
    setShowSessionMenu(prev => !prev);
  }, []);

  const handleSessionSelect = useCallback((sessionId) => {
    onSessionSelect(pane.id, sessionId);
    setShowSessionMenu(false);
  }, [pane.id, onSessionSelect]);

  const handlePinThread = useCallback(async () => {
    if (!currentSession || threadActionsRef.current.has(currentSession.id)) return;
    const request = { sessionId: currentSession.id };
    threadActionsRef.current.set(request.sessionId, request);
    setThreadAction({ ...request, pending: true });
    try {
      await updateThreadMetadata(request.sessionId, { pinned: !currentSession.thread?.pinned });
      if (cwdSession.current.id === request.sessionId) { setThreadAction(null); setShowSessionMenu(false); }
    } catch (error) {
      if (cwdSession.current.id === request.sessionId) setThreadAction({ ...request, error: error.message || 'Unable to update thread.' });
    } finally {
      if (threadActionsRef.current.get(request.sessionId) === request) threadActionsRef.current.delete(request.sessionId);
    }
  }, [currentSession, updateThreadMetadata]);

  const handleRenameThread = useCallback(async (event) => {
    event.preventDefault();
    if (!currentSession || threadActionsRef.current.has(currentSession.id) || threadRename?.sessionId !== currentSession.id) return;
    const title = threadRename.value.trim();
    if (!title) return;
    const request = { sessionId: currentSession.id };
    const auth = captureAuthScope();
    const signal = getEnvironmentSignal();
    threadActionsRef.current.set(request.sessionId, request);
    setThreadAction({ ...request, pending: true });
    try {
      const result = await renameSession(request.sessionId, title);
      if (result?.ok === false) throw result.error || new Error('Unable to rename thread.');
      if (signal.aborted || signal !== getEnvironmentSignal() || !isAuthScopeCurrent(auth)) {
        throw new Error('The account or environment changed. Check the original thread before trying again.');
      }
      await updateThreadMetadata(request.sessionId, { topic: title, topicAutoGenerated: false });
      if (cwdSession.current.id === request.sessionId) { setThreadAction(null); setThreadRename(null); setShowSessionMenu(false); }
    } catch (error) {
      if (cwdSession.current.id === request.sessionId) setThreadAction({ ...request, error: error.message || 'Unable to rename thread.' });
    } finally {
      if (threadActionsRef.current.get(request.sessionId) === request) threadActionsRef.current.delete(request.sessionId);
    }
  }, [currentSession, renameSession, threadRename, updateThreadMetadata]);

  const handleImageUpload = useCallback(() => {
    imageInputRef.current?.click();
  }, []);

  const handleConnectionChange = useCallback((connected) => {
    if (connected) {
      hasConnectedOnceRef.current = true;
      setConnectionState('online');
      return;
    }
    setConnectionState(hasConnectedOnceRef.current ? 'offline' : 'connecting');
  }, []);

  const handleActivityChange = useCallback((isBusy) => {
    setIsSessionBusy(Boolean(isBusy));
    onSessionBusyChange?.(pane.sessionId, isBusy);
  }, [onSessionBusyChange, pane.sessionId]);

  const handleOutputChunk = useCallback((chunk) => {
    if (typeof chunk !== 'string' || chunk.length === 0) return;
    const chunkLooksInteractive = shouldFallbackToTerminalView(chunk);

    if (interactivePromptRef.current) {
      const normalizedChunk = chunk.toLowerCase();
      const stillLooksInteractive =
        /\[[yYnN]\/[yYnN]\]/.test(chunk)
        || normalizedChunk.includes('enter to confirm')
        || normalizedChunk.includes('esc to cancel')
        || normalizedChunk.includes('tab to cycle');
      if (!stillLooksInteractive) {
        interactivePromptRef.current = null;
        setInteractivePromptEvent(null);
        conversationFallbackRef.current = false;
        setIsNoticePersistent(false);
        setViewModeNotice('');
      }
    }

    if (conversationFallbackRef.current && !interactivePromptRef.current && !chunkLooksInteractive) {
      conversationFallbackRef.current = false;
      outputProbeRef.current = '';
      setIsNoticePersistent(false);
      setViewModeNotice('');
    }

    const previewLines = extractTerminalPreviewLines(chunk);
    if (previewLines.length > 0) {
      setTerminalPreview((previous) => {
        const prevLines = previous ? previous.split('\n') : [];
        const next = [...prevLines, ...previewLines].slice(-8).join('\n');
        return next === previous ? previous : next;
      });
    }

    if (conversationFallbackRef.current) return;

    outputProbeRef.current = `${outputProbeRef.current}${chunk}`.slice(-4000);
    if (!shouldFallbackToTerminalView(outputProbeRef.current)) return;

    conversationFallbackRef.current = true;
    setIsNoticePersistent(false);
    setViewModeNotice('');
  }, []);

  const handleCliEvent = useCallback((event) => {
    if (!event || typeof event !== 'object') return;

    if (event.type === 'prompt_required') {
      interactivePromptRef.current = event;
      setInteractivePromptEvent(event);
      setIsNoticePersistent(false);
      setViewModeNotice('');
      return;
    }

    if (event.type === 'assistant_turn' || event.type === 'user_turn') {
      interactivePromptRef.current = null;
      setInteractivePromptEvent(null);
      conversationFallbackRef.current = false;
      setIsNoticePersistent(false);
      setViewModeNotice('');
    }
  }, []);

  const handleScreenSnapshot = useCallback((snapshot) => {
    const next = typeof snapshot?.text === 'string' ? snapshot.text : '';
    setTerminalScreenSnapshot((previous) => (previous === next ? previous : next));
  }, []);

  const handleOpenTerminalPanel = useCallback(() => {
    setIsTerminalPanelOpen(true);
    conversationFallbackRef.current = false;
    setIsNoticePersistent(false);
    setViewModeNotice('');
  }, []);

  useEffect(() => {
    // Structured sessions may start without a terminal dock; terminal-backed
    // sessions always own the full surface so this flag is irrelevant there.
    if (!isStructuredSession) return;
    if (!desktopAllowTerminalInput) {
      setIsTerminalPanelOpen(false);
    }
  }, [desktopAllowTerminalInput, isStructuredSession]);

  const launchAiType = useCallback(async (aiTypeToLaunch, commandOverride = null) => {
    if (!environmentAllows(getActiveEnvironment(), 'terminalInput') || !environmentAllows(getActiveEnvironment(), 'agentExecute')) return;
    try {
      const nextLaunchCommand = commandOverride || await resolveAgentLaunchCommand(aiTypeToLaunch, null, customAiProviders);
      if (!nextLaunchCommand) return;
      interactivePromptRef.current = null;
      setInteractivePromptEvent(null);
      const result = handleChatSend(nextLaunchCommand);
      if (result?.queued) {
        setLaunchQueued(true);
        setIsNoticePersistent(false);
        setViewModeNotice('Terminal is still connecting. Launch command queued.');
        return;
      }
      setLaunchQueued(false);
      setIsNoticePersistent(false);
      setViewModeNotice('');
    } catch (error) { setIsNoticePersistent(true); setViewModeNotice(error.message || 'Unable to start this agent'); }
  }, [customAiProviders, handleChatSend]);

  const handleLaunchAgent = useCallback(() => {
    launchAiType(currentAiType);
  }, [currentAiType, launchAiType]);

  const { handleComposerSubmit } = useStructuredComposerSubmit({
    sessionId: pane.sessionId, session: currentSession, planMode, userImages, sendImageDraft, handleChatSend,
    isStructuredSession, isV4Session, isClaudeChat, isCodexSession, sessionInputAllowed,
    structured: {
      isStreaming: structuredIsStreaming, isSending: structuredIsSending, isInterrupting: structuredIsInterrupting,
      sendMessage: structuredSendMessage, connectionState: structuredConnectionState,
      historyOnly: structuredHistoryOnly, requiresCleanup: structuredRequiresCleanup,
    },
    orchestra: { active: orchestraActive, step: orchestraStep, team: threadTeam.team },
    clearOrchestraStep: () => setOrchestraStep(null),
    serverQueue, nativeQueue, queuedMessages, queueError,
    attachments: { items: composerAttachments, setItems: setComposerAttachments, draftError: attachmentDraftError, validate: validateAttachmentDraft, dispatch: dispatchWithAttachmentDraft },
    draft: { error: composerDraftError, revision: composerDraftRevision, clear: clearComposerDraft },
    requestRef: composerRequestRef, setSubmitting: setComposerSubmitting,
    isSessionCurrent: id => composerSessionRef.current === id,
    notify: (message, { persistent }) => { setIsNoticePersistent(persistent); setViewModeNotice(message); },
  });

  const modelUpdatePending = modelUpdate?.sessionId === pane.sessionId && modelUpdate.pending;
  const modelUpdateError = modelUpdate?.sessionId === pane.sessionId ? modelUpdate.error : '';
  const modelChangeDisabled = !sessionInputAllowed || modelUpdatePending || composerSubmitting
    || Boolean(structuredIsStreaming || structuredIsSending || structuredIsInterrupting || structuredRequiresCleanup)
    || structuredConnectionState !== 'online';

  const handleSelectModel = useCallback(async (next) => {
    const sessionId = pane.sessionId;
    if (!modelAgentId || !sessionId || modelChangeDisabled || modelRequestRef.current || !next?.model) return;
    const serviceTierChanged = next.serviceTier !== undefined && (next.serviceTier ?? null) !== (currentSession?.serviceTier ?? null);
    if (next.model === currentSession?.model && (next.reasoning || '') === (currentSession?.reasoning || '') && !serviceTierChanged) return;
    const request = {};
    modelRequestRef.current = request;
    setModelUpdate({ sessionId, pending: true, error: '' });
    try {
      await updateStructuredSessionSelection(sessionId, { model: next.model, reasoning: next.reasoning || null, ...(serviceTierChanged ? { serviceTier: next.serviceTier } : {}) });
      if (modelRequestRef.current === request) setModelUpdate(null);
    } catch (error) {
      if (modelRequestRef.current === request) setModelUpdate({ sessionId, pending: false, error: error.message || 'Unable to change the model. The previous model is still selected.' });
    } finally {
      if (modelRequestRef.current === request) modelRequestRef.current = null;
    }
  }, [currentSession?.model, currentSession?.reasoning, currentSession?.serviceTier, modelAgentId, modelChangeDisabled, pane.sessionId, updateStructuredSessionSelection]);


  const handleStructuredRawSend = useCallback(async (data) => {
    if (!pane.sessionId) return undefined;
    if (!['legacy', 'supervised'].includes(rawInputMode)) { setIsNoticePersistent(true); setViewModeNotice('Terminal input is unavailable or still being checked.'); return undefined; }
    const sessionId = pane.sessionId;
    const options = rawInputMode === 'supervised' ? { requireSupervision: true } : { requireLegacy: true };
    supervisedInputQueue(sessionId, text => sendRawToSession ? sendRawToSession(sessionId, text, options) : sendToSession(sessionId, text), rawInputMode).enqueue(data);
    return undefined;
  }, [pane.sessionId, sendToSession, sendRawToSession, rawInputMode]);

  const handleComposerAttachmentAdd = useCallback((attachment) => {
    if (!attachment?.path) return;
    setComposerAttachments((current) => {
      if (current.some((item) => item.path === attachment.path)) return current;
      return [...current, attachment];
    });
  }, [setComposerAttachments]);

  const handleComposerAttachmentRemove = useCallback((pathToRemove) => {
    setComposerAttachments((current) => current.filter((attachment) => attachment.path !== pathToRemove));
  }, [setComposerAttachments]);

  const handleRegisterImageUploadTrigger = useCallback((trigger) => {
    imageInputRef.current = { click: trigger };
  }, []);

  const handleRegisterFocusTerminal = useCallback((focusFn) => {
    focusTerminalRef.current = typeof focusFn === 'function' ? focusFn : null;
  }, []);

  const handleSelectAiType = useCallback((nextAiType) => {
    if (!pane.sessionId) return;
    onSetSessionAiType?.(pane.sessionId, nextAiType);
    if (nextAiType) {
      launchAiType(nextAiType);
    }
  }, [launchAiType, onSetSessionAiType, pane.sessionId]);

  const handleAddCustomAiCommand = useCallback((label, command) => {
    if (!pane.sessionId) return;
    const provider = onAddCustomAiProvider?.(label, command);
    if (!provider?.id) return;
    onSetSessionAiType?.(pane.sessionId, provider.id);
    launchAiType(provider.id, provider.initialCommand);
  }, [launchAiType, onAddCustomAiProvider, onSetSessionAiType, pane.sessionId]);

  const stashCurrentDraft = useCallback(() => {
    if (!composerValue.trim()) return;
    setStashed(stashDraft(composerValue));
    setComposerValue('');
  }, [composerValue, setComposerValue]);
  const restoreStashed = useCallback(id => {
    const text = takeStashed(id);
    setStashed(loadStash());
    if (text) setComposerValue(composerValue.trim() ? `${composerValue.trimEnd()}\n${text}` : text);
  }, [composerValue, setComposerValue]);

  const handleImplementPlan = useCallback(async () => {
    if (composerRequestRef.current) return;
    const sessionId = pane.sessionId;
    const request = {};
    composerRequestRef.current = request;
    setComposerSubmitting(true);
    setPlanMode(false);
    try {
      const result = await structuredSendMessage('Implement the plan above.');
      if (composerRequestRef.current === request && result?.accepted !== true) { setIsNoticePersistent(true); setViewModeNotice('The agent did not accept the request to implement the plan.'); }
    } catch (error) {
      if (composerRequestRef.current === request) { setIsNoticePersistent(true); setViewModeNotice(error.message || 'Unable to implement the plan.'); }
    } finally {
      if (composerRequestRef.current === request && composerSessionRef.current === sessionId) { composerRequestRef.current = null; setComposerSubmitting(false); }
    }
  }, [pane.sessionId, structuredSendMessage]);
  const handleImplementPlanInNewThread = useCallback(plan => {
    onStartThreadWithPrompt?.(`Implement this plan:\n\n${plan}`, currentSession);
  }, [currentSession, onStartThreadWithPrompt]);
  const handleRevealProjectFile = useCallback((target) => {
    onRevealProjectFile?.({ ...target, paneId: pane.id, desktopId: currentDesktopId });
  }, [onRevealProjectFile, pane.id, currentDesktopId]);
  const handleDiffComment = useCallback((note) => {
    setComposerValue((current) => `${(current || '').trimEnd() ? `${current.trimEnd()}\n` : ''}${note}`);
  }, [setComposerValue]);
  const handleForkFromMessage = useCallback((prompt) => {
    onStartThreadWithPrompt?.(prompt, currentSession);
  }, [onStartThreadWithPrompt, currentSession]);
  // "Continue in…": hand this conversation to a new thread on another provider, linked as a fork.
  const handleContinueIn = useCallback(async ({ agentId, selection }) => {
    const title = currentSession?.thread?.topic || currentSession?.title || '';
    const prompt = buildThreadHandoff({ sourceLabel: getStructuredAgentLabel(currentSession), sourceModel: currentSession?.model || '', title, workspacePath: currentSession?.cwd || '', messages: structuredMessages });
    await onStartThreadWithPrompt(prompt, currentSession, { agentId, selection, title });
  }, [currentSession, onStartThreadWithPrompt, structuredMessages]);

  const handleRunScript = useCallback(script => {
    createSession?.({ cwd: sessionCwd, title: script.name, initialCommand: script.command })
      .catch(error => { setIsNoticePersistent(true); setViewModeNotice(error.message || `Could not run ${script.name}.`); });
  }, [createSession, sessionCwd]);

  const handleSelectAccess = useCallback(async (mode) => {
    const sessionId = pane.sessionId;
    if (!sessionId || mode === (currentSession?.accessMode || 'auto-edit')) return;
    try {
      await updateStructuredSessionAccess(sessionId, mode);
    } catch (error) {
      setModelUpdate({ sessionId, pending: false, error: error.message || 'Unable to change access. The previous setting is still in use.' });
    }
  }, [currentSession?.accessMode, pane.sessionId, updateStructuredSessionAccess]);

  const handleRemoveFolder = useCallback(async (folder) => {
    const sessionId = pane.sessionId;
    if (!sessionId) return;
    try {
      await removeStructuredSessionFolder(sessionId, folder);
    } catch (error) {
      setModelUpdate({ sessionId, pending: false, error: error.message || 'Unable to remove the folder. It is still open to this chat.' });
    }
  }, [pane.sessionId, removeStructuredSessionFolder]);

  const handleCwdChange = useCallback((cwd) => {
    if (cwdSession.current.id !== pane.sessionId || cwdSession.current.generation !== cwdGeneration) return;
    setCwdSnapshot({ sessionId: pane.sessionId, generation: cwdGeneration, cwd });
    onCwdChange?.(cwd);
  }, [cwdGeneration, onCwdChange, pane.sessionId]);

  const handleRefreshTerminal = useCallback(() => {
    if (isStructuredSession) { structuredReconnect?.(); return; }
    setRefreshToken((value) => value + 1);
  }, [isStructuredSession, structuredReconnect]);

  const handleHeaderDragStart = useCallback((e) => {
    if (!pane.sessionId) return;
    if (e.target instanceof Element && e.target.closest('.thread-details-card, .ph-more-menu, .ph-session-menu, input, textarea')) {
      e.preventDefault();
      return;
    }
    e.dataTransfer.setData('pane-drag', JSON.stringify({
      paneId: pane.id,
      sessionId: pane.sessionId,
      fromDesktopId: currentDesktopId
    }));
    e.dataTransfer.effectAllowed = 'move';
    setIsHeaderDragging(true);
  }, [pane.id, pane.sessionId, currentDesktopId]);

  const handleHeaderDragEnd = useCallback(() => {
    setIsHeaderDragging(false);
  }, []);

  const composerAccess = currentSession?.accessMode || 'auto-edit';
  const showsAccess = isClaudeChat || isCodexSession;
  const composerModelAgentId = isCodexSession ? 'codex' : modelAgentId;
  const accessInPicker = showsAccess && Boolean(composerModelAgentId);
  const accessSettings = accessInPicker ? <div className="composer-access-setting">
    <span className="composer-setting-label">Access</span>
    <div className="composer-access-options" role="radiogroup" aria-label="Access">
      {ACCESS_OPTIONS.map(option => <button key={option.value} type="button" role="radio" aria-checked={option.value === composerAccess}
        data-access={option.value} disabled={modelChangeDisabled} onClick={() => handleSelectAccess(option.value)}>{option.label}</button>)}
    </div>
    <p className="composer-access-description">{ACCESS_OPTIONS.find(option => option.value === composerAccess)?.description}</p>
  </div> : null;
  const v4ContextUsage = composerContext || { percent: null, tone: 'normal', label: 'Conversation context', detail: 'no usage reported yet' };
  const headerBranch = threadGit.branch || (!isStructuredSession ? (sessionGitBranchInfo?.currentBranch || matchingProjectInfo?.gitBranch || null) : null);
  const hasGitDiff = Boolean(threadGit.available && ((threadGit.added || 0) > 0 || (threadGit.removed || 0) > 0));
  const hasMoreLayoutActions = Boolean(
    (canSplit && !isFullscreen)
    || (showPreview && !isFullscreen && onMinimizeMainTerminal)
    || selectableSessions.length > 1
  );

  return (
    <div
      ref={paneRef}
      className={`split-terminal-pane terminal-pane-ui ${isActive ? 'active' : ''} ${isFullscreen ? 'fullscreen' : ''} ${isDragOver ? 'drag-over' : ''}${sessionAiTypes?.[pane.sessionId] ? ` pane-ai-${sessionAiTypes[pane.sessionId]}` : ''}`}
      onClick={handlePaneClick}
      onFocusCapture={() => { if (!isActive) onFocus?.(pane.id); }}
      onDragOver={handleDragOver}
      onDragLeave={handleDragLeave}
      onDrop={handleDrop}
    >
      <div
        className={`ph-bar terminal-pane-header${isHeaderDragging ? ' is-dragging-pane' : ''}`}
        draggable={Boolean(pane.sessionId)}
        onDragStart={handleHeaderDragStart}
        onDragEnd={handleHeaderDragEnd}
      >
        <div className="ph-left">
          <div className="ph-identity">
            {paneProjectName && <span className="ph-project" title={sessionCwd || paneProjectName}>
              {onOpenFiles && sessionCwd ? <button type="button" className="ph-project-btn" aria-label="Open project in Files" onClick={event => { event.stopPropagation(); if (!isActive) onFocus?.(pane.id); onOpenFiles(sessionCwd); }}>
                <ProjectBadge name={paneProjectName} /><span className="ph-project-name">{paneProjectName}</span>
              </button> : <><ProjectBadge name={paneProjectName} /><span className="ph-project-name">{paneProjectName}</span></>}
              <span className="ph-crumb-sep" aria-hidden="true">/</span>
            </span>}
            {!showSessionSelector && <span className="ph-title" title={currentSessionLabel}>{currentSessionLabel}</span>}
            {!isStructuredSession && sessionCwd && <span className="ph-cwd" title={sessionCwd}>{sessionCwd}</span>}
            {showSessionSelector && (
              <div className="ph-session" ref={menuRef} onKeyDown={event => {
                if (event.key === 'Escape' && showSessionMenu) {
                  event.preventDefault(); event.stopPropagation();
                  setShowSessionMenu(false);
                  sessionTriggerRef.current?.focus();
                }
              }}>
                <button
                  ref={sessionTriggerRef}
                  type="button"
                  className="ph-session-btn"
                  onClick={handleSessionClick}
                  aria-label={currentSessionLabel}
                  title={currentSessionLabel}
                  aria-expanded={showSessionMenu}
                  aria-controls={showSessionMenu ? sessionMenuId : undefined}
                >
                  <span className="ph-session-name">
                    {currentSessionLabel}
                  </span>
                  <svg aria-hidden="true" className="ph-session-chevron" width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round">
                    <polyline points="6 9 12 15 18 9" />
                  </svg>
                </button>

                {showSessionMenu && (
                  <div className="ph-session-menu" id={sessionMenuId} role="group" aria-label="Switch session">
                    <div className="ph-menu-label">Thread</div>
                    {threadRename?.sessionId === pane.sessionId ? <form className="ph-rename-form" onSubmit={handleRenameThread}>
                      <input autoFocus aria-label="Thread title" value={threadRename.value}
                        disabled={threadAction?.sessionId === pane.sessionId && threadAction.pending}
                        onChange={event => setThreadRename({ sessionId: pane.sessionId, value: event.target.value })} />
                      <button type="submit" className="ph-menu-item" disabled={!threadRename.value.trim() || (threadAction?.sessionId === pane.sessionId && threadAction.pending)}>Save thread title</button>
                      <button type="button" className="ph-menu-item" disabled={threadAction?.sessionId === pane.sessionId && threadAction.pending} onClick={() => { setThreadRename(null); setThreadAction(null); }}>Cancel</button>
                    </form> : <button type="button" className="ph-menu-item" disabled={!renameSession || (threadAction?.sessionId === pane.sessionId && threadAction.pending)}
                      onClick={() => { setThreadAction(null); setThreadRename({ sessionId: pane.sessionId, value: currentSessionLabel }); }}>Rename thread</button>}
                    <button type="button" className="ph-menu-item" disabled={threadAction?.sessionId === pane.sessionId && threadAction.pending} onClick={handlePinThread}>
                      {currentSession?.thread?.pinned ? 'Unpin thread' : 'Pin thread'}
                    </button>
                    {threadAction?.sessionId === pane.sessionId && threadAction.error && <div role="alert" className="ph-menu-error">{threadAction.error}</div>}
                    <div className="ph-menu-label">Switch session</div>
                    {selectableSessions.map(session => {
                      const hasUnread = sessionActivity?.[session.id]?.hasUnread;
                      const isCurrentSession = session.id === pane.sessionId;
                      const sessionLabel = getPaneSessionLabel(session);
                      return (
                        <button
                          key={session.id}
                          type="button"
                          className={`ph-menu-item ${isCurrentSession ? 'active' : ''}`}
                          aria-current={isCurrentSession ? 'true' : undefined}
                          onClick={() => handleSessionSelect(session.id)}
                        >
                          {hasUnread && <span className="ph-menu-dot" />}
                          <span className="ph-menu-title">{sessionLabel}</span>
                          {isCurrentSession && (
                            <svg aria-hidden="true" className="ph-menu-check" width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round">
                              <polyline points="20 6 9 17 4 12" />
                            </svg>
                          )}
                        </button>
                      );
                    })}
                    {selectableSessions.length === 0 && (
                      <div className="ph-menu-empty">No sessions available</div>
                    )}
                  </div>
                )}
              </div>
            )}
          </div>
          <span className="ph-status" role="status" data-state={headerStatusState}>{headerStatus}</span>
        </div>

        <div className="ph-controls" role="group" aria-label="Pane controls">
          {sessionCwd && (
            <OrchestraIdeasButton
              count={orchestraIdeas.activeCount}
              open={ideasOpen}
              onClick={event => {
                event.stopPropagation();
                toggleIdeas();
              }}
            />
          )}

          {pane.sessionId && (
            <div
              className="ph-details-wrap"
              ref={detailsWrapRef}
              onKeyDown={event => {
                if (event.key === 'Escape' && detailsVisible) {
                  event.preventDefault();
                  event.stopPropagation();
                  setDetailsOpen(false);
                  detailsTriggerRef.current?.focus();
                }
              }}
            >
              <button
                ref={detailsTriggerRef}
                type="button"
                className={`ph-btn ph-details-trigger${detailsVisible ? ' is-open' : ''}`}
                aria-label="Toggle thread details panel"
                aria-expanded={detailsVisible}
                aria-controls={detailsVisible ? detailsPopoverId : undefined}
                title={headerBranch ? `Thread details · ${headerBranch}` : 'Thread details'}
                onClick={event => {
                  event.stopPropagation();
                  if (!isActive) onFocus?.(pane.id);
                  setMoreMenuOpen(false);
                  setShowSessionMenu(false);
                  setDetailsOpen(open => !open);
                }}
              >
                <svg aria-hidden="true" className="ph-details-icon" width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round">
                  {headerBranch ? (
                    <>
                      <circle cx="6" cy="5" r="2" />
                      <circle cx="18" cy="7" r="2" />
                      <circle cx="6" cy="19" r="2" />
                      <path d="M6 7v10M18 9a8 8 0 0 1-8 8H6" />
                    </>
                  ) : (
                    <>
                      <rect x="3" y="4" width="18" height="16" rx="2" />
                      <path d="M7 9h10M7 13h10M7 17h6" />
                    </>
                  )}
                </svg>
                <span className="ph-details-label">{headerBranch || 'Thread details'}</span>
                {hasGitDiff && (
                  <span className="ph-details-delta">
                    <span className="ph-details-added">+{threadGit.added.toLocaleString()}</span>
                    <span className="ph-details-removed">−{threadGit.removed.toLocaleString()}</span>
                  </span>
                )}
              </button>

              {detailsVisible && (
                <ThreadDetailsCard
                  id={detailsPopoverId}
                  popover
                  machine={environment?.label || environment?.url || 'This server'}
                  cwd={sessionCwd}
                  git={threadGit}
                  extraFolders={currentSession?.extraFolders}
                  onRemoveFolder={agentExecutionAllowed ? handleRemoveFolder : undefined}
                  onOpenFiles={onOpenFiles ? (path => { setDetailsOpen(false); onOpenFiles(path); }) : undefined}
                  renderChanges={({ icon, label }) => <WorkspaceToolsButton initialTool="git" ariaLabel="Review changes" icon={icon} label={label}
                    workspacePath={sessionCwd} currentSessionId={pane.sessionId} onStartTask={onStartWorkspaceTask}
                    onSelectSession={onSelectHistorySession}
                    onInsertPrompt={isStructuredSession && sessionInputAllowed ? prompt => { insertIdeasPlan(prompt); setDetailsOpen(false); } : undefined} />}
                  editorAction={<>
                    <OpenInEditorRow cwd={sessionCwd} />
                    {isStructuredSession && structuredMessages.length > 0 && environmentAllows(environment, 'transfer') &&
                      <ThreadHandoff key={pane.sessionId} messages={structuredMessages} sourceLabel={getStructuredAgentLabel(currentSession)} />}
                  </>}
                  scriptsAction={sessionCwd && environmentAllows(environment, 'terminalInput') ? <ProjectScripts cwd={sessionCwd} onRun={handleRunScript} /> : null}
                >
                  {threadGit.branch && <ThreadGitActions cwd={sessionCwd} branch={threadGit.branch} files={threadGit.files} onChanged={threadGit.refresh}
                    agent={['claude', 'codex'].includes(modelAgentId) ? modelAgentId : undefined}
                    getLatestRequest={() => structuredMessages?.findLast?.(message => message.role === 'user' && typeof message.content === 'string')?.content || ''} />}
                  {threadGit.branch && <PullRequestStatus cwd={sessionCwd} branch={threadGit.branch}
                    onInsertPrompt={isStructuredSession && sessionInputAllowed ? prompt => { insertIdeasPlan(prompt); setDetailsOpen(false); } : undefined} />}
                </ThreadDetailsCard>
              )}
            </div>
          )}

          {isStructuredSession && <button
            type="button"
            className="ph-btn"
            aria-label="Toggle terminal drawer"
            aria-pressed={drawerOpen}
            title="Terminal drawer"
            onClick={event => { event.stopPropagation(); setDrawerOpen(open => !open); }}
          >
            <svg aria-hidden="true" width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8"><rect x="3" y="4" width="18" height="16" rx="2" /><path d="M3 15h18" /></svg>
          </button>}

          <div
            className="ph-more-wrap"
            ref={moreMenuRef}
            onKeyDown={event => {
              if (event.key === 'Escape' && moreMenuOpen) {
                event.preventDefault();
                event.stopPropagation();
                setMoreMenuOpen(false);
                moreTriggerRef.current?.focus();
              }
            }}
          >
            <button
              ref={moreTriggerRef}
              type="button"
              className={`ph-btn ph-more-btn${moreMenuOpen ? ' is-open' : ''}`}
              aria-label="More pane actions"
              aria-expanded={moreMenuOpen}
              aria-controls={moreMenuOpen ? moreMenuId : undefined}
              title="More pane actions"
              onClick={event => {
                event.stopPropagation();
                setDetailsOpen(false);
                setShowSessionMenu(false);
                setMoreMenuOpen(open => !open);
              }}
            >
              <svg aria-hidden="true" width="14" height="14" viewBox="0 0 24 24" fill="currentColor">
                <circle cx="5" cy="12" r="1.8" />
                <circle cx="12" cy="12" r="1.8" />
                <circle cx="19" cy="12" r="1.8" />
              </svg>
            </button>

            {moreMenuOpen && (
              <div className="ph-more-menu" id={moreMenuId} role="group" aria-label="More pane actions">
                {pane.sessionId && onFindInThread && (
                  <button
                    type="button"
                    className="ph-menu-item"
                    aria-label={findLabel}
                    title={findLabel}
                    onClick={event => {
                      event.stopPropagation();
                      const opener = moreTriggerRef.current || event.currentTarget;
                      setMoreMenuOpen(false);
                      opener.focus({ preventScroll: true });
                      if (!isActive) onFocus?.(pane.id);
                      onFindInThread(pane.id, pane.sessionId, opener);
                    }}
                  >
                    <svg aria-hidden="true" className="ph-menu-icon" width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round"><circle cx="10.5" cy="10.5" r="6.5" /><path d="m15.5 15.5 4 4" /></svg>
                    <span className="ph-menu-title">{findLabel}</span>
                  </button>
                )}

                {onToggleBrowser && (
                  <button
                    type="button"
                    className={`ph-menu-item ph-browser-btn${showBrowser ? ' active' : ''}`}
                    aria-label="Toggle browser pane"
                    aria-pressed={showBrowser}
                    title="Browser"
                    onClick={event => {
                      event.stopPropagation();
                      setMoreMenuOpen(false);
                      onToggleBrowser();
                    }}
                  >
                    <svg aria-hidden="true" className="ph-menu-icon" width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8"><rect x="3" y="4" width="18" height="16" rx="2" /><path d="M15 4v16" /></svg>
                    <span className="ph-menu-title">Browser</span>
                    {showBrowser && (
                      <svg aria-hidden="true" className="ph-menu-check" width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round">
                        <polyline points="20 6 9 17 4 12" />
                      </svg>
                    )}
                  </button>
                )}

                <button
                  type="button"
                  className="ph-menu-item"
                  onClick={(e) => {
                    e.stopPropagation();
                    setMoreMenuOpen(false);
                    handleRefreshTerminal();
                  }}
                  title="Reconnect terminal"
                  aria-label="Reconnect terminal"
                >
                  <svg aria-hidden="true" className="ph-menu-icon" width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round">
                    <path d="M21 12a9 9 0 1 1-2.64-6.36" />
                    <polyline points="21 3 21 9 15 9" />
                  </svg>
                  <span className="ph-menu-title">Reconnect</span>
                </button>

                {hasMoreLayoutActions && <div className="ph-menu-divider" role="separator" />}

                {canSplit && !isFullscreen && (
                  <>
                    <button
                      type="button"
                      className="ph-menu-item"
                      onClick={(e) => {
                        e.stopPropagation();
                        setMoreMenuOpen(false);
                        onSplit(pane.id, 'horizontal');
                      }}
                      title="Split side by side"
                      aria-label="Split horizontally"
                    >
                      <svg aria-hidden="true" className="ph-menu-icon" width="14" height="14" viewBox="0 0 14 14" fill="none" stroke="currentColor" strokeWidth="1.5">
                        <rect x="1.5" y="2" width="11" height="10" rx="1.5" />
                        <line x1="7" y1="2" x2="7" y2="12" />
                      </svg>
                      <span className="ph-menu-title">Split side by side</span>
                    </button>
                    <button
                      type="button"
                      className="ph-menu-item"
                      onClick={(e) => {
                        e.stopPropagation();
                        setMoreMenuOpen(false);
                        onSplit(pane.id, 'vertical');
                      }}
                      title="Split top and bottom"
                      aria-label="Split vertically"
                    >
                      <svg aria-hidden="true" className="ph-menu-icon" width="14" height="14" viewBox="0 0 14 14" fill="none" stroke="currentColor" strokeWidth="1.5">
                        <rect x="1.5" y="2" width="11" height="10" rx="1.5" />
                        <line x1="1.5" y1="7" x2="12.5" y2="7" />
                      </svg>
                      <span className="ph-menu-title">Split top and bottom</span>
                    </button>
                  </>
                )}

                {showPreview && !isFullscreen && onMinimizeMainTerminal && (
                  <button
                    type="button"
                    className="ph-menu-item"
                    onClick={(e) => {
                      e.stopPropagation();
                      setMoreMenuOpen(false);
                      onMinimizeMainTerminal();
                    }}
                    title="Minimize terminal (show browser)"
                    aria-label="Minimize terminal"
                  >
                    <svg aria-hidden="true" className="ph-menu-icon" width="14" height="14" viewBox="0 0 14 14" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round">
                      <rect x="1" y="2" width="6" height="10" rx="1" />
                      <polyline points="8 5 11 7 8 9" />
                    </svg>
                    <span className="ph-menu-title">Minimize</span>
                  </button>
                )}

                {selectableSessions.length > 1 && !isFullscreen && (
                  <button
                    type="button"
                    className="ph-menu-item"
                    onClick={(e) => {
                      e.stopPropagation();
                      setMoreMenuOpen(false);
                      onFullscreen(pane.id);
                    }}
                    title="Fullscreen"
                    aria-label="Fullscreen"
                  >
                    <svg aria-hidden="true" className="ph-menu-icon" width="14" height="14" viewBox="0 0 14 14" fill="none" stroke="currentColor" strokeWidth="1.5">
                      <polyline points="8.5 1.5 12.5 1.5 12.5 5.5" />
                      <polyline points="5.5 12.5 1.5 12.5 1.5 8.5" />
                      <line x1="12.5" y1="1.5" x2="8.5" y2="5.5" />
                      <line x1="1.5" y1="12.5" x2="5.5" y2="8.5" />
                    </svg>
                    <span className="ph-menu-title">Fullscreen</span>
                  </button>
                )}
              </div>
            )}
          </div>

          {/* Exit fullscreen */}
          {selectableSessions.length > 1 && isFullscreen && (
            <button
              type="button"
              className="ph-btn"
              onClick={(e) => { e.stopPropagation(); onFullscreen(pane.id); }}
              title="Exit fullscreen"
              aria-label="Exit fullscreen"
            >
              <svg aria-hidden="true" width="13" height="13" viewBox="0 0 14 14" fill="none" stroke="currentColor" strokeWidth="1.5">
                <polyline points="5 1.5 1.5 1.5 1.5 5" />
                <polyline points="9 12.5 12.5 12.5 12.5 9" />
                <line x1="1.5" y1="1.5" x2="5.5" y2="5.5" />
                <line x1="8.5" y1="8.5" x2="12.5" y2="12.5" />
              </svg>
            </button>
          )}

          {/* Close pane */}
          {canClose && !isFullscreen && (
            <button
              type="button"
              className="ph-btn ph-btn-close"
              onClick={(e) => { e.stopPropagation(); onClose(pane.id); }}
              title="Close pane"
              aria-label="Close pane"
            >
              <svg aria-hidden="true" width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round">
                <line x1="18" y1="6" x2="6" y2="18" />
                <line x1="6" y1="6" x2="18" y2="18" />
              </svg>
            </button>
          )}
        </div>
      </div>

      <div className="pane-content">
        {isStructuredSession && structuredHistoryOnly && <p role="status" aria-label="Connection recovery" className="remote-readonly-notice">{structuredActionError}</p>}
        {composerDraftError && composerDraftError !== structuredActionError && <p role="alert" className="remote-readonly-notice">{composerDraftError}</p>}
        <RemoteDraftNotice store={composerStore} />
        {attachmentDraftError && <AttachmentDraftStatus error={attachmentDraftError} conflict={attachmentConflict} currentItems={composerAttachments} onRetry={retryAttachmentDraft} onUseSaved={useSavedAttachments} />}
        {attachmentDraftSaving && <p role="status" className="remote-readonly-notice">Saving file selections…</p>}
        {restoredAttachments && !attachmentDraftError && <p role="status" className="remote-readonly-notice">Restored file selections. Check the files before sending; they may have changed.</p>}
        {modelUpdateError && <p role="alert" className="remote-readonly-notice">{modelUpdateError}</p>}
        {modelUpdatePending && <p role="status" className="remote-readonly-notice">Updating model for the next turn…</p>}
        {!sessionInputAllowed && <p role="status" className="remote-readonly-notice">Read-only access: this device can view this session. Ask its owner to grant input permission.</p>}
        {pane.sessionId ? (
          <div className={`terminal-with-status${useTerminalFirstLayout ? ' terminal-first' : ''}`}>
            <div className={`desktop-terminal-stack${isTerminalPanelOpen ? ' terminal-panel-open' : ''}${useTerminalFirstLayout ? ' terminal-first' : ''}`}>
              {/* CliActivityStrip removed — interactive prompts handled in terminal directly */}
              {!useTerminalFirstLayout && useConversationFirstLayout && orchestraActive && (
                <div className="desktop-conversation-surface">
                  <ErrorBoundary name="Orchestra view" resetKey={pane.sessionId}>
                  <LazyOrchestraView {...buildOrchestraViewProps({
                    sessionId: pane.sessionId, session: currentSession, graph: orchestraGraph, workspacePath: sessionCwd,
                    structured: { reviewApproval: structuredReviewApproval, requiresCleanup: structuredRequiresCleanup, isInterrupting: structuredIsInterrupting,
                      isStreaming: structuredIsStreaming, approve: structuredApprove, isApproving: structuredIsApproving, actionError: structuredActionError },
                    sessionInputAllowed, agentExecutionAllowed, isCodexSession, isClaudeChat,
                    onSend: sendOrchestraReply, selectedStep: orchestraStep, onSelectStep: setOrchestraStep,
                    onFileClick: isActive && onRevealProjectFile ? handleRevealProjectFile : undefined,
                    team: orchestraTeamView, onOpenThread: selectSession, teamEdit: orchestraTeamEdit, modelLabel: orchestraModelLabel, sharedFolder: threadGit.notRepository === true,
                  })} />
                  </ErrorBoundary>
                  <LazyOrchestraIdeasPanel
                    open={ideasOpen}
                    workspacePath={sessionCwd}
                    ideas={orchestraIdeas}
                    canPlan={sessionInputAllowed && agentExecutionAllowed}
                    onPlanTasks={sendOrchestraReply}
                    onClose={() => setIdeasOpen(false)}
                  />
                </div>
              )}
              {orchestraTeam.active && Object.values(orchestraTeam.workers).map(worker => (
                <OrchestraWorkerWatch key={worker.sessionId} worker={worker} onReport={orchestraTeam.reportWorker} onApprover={orchestraTeam.registerApprover} />
              ))}
              {!useTerminalFirstLayout && useConversationFirstLayout && !orchestraActive && (
                <div className="desktop-conversation-surface">
                  <LazyDesktopConversationView
                    showHeader={!isStructuredSession}
                    turns={turns}
                    isStreaming={isStructuredSession ? structuredIsStreaming : isSessionBusy}
                    isLoadingHistory={!isStructuredSession && isConversationHistoryLoading}
                    onSend={sessionInputAllowed ? (isStructuredSession ? structuredSendMessage : handleChatSend) : undefined}
                    onSendRaw={!isManagedConversation && sessionInputAllowed ? (isStructuredSession ? handleStructuredRawSend : handleRawSend) : undefined}
                    onInterrupt={sessionInputAllowed ? (isStructuredSession ? structuredInterrupt : handleInterrupt) : undefined}
                    onImageUpload={!isV4Session && sessionInputAllowed && environmentAllows(environment, 'fileWrite') && environmentAllows(environment, 'transfer') ? handleImageUpload : undefined}
                    sessionId={pane.sessionId}
                    workspacePath={isStructuredSession ? sessionCwd : ''}
                    filePreviewVisible={isActive}
                    onRevealProjectFile={isActive && onRevealProjectFile ? handleRevealProjectFile : undefined}
                    aiType={currentAiType}
                    connectionState={resolvedConnectionState}
                    isSendReady={isStructuredSession ? structuredConnectionState === 'online' : isSendReady}
                    terminalPreview={terminalPreview}
                    terminalScreenSnapshot={terminalScreenSnapshot}
                    launchCommand={isStructuredSession ? '' : launchCommand}
                    launchQueued={launchQueued}
                    onLaunchAgent={!isStructuredSession && terminalInputAllowed && agentExecutionAllowed ? handleLaunchAgent : undefined}
                    onOpenTerminal={isStructuredSession && !isManagedConversation ? handleOpenTerminalPanel : undefined}
                    conversationNotice={viewModeNotice}
                    showTerminalMirror={Boolean(interactivePromptEvent) || isNoticePersistent}
                    interactivePromptEvent={interactivePromptEvent}
                    isTerminalDockVisible={isTerminalDockVisible}
                    mode={isStructuredSession ? 'structured' : 'terminal'}
                    structuredMessages={structuredMessages}
                    structuredToolCalls={structuredToolCalls}
                    pendingApproval={pendingApproval}
                    pendingApprovalCount={pendingApprovals.length}
                    browserApprovals={browserReview.requests}
                    onBrowserApprove={canReviewBrowser ? browserReview.decide : undefined}
                    isBrowserApproving={browserReview.isDeciding}
                    browserApprovalError={browserReview.error}
                    isApproving={structuredIsApproving}
                    isInterrupting={structuredIsInterrupting}
                    requiresCleanup={structuredRequiresCleanup}
                    actionError={structuredActionError}
                    onApprove={agentExecutionAllowed ? structuredApprove : undefined}
                    onReviewApproval={agentExecutionAllowed ? structuredReviewApproval : undefined}
                    allowApprovalForSession={isCodexSession || isClaudeChat}
                    exactSessionAllow={isClaudeChat}
                    onImplementPlan={(isCodexSession || isClaudeChat) && sessionInputAllowed ? handleImplementPlan : undefined}
                    onImplementPlanInNewThread={(isCodexSession || isClaudeChat) && onStartThreadWithPrompt ? handleImplementPlanInNewThread : undefined}
                    onQuoteFile={isStructuredSession && sessionInputAllowed ? insertIdeasPlan : undefined}
                    onEditMessage={isStructuredSession && sessionInputAllowed ? setComposerValue : undefined}
                    onDiffComment={isStructuredSession && sessionInputAllowed ? handleDiffComment : undefined}
                    onForkFromMessage={(isCodexSession || isClaudeChat) && onStartThreadWithPrompt ? handleForkFromMessage : undefined}
                    allowPromptKeyboardCapture={terminalInputAllowed && desktopAllowTerminalInput === true && (!isStructuredSession || ['legacy', 'supervised'].includes(rawInputMode))}
                  />
                </div>
              )}

              <div
                className={`desktop-terminal-slot${isTerminalDockVisible ? ' is-open' : ' is-collapsed'}${useTerminalFirstLayout ? ' terminal-first' : ''}${shouldForcePromptDock ? ' prompt-docked' : ''}`}
                aria-hidden={!isTerminalDockVisible ? 'true' : undefined}
              >
                <div className="desktop-terminal-runtime-host" data-persistent-terminal="">
                  {shouldRenderTerminalRuntime ? (
                    <LazyTerminalChat
                      key={`${pane.sessionId}-${refreshToken}`}
                      surface="desktop"
                      sessionId={pane.sessionId}
                      keybarOpen={keybarOpen}
                      viewportHeight={viewportHeight}
                      onUrlDetected={onUrlDetected}
                      fontSize={fontSize}
                      webglEnabled={webglEnabled}
                      inputEnabled={terminalInputAllowed && (useTerminalFirstLayout || (isStructuredSession && (desktopAllowTerminalInput || shouldForcePromptDock)))}
                      usesTmux={currentSession?.usesTmux}
                      viewMode="terminal"
                      isPrimary={isActive && isTerminalDockVisible}
                      fitSignal={fitSignal}
                      onRegisterImageUpload={handleRegisterImageUploadTrigger}
                      onConnectionChange={handleConnectionChange}
                      onCwdChange={handleCwdChange}
                      onActivityChange={handleActivityChange}
                      onOutputChunk={handleOutputChunk}
                      onScreenSnapshot={handleScreenSnapshot}
                      onCliEvent={handleCliEvent}
                      onRegisterFocusTerminal={handleRegisterFocusTerminal}
                      onRegisterSendText={handleRegisterSendText}
                      onRegisterSelectionActions={mainAddToChat.register}
                      onTurn={handleTurn}
                    />
                  ) : null}
                </div>
                {isTerminalDockVisible && <TerminalAddToChat state={mainAddToChat} />}
              </div>
              {useTerminalFirstLayout && viewModeNotice && <div role="alert" className="terminal-input-error">{viewModeNotice}</div>}
              {showLearningNudge && <div className="session-queued-message session-learning-nudge" role="status" aria-label="Save what was learned">
                <span className="session-queued-text">Worth remembering anything from this conversation for next time?</span>
                <WorkspaceToolsButton initialTool="learning" label="Review what to remember" workspacePath={sessionCwd} currentSessionId={pane.sessionId}
                  latestAssistantText={latestResponse?.text || ''} onInsertPrompt={isStructuredSession && sessionInputAllowed ? insertIdeasPlan : undefined} onSelectSession={onSelectHistorySession} onStartTask={onStartWorkspaceTask} />
                <button type="button" onClick={() => { dismissLearningNudge(pane.sessionId, userTurns); setLearningNudgeHidden(userTurns); }}>Not now</button>
              </div>}
              {queueError && <div role="alert" className="terminal-input-error">{queueError}</div>}
              {queuedMessages.map(item => <div key={item.id} className="session-queued-message" role="status" aria-label="Queued message">
                <span className="session-queued-label">{serverQueue.status === 'available' ? 'Tab-only, not sent automatically · ' : 'Tab-only queue · '}{item.status === 'held' ? 'Send unconfirmed' : item.status === 'sending' ? 'Sending' : item.status === 'editing' ? 'Original retained' : item.status === 'recovered' ? 'Restored for review' : item.status === 'waiting' ? 'Waiting for previous response' : 'Queued'}</span>
                <span className="session-queued-text">{item.text}</span>
                {item.status === 'held' && <span>Check the conversation before removing this message; it may have been sent.</span>}
                {item.status === 'recovered' && <span>Check the conversation before resuming; another tab may have sent this message.</span>}
                {item.status === 'editing' && <span>Remove this copy before sending your edited draft.</span>}
                {serverQueue.status !== 'available' && (item.status === 'recovered' || item.status === 'waiting' && !structuredIsStreaming) && <button type="button" onClick={() => {
                  nativeQueue.update(current => current.map(queued => queued.id === item.id ? { ...queued, status: 'queued' } : queued));
                }}>Resume queue</button>}
                {serverQueue.status !== 'available' && item.status === 'queued' && <button type="button" onClick={() => structuredInterrupt?.()} disabled={structuredIsInterrupting || !structuredIsStreaming}>Send now</button>}
                {(item.status === 'queued' || item.status === 'recovered') && <button type="button" onClick={() => {
                  if (nativeQueue.update(current => current.map(queued => queued.id === item.id ? { ...queued, status: 'editing' } : queued)))
                    setComposerValue(current => current ? `${current}\n\n${item.text}` : item.text);
                }}>Edit</button>}
                {(item.status === 'editing' || item.status === 'held' || serverQueue.status === 'available') && <button type="button" onClick={() => {
                  nativeQueue.update(current => current.filter(queued => queued.id !== item.id));
                }}>Remove queued copy</button>}
              </div>)}
              <DesktopStatusBar
                compactConversation={isStructuredSession}
                showTopRow={isStructuredSession ? false : undefined}
                composerSubmitLabel={isStructuredSession ? 'Send message' : 'Send to terminal'}
                isStreaming={isStructuredSession && structuredIsStreaming}
                isInterrupting={isStructuredSession && structuredIsInterrupting}
                requiresCleanup={isStructuredSession && structuredRequiresCleanup}
                onInterrupt={isStructuredSession && sessionInputAllowed ? structuredInterrupt : undefined}
                sessionId={pane.sessionId}
                sessionTitle={currentSession?.title}
                sessionSummary={paneSummaryText}
                cwd={sessionCwd}
                gitBranch={isStructuredSession ? undefined : sessionGitBranchInfo?.currentBranch || matchingProjectInfo?.gitBranch}
                isActive={shouldHighlightActiveChrome}
                onImageUpload={!isV4Session && sessionInputAllowed && environmentAllows(environment, 'fileWrite') && environmentAllows(environment, 'transfer') ? handleImageUpload : undefined}
                isTerminalPanelOpen={!useTerminalFirstLayout && isTerminalDockVisible}
                showTerminalToggle={!useTerminalFirstLayout && isStructuredSession && !isManagedConversation}
                onToggleTerminalPanel={!useTerminalFirstLayout && isStructuredSession && !isManagedConversation ? handleToggleTerminalPanel : undefined}
                terminalViewMode="terminal"
                showTerminalViewModeToggle={false}
                onToggleTerminalViewMode={undefined}
                connectionState={resolvedConnectionState}
                aiType={currentAiType}
                aiOptions={aiOptions}
                customAiProviders={customAiProviders}
                onSelectAiType={!isManagedConversation ? handleSelectAiType : undefined}
                showAiSelector={!isManagedConversation && !isStructuredSession}
                onAddCustomAiCommand={handleAddCustomAiCommand}
                onLaunchAi={handleLaunchAgent}
                composerValue={composerValue}
                composerDraftStore={composerStore}
                composerAttachments={composerAttachments}
                attachmentsEnabled
                skills={installedSkills}
                mentionRoot={isStructuredSession ? sessionCwd : ''}
                mentionThreads={isStructuredSession ? mentionThreads : undefined}
                mentionPullRequests={isStructuredSession ? mentionPullRequests : undefined}
                allowAnyFile={isStructuredSession && !isV4Session}
                showImageButton
                userImages={isV4Session ? userImages : undefined}
                canQueueText={isV4Session && structuredIsStreaming && serverQueue.status === 'available'}
                onComposerChange={setComposerValue}
                onComposerSubmit={handleComposerSubmit}
                onComposerAttachmentAdd={handleComposerAttachmentAdd}
                onComposerAttachmentRemove={handleComposerAttachmentRemove}
                waitForAttachmentPersistence={waitForAttachmentPersistence}
                getAttachmentSelectionToken={getAttachmentSelectionToken}
                isAttachmentSelectionTokenCurrent={isAttachmentSelectionTokenCurrent}
                composerPlaceholder={sessionInputAllowed ? getComposerPlaceholder({ isStructuredSession, session: currentSession, foregroundAiType: currentAiType, customProviders: customAiProviders }) : "Read-only remote session"}
                composerSubmitDisabled={Boolean(attachmentDraftError) || attachmentDraftSaving || (isStructuredSession && structuredHistoryOnly) || queuedMessages.some(item => item.status === 'editing')}
                composerDisabled={!pane.sessionId || !sessionInputAllowed || composerSubmitting || modelUpdatePending || (isStructuredSession && (structuredIsSending || structuredIsInterrupting))}
                runtimeInfo={isStructuredSession ? { label: `${getStructuredAgentLabel(currentSession)}${currentSession?.model ? ` · ${currentSession.model}` : ''}` } : runtimeInfo}
                gitBranches={sessionGitBranchInfo?.branches || []}
                currentGitBranch={isStructuredSession ? null : sessionGitBranchInfo?.currentBranch || matchingProjectInfo?.gitBranch || null}
                isLoadingGitBranches={isLoadingGitBranches}
                isSwitchingGitBranch={isSwitchingGitBranch}
                onSelectGitBranch={environmentAllows(environment, 'fileWrite') ? handleSelectGitBranch : undefined}
                showSessionContext={!isStructuredSession}
                composerContext={isStructuredSession ? composerContext : null}
                contextControl={isV4Session ? <ConversationContextButton
                  sessionId={pane.sessionId} active={true} usage={v4ContextUsage}
                  controlState={structuredControlState}
                  onStopConversation={sessionInputAllowed ? structuredInterrupt : undefined}
                  isStopping={structuredIsInterrupting} stopError={structuredControlError}
                  requiresCleanup={structuredRequiresCleanup}
                  conversationBusy={Boolean(structuredIsStreaming || ['accepted', 'running'].includes(currentSession?.status))}
                  readOnly={!sessionInputAllowed}
                /> : undefined}
                composerPrimaryAction={composerModelAgentId ? <div className="workspace-start-model composer-model-slot" aria-busy={modelUpdatePending ? 'true' : undefined}>
                  <AgentModelPicker compact composerTrigger agentId={composerModelAgentId} syncSelection={false} disabled={modelChangeDisabled} showSpeed={isCodexSession}
                    value={currentSession?.model ? { model: currentSession.model, reasoning: currentSession.reasoning || '', ...(isCodexSession ? serviceTierEntry(currentSession.serviceTier) : {}) } : null}
                    onChange={handleSelectModel} settings={accessSettings}
                    onContinueIn={onStartThreadWithPrompt && isStructuredSession && currentSession?.cwd ? handleContinueIn : null} />
                </div> : isStructuredSession ? <span className="session-composer-context">{getStructuredAgentLabel(currentSession)}{currentSession?.model ? ` · ${currentSession.model}` : ''}</span> : undefined}
                composerStatusAction={<>
                  {showsAccess && <ComposerPicker label="Access" menuTitle="Access"
                    className={`session-access-picker composer-access-chip composer-access-chip-${composerAccess}`}
                    value={composerAccess} options={ACCESS_OPTIONS}
                    disabled={modelChangeDisabled} onChange={handleSelectAccess}
                    icon={composerAccess === 'supervised'
                      ? <svg width="13" height="13" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.3" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true"><path d="M5 8V3.2a1 1 0 0 1 2 0V7m0-4.6a1 1 0 0 1 2 0V7m0-3.6a1 1 0 0 1 2 0V8m0-2.6a1 1 0 0 1 2 0V10a5 5 0 0 1-5 5h-.4a4 4 0 0 1-3.2-1.6L1.8 10.6a1 1 0 0 1 1.5-1.3L5 10.6" /></svg>
                      : <svg width="13" height="13" viewBox="0 0 16 16" fill="currentColor" aria-hidden="true"><path d="M8 0 1.75 2.5v4.16c0 4.09 2.56 7.8 6.25 9.34 3.69-1.54 6.25-5.25 6.25-9.34V2.5L8 0Zm4.75 6.66c0 3.26-1.93 6.22-4.75 7.62-2.82-1.4-4.75-4.36-4.75-7.62V3.52L8 1.63l4.75 1.89v3.14Z" /></svg>} />}
                  {orchestraActive && orchestraStep && <span className="orchestra-step-chip" title={`Replying to ${orchestraStep.label}`}>
                    <svg width="12" height="12" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.7" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true"><path d="M6 4 2.5 7.5 6 11M2.5 7.5H10a3.5 3.5 0 0 1 3.5 3.5v1" /></svg>
                    <span>{orchestraStep.label}</span>
                    <button type="button" aria-label="Stop replying to this step" onClick={() => setOrchestraStep(null)}>
                      <svg width="10" height="10" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" aria-hidden="true"><path d="M4 4l8 8M12 4l-8 8" /></svg>
                    </button>
                  </span>}
                </>}
                composerMenuBadge={Boolean(orchestraOn || (serverQueue.snapshot?.order.length > 0))}
                composerSecondaryAction={<>
                  {orchestraAvailable && <button type="button" className={`session-plan-toggle session-orchestra-toggle${orchestraOn ? ' active' : ''}`}
                    aria-label="Orchestra" aria-pressed={orchestraOn} title="Orchestra: the agent asks first, proposes a plan, and delegates tasks you can follow on a canvas"
                    onClick={() => setOrchestraView(!orchestraOn)}>
                    <OrchestraMark size={14} className={undefined} />
                    <span>Orchestra</span>
                  </button>}
                  {(isV4Session || serverQueue.status === 'available') && <FollowupQueueButton sessionId={pane.sessionId} queue={serverQueue} variant="menu" />}
                </>}
              />
              {isStructuredSession && drawerOpen && <ThreadTerminalDrawer threadId={pane.sessionId} drawer={drawerTerminal} terminalInputAllowed={terminalInputAllowed}
                sessionCwd={sessionCwd} fontSize={fontSize} webglEnabled={webglEnabled} isActive={isActive} fitSignal={fitSignal} owner={drawerOwner}
                onRequestClose={() => setDrawerOpen(false)} onRequestReopen={() => setDrawerOpen(true)} />}
            </div>
            {!orchestraActive && sessionCwd && (
              <LazyOrchestraIdeasPanel
                open={ideasOpen}
                planTarget="composer"
                workspacePath={sessionCwd}
                ideas={orchestraIdeas}
                canPlan={sessionInputAllowed && agentExecutionAllowed}
                onPlanTasks={insertIdeasPlan}
                onClose={() => setIdeasOpen(false)}
              />
            )}
          </div>
        ) : (
          <div className="pane-empty pane-home">
            <div className="pane-home-copy">
              <span className="pane-home-kicker">Workspace</span>
              <h2>Select a terminal to get started</h2>
              <p>Pick an active thread from the sidebar, or create a new terminal to start sending prompts and commands.</p>
            </div>
          </div>
        )}
      </div>
    </div>
  );
};

export const TerminalPane = memo(function TerminalPane(props) {
  return (
    <ErrorBoundary name="pane" resetKey={props.pane?.sessionId}>
      <TerminalPaneContent {...props} />
    </ErrorBoundary>
  );
});
