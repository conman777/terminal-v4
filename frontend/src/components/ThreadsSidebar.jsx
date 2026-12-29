import { memo, useCallback, useEffect, useId, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore } from 'react';
import ThreadsSessionItem from './ThreadsSessionItem';
import { PinnedGroupDialog, PinnedThreadGroups } from './PinnedThreadGroups';
import ThreadNotice from './ThreadNotice';
import { apiFetch } from '../utils/api';
import { captureAuthScope, isAuthScopeCurrent, subscribeAuth } from '../utils/auth';
import { getActiveEnvironment, getEnvironmentSignal, subscribeEnvironment } from '../utils/remoteEnvironments';
import { normalizeProjectPath } from '../utils/projectPaths';
import { useProjectGitSummary } from '../hooks/useProjectBranches';
import { useModifierHeld } from '../hooks/useModifierHeld';
import { registerThreadJumpTargets, THREAD_JUMP_LIMIT, useThreadJumpAvailable } from '../utils/threadJump';
import { gitFactOwners, rowGitPath } from '../utils/threadRowInfo';
import { projectNameFromPath } from '../utils/projectBadge';
import { isSettledThread, isSnoozedThread } from '../utils/threadLifecycle';
import { applyProjectOrder, moveRelative, stepTarget } from '../utils/threadOrder';
import { useThreadOrder } from '../hooks/useThreadOrder';
import { useSidebarProjectFolders } from '../utils/sidebarPreferences';
import { useSnoozeExpiry } from '../hooks/useSnoozeExpiry';
import ThreadLineageDialog from './ThreadLineageDialog';
import { AppCard } from './AppCards';
import { removeProjectCard } from '../utils/removeProjectCard';
import { useCollapsedApps } from '../utils/appCardPreferences';
import { buildAppCards, homeDeviceName, machineColor, threadMachine } from '../utils/appCards';
import './ThreadRelations.css';
import './ThreadsSidebar.css';
import { WorkspaceToolsButton } from './WorkspaceToolsButton';
import { ThreadsProjectFilter } from './ThreadsSidebarMenus';
import { IdeasBulbIcon } from './OrchestraIdeasButton';
import { HistoryNoticeLine } from './HistoryNoticeLine';
import { ShelfTabList } from './ThreadsShelf';
import ThreadTabs from './ThreadTabs';
import { threadLink } from '../utils/threadLink';
import { expectThreadReturn } from '../utils/threadFlight';
import { useThreadShelf } from '../hooks/useThreadShelf';

function openThreadWindow(id) {
  window.open(threadLink(id), '_blank', 'popup,noopener,noreferrer,width=1160,height=820');
}

function matchesSessionQuery(session, normalizedQuery) {
  if (!normalizedQuery) return true;

  const values = [
    session?.title,
    session?.thread?.topic,
    session?.thread?.projectPath,
    session?.cwd,
  ];

  return values.some((value) => typeof value === 'string' && value.toLowerCase().includes(normalizedQuery));
}

function matchesGroupQuery(group, normalizedQuery) {
  if (!normalizedQuery) return true;

  return [group?.projectName, group?.projectPath]
    .some((value) => typeof value === 'string' && value.toLowerCase().includes(normalizedQuery));
}

function sessionProjectPath(session) {
  return normalizeProjectPath(session.thread?.projectPath || session.groupPath || session.cwd);
}

function activityTime(session) {
  const value = Date.parse(session.thread?.lastActivityAt || session.updatedAt || session.createdAt || '');
  return Number.isFinite(value) ? value : 0;
}

const APP_ICONS = {
  Browser: <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" aria-hidden="true"><circle cx="12" cy="12" r="9" /><path d="M3 12h18M12 3a18 18 0 0 1 0 18 18 18 0 0 1 0-18" /></svg>,
  Files: <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" aria-hidden="true"><path d="M22 19a2 2 0 0 1-2 2H4a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h5l2 3h9a2 2 0 0 1 2 2z" /></svg>,
  Preview: <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" aria-hidden="true"><rect x="3" y="3" width="18" height="18" rx="2" /><line x1="12" y1="3" x2="12" y2="21" /></svg>,
  Screenshots: <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinejoin="round" aria-hidden="true"><path d="M4 8h3l2-3h6l2 3h3v11H4z" /><circle cx="12" cy="13" r="3.5" /></svg>,
};

const PROBLEMS_ICON = <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true"><path d="M5 21V4h11l-1.5 4L16 12H5" /></svg>;

const siblingMapsByList = new WeakMap();

function getSiblingsFor(list, path, pinned) {
  if (!list || list.length < 2) return [];
  let map = siblingMapsByList.get(list);
  if (!map) {
    map = new Map();
    for (const other of list) {
      if (other.thread?.archived) continue;
      const otherPath = sessionProjectPath(other);
      if (!otherPath) continue;
      const key = `${otherPath}\0${other.thread?.pinned ? '1' : '0'}`;
      let bucket = map.get(key);
      if (!bucket) {
        bucket = [];
        map.set(key, bucket);
      }
      bucket.push(other.id);
    }
    siblingMapsByList.set(list, map);
  }
  return map.get(`${path}\0${pinned ? '1' : '0'}`) || [];
}

const ThreadsSidebar = memo(function ThreadsSidebar({
  isCollapsed,
  workspacePath,
  onSelectHistorySession,
  onSelectHistoryResult,
  historyNavigationNotice,
  onOpenWorkspaceStart,
  onToggle,
  sessionsGroupedByProject,
  pinnedSessions,
  archivedSessions,
  sessionLoadError = false,
  sessionsLoading = false,
  activeSessionId,
  currentSessionId = activeSessionId,
  latestAssistantText,
  readLatestAssistantText,
  onInsertPrompt,
  onInsertContext = onInsertPrompt,
  onCreateTerminal,
  aiOptions,
  sessionActivity,
  onSelectSession,
  onPinSession,
  onUnpinSession,
  onArchiveSession,
  onUnarchiveSession,
  onMarkUnread,
  onUpdateThreadMetadata,
  onTopicChange,
  onRenameSession,
  onCloseSession,
  onCreateSession,
  onCloseProject,
  projects,
  onAddProject,
  onOpenSettings,
  onOpenScreenshots,
  onOpenProblems,
  onOpenIdeas,
  showPreview,
  onTogglePreview,
  showBrowser = false,
  onToggleBrowser,
  showFileManager,
  onToggleFileManager,
  serverControl = null,
  logout,
  projectFolders,
}) {
  const savedProjectFolders = useSidebarProjectFolders();
  const showProjectFolders = typeof projectFolders === 'boolean' ? projectFolders : savedProjectFolders;
  const [threadTab, setThreadTab] = useState('active');
  const threadTabPanelId = useId();
  const [openShelves, setOpenShelves] = useState(() => ({ working: false }));
  const [collapsedProjects, setCollapsedProjects] = useCollapsedApps();
  const environment = useSyncExternalStore(subscribeEnvironment, getActiveEnvironment, () => null);
  const homeName = useMemo(() => homeDeviceName(), []);
  const [searchQuery, setSearchQuery] = useState('');
  const [projectFilter, setProjectFilter] = useState(null);
  const [historySearch, setHistorySearch] = useState({ rows: [], loading: false, error: '' });
  const searchRef = useRef(null);
  const threadNodesRef = useRef(new Map());
  const projectTogglesRef = useRef(new Map());
  const restoreThreadFocusRef = useRef(null);
  const threadOrder = useThreadOrder();
  const [groupTarget, setGroupTarget] = useState(null);
  const [relatedFor, setRelatedFor] = useState(null);
  const [dragState, setDragState] = useState(null);
  const [moveAnnouncement, setMoveAnnouncement] = useState('');
  const normalizedQuery = searchQuery.trim().toLowerCase();

  const projectGroups = useMemo(() => (
    sessionsGroupedByProject
      .map((group) => ({
        ...group,
        sessions: group.sessions.filter((session) => !session.thread?.archived),
        allSessions: [...new Map([
          ...group.sessions,
          ...pinnedSessions.filter(session => sessionProjectPath(session) === normalizeProjectPath(group.projectPath)),
          ...archivedSessions.filter(session => sessionProjectPath(session) === normalizeProjectPath(group.projectPath)),
        ].map(session => [session.id, session])).values()],
      }))
      .filter((group) => group.allSessions.length > 0)
  ), [sessionsGroupedByProject, pinnedSessions, archivedSessions]);

  const visibleProjectGroups = useMemo(() => {
    const groupedPaths = new Set(
      projectGroups.map((group) => normalizeProjectPath(group.projectPath)).filter(Boolean)
    );

    const manualGroups = projects
      .filter((project) => !groupedPaths.has(normalizeProjectPath(project.path)))
      .map((project) => ({
        projectName: project.name,
        projectPath: project.path,
        sessions: [],
        allSessions: [...new Map([...pinnedSessions, ...archivedSessions]
          .filter(session => sessionProjectPath(session) === normalizeProjectPath(project.path))
          .map(session => [session.id, session])).values()],
      }));

    return [...manualGroups, ...projectGroups].map(group => ({ ...group, normalizedPath: normalizeProjectPath(group.projectPath) }));
  }, [projectGroups, projects, pinnedSessions, archivedSessions]);

  const historyPath = projectFilter ? visibleProjectGroups.find(group => group.normalizedPath === projectFilter)?.projectPath : '';
  useEffect(() => {
    if (!normalizedQuery || isCollapsed) {
      setHistorySearch({ rows: [], loading: false, error: '' });
      return undefined;
    }
    if (projectFilter && !historyPath) {
      setHistorySearch({ rows: [], loading: false, error: 'Selected project is no longer available' });
      return undefined;
    }
    const controller = new AbortController();
    const authScope = captureAuthScope();
    const environmentSignal = getEnvironmentSignal();
    const scopeCurrent = () => !controller.signal.aborted && !environmentSignal.aborted && isAuthScopeCurrent(authScope);
    const scopeChanged = () => {
      if (scopeCurrent()) return;
      controller.abort();
      setSearchQuery('');
      setHistorySearch({ rows: [], loading: false, error: '' });
    };
    const unsubscribeAuth = subscribeAuth(scopeChanged);
    const unsubscribeEnvironment = subscribeEnvironment(scopeChanged);
    setHistorySearch({ rows: [], loading: true, error: '' });
    const timer = setTimeout(async () => {
      const params = new URLSearchParams({ q: searchQuery.trim(), limit: '20' });
      if (historyPath) params.set('path', historyPath);
      try {
        const response = await apiFetch('/api/workspace/history?' + params, { signal: controller.signal });
        const rows = await response.json();
        if (!response.ok) throw new Error(rows?.error || 'Unable to search conversation content');
        if (!Array.isArray(rows)) throw new Error('Unable to read conversation results');
        if (scopeCurrent()) setHistorySearch({ rows, loading: false, error: '' });
      } catch (error) {
        if (scopeCurrent()) setHistorySearch({ rows: [], loading: false, error: error.message || 'Unable to search conversation content' });
      }
    }, 300);
    return () => { clearTimeout(timer); controller.abort(); unsubscribeAuth(); unsubscribeEnvironment(); };
  }, [searchQuery, normalizedQuery, historyPath, projectFilter, isCollapsed]);

  const projectNames = useMemo(() => new Map(visibleProjectGroups.map(group => [group.normalizedPath, group.projectName])), [visibleProjectGroups]);
  const matchingProjects = useMemo(() => new Set(visibleProjectGroups.filter(group => normalizedQuery && matchesGroupQuery(group, normalizedQuery)).map(group => group.normalizedPath)), [normalizedQuery, visibleProjectGroups]);
  const isVisible = session => (!projectFilter || sessionProjectPath(session) === projectFilter)
    && (matchesSessionQuery(session, normalizedQuery) || matchingProjects.has(sessionProjectPath(session)));

  const pinnedIds = useMemo(() => new Set(pinnedSessions.map(session => session.id)), [pinnedSessions]);
  const activityOrderedSessions = useMemo(() => (
    visibleProjectGroups.flatMap(group => group.sessions)
      .filter(session => !pinnedIds.has(session.id) && isVisible(session))
      .sort((a, b) => activityTime(b) - activityTime(a))
  // eslint-disable-next-line react-hooks/exhaustive-deps
  ), [visibleProjectGroups, projectFilter, normalizedQuery, matchingProjects, pinnedIds]);
  const recentSessions = useMemo(() => applyProjectOrder(activityOrderedSessions, threadOrder.orders, sessionProjectPath), [activityOrderedSessions, threadOrder.orders]);
  // eslint-disable-next-line react-hooks/exhaustive-deps
  const filteredPinnedSessions = useMemo(() => applyProjectOrder(pinnedSessions.filter(isVisible), threadOrder.orders, sessionProjectPath), [pinnedSessions, projectFilter, normalizedQuery, matchingProjects, threadOrder.orders]);
  // eslint-disable-next-line react-hooks/exhaustive-deps
  const filteredArchivedSessions = useMemo(() => archivedSessions.filter(isVisible), [archivedSessions, projectFilter, normalizedQuery, matchingProjects]);
  const allFilteredSessions = useMemo(
    () => [...filteredPinnedSessions, ...recentSessions],
    [filteredPinnedSessions, recentSessions]
  );
  useSnoozeExpiry(allFilteredSessions);
  const {
    snoozedSessions,
    settledSessions,
    workingSessions,
    mainRecentSessions,
    visiblePinnedSessions,
  } = useMemo(() => {
    const snoozed = [];
    const snoozedIds = new Set();
    for (const session of allFilteredSessions) {
      if (isSnoozedThread(session, sessionActivity?.[session.id])) {
        snoozed.push(session);
        snoozedIds.add(session.id);
      }
    }
    const settled = [];
    const settledIds = new Set();
    if (!sessionLoadError) {
      for (const session of allFilteredSessions) {
        if (!snoozedIds.has(session.id) && isSettledThread(session, sessionActivity?.[session.id])) {
          settled.push(session);
          settledIds.add(session.id);
        }
      }
    }
    const working = [];
    const mainRecent = [];
    for (const session of recentSessions) {
      if (snoozedIds.has(session.id) || settledIds.has(session.id)) continue;
      const activity = sessionActivity?.[session.id];
      const busy = typeof activity?.isBusy === 'boolean' ? activity.isBusy : session.isBusy === true;
      if (!sessionLoadError && session.id !== activeSessionId
        && ['accepted', 'running'].includes(session.status) && busy
        && session.threadLifecycle?.supported === true && session.threadLifecycle.requiresAttention === false) {
        working.push(session);
      } else {
        mainRecent.push(session);
      }
    }
    const visiblePinned = filteredPinnedSessions.filter(
      session => !snoozedIds.has(session.id) && !settledIds.has(session.id)
    );
    return {
      snoozedSessions: snoozed,
      settledSessions: settled,
      workingSessions: working,
      mainRecentSessions: mainRecent,
      visiblePinnedSessions: visiblePinned,
    };
  }, [allFilteredSessions, filteredPinnedSessions, recentSessions, sessionActivity, sessionLoadError, activeSessionId]);

  const branchPaths = useMemo(() => [
    ...recentSessions.map(rowGitPath),
    ...filteredPinnedSessions.map(rowGitPath),
    ...visibleProjectGroups.map(group => group.projectPath),
  ], [recentSessions, filteredPinnedSessions, visibleProjectGroups]);
  const { branches, details: gitDetails } = useProjectGitSummary(branchPaths);

  const groupedRecentProjects = useMemo(() => {
    const byPath = new Map();
    for (const group of visibleProjectGroups) {
      if (projectFilter && group.normalizedPath !== projectFilter) continue;
      if (normalizedQuery && !matchesGroupQuery(group, normalizedQuery)) continue;
      byPath.set(group.normalizedPath || '__ungrouped__', {
        key: group.normalizedPath || '__ungrouped__',
        projectName: group.projectName || projectNameFromPath(group.projectPath) || 'Threads',
        projectPath: group.projectPath || '',
        sessions: [],
        latestActivity: 0,
      });
    }
    for (const session of mainRecentSessions) {
      const pathKey = sessionProjectPath(session) || '__ungrouped__';
      if (!byPath.has(pathKey)) {
        const rawPath = session.thread?.projectPath || session.groupPath || session.cwd || '';
        byPath.set(pathKey, {
          key: pathKey,
          projectName: projectNames.get(pathKey) || projectNameFromPath(rawPath) || 'Threads',
          projectPath: rawPath,
          sessions: [],
          latestActivity: 0,
        });
      }
      const entry = byPath.get(pathKey);
      entry.sessions.push(session);
      const time = activityTime(session);
      if (time > entry.latestActivity) entry.latestActivity = time;
    }
    return [...byPath.values()]
      .filter(entry => entry.sessions.length > 0 || (!normalizedQuery && entry.projectPath))
      .sort((a, b) => b.latestActivity - a.latestActivity);
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [visibleProjectGroups, mainRecentSessions, projectFilter, normalizedQuery, projectNames]);

  useLayoutEffect(() => {
    const request = restoreThreadFocusRef.current;
    restoreThreadFocusRef.current = null;
    if (request && document.activeElement === document.body) {
      const target = threadNodesRef.current.get(request.sessionId)?.querySelector('.threads-session-select')
        || projectTogglesRef.current.get(request.projectKey);
      target?.focus();
    }
  }, [
    visiblePinnedSessions,
    groupedRecentProjects,
    mainRecentSessions,
    workingSessions,
    snoozedSessions,
    settledSessions,
    filteredArchivedSessions,
    collapsedProjects,
    threadTab,
    openShelves,
    relatedFor,
    moveAnnouncement,
    threadOrder.orders,
  ]);

  // App cards hold pinned threads at the top of their card; counters also see threads tucked into shelves.
  const appCards = useMemo(() => (showProjectFolders ? buildAppCards({
    projects: groupedRecentProjects, pinned: visiblePinnedSessions, liveSessions: [...filteredPinnedSessions, ...recentSessions],
    pathOf: sessionProjectPath, activeSessionId, sessionActivity,
  }) : []),
  // eslint-disable-next-line react-hooks/exhaustive-deps
  [showProjectFolders, groupedRecentProjects, visiblePinnedSessions, filteredPinnedSessions, recentSessions, activeSessionId, sessionActivity]);
  // Git facts go on rows people can see, not on threads tucked into a collapsed shelf.
  const gitOwners = useMemo(
    () => gitFactOwners([...visiblePinnedSessions, ...mainRecentSessions]),
    [visiblePinnedSessions, mainRecentSessions]
  );
  const jumpIds = useMemo(() => (showProjectFolders
    ? appCards.flatMap(group => (normalizedQuery || !collapsedProjects.has(group.key) ? group.sessions : []))
    : [...visiblePinnedSessions, ...mainRecentSessions]
  ).slice(0, THREAD_JUMP_LIMIT).map(session => session.id), [
    showProjectFolders, appCards, normalizedQuery, collapsedProjects, visiblePinnedSessions, mainRecentSessions,
  ]);
  const jumpIndexById = useMemo(() => new Map(jumpIds.map((id, index) => [id, index])), [jumpIds]);
  const jumpKey = jumpIds.join('\n');
  const jumpAvailable = useThreadJumpAvailable();
  const showJumpHints = useModifierHeld(!isCollapsed && jumpAvailable && jumpIds.length > 0);
  const selectSessionRef = useRef(onSelectSession);
  selectSessionRef.current = onSelectSession;
  useEffect(() => {
    if (isCollapsed || !jumpKey) return undefined;
    return registerThreadJumpTargets(jumpKey.split('\n'), id => selectSessionRef.current?.(id));
  }, [isCollapsed, jumpKey]);

  const shelfSessions = useMemo(() => [...pinnedSessions, ...sessionsGroupedByProject.flatMap(group => group.sessions)], [pinnedSessions, sessionsGroupedByProject]);
  const { groups: shelfGroups, dueSoon: shelfDueSoon } = useThreadShelf({ sessions: shelfSessions, archived: archivedSessions, activity: sessionActivity, sessionLoadError });
  // Later and Done follow the search and the project filter, like the Active list.
  const tabShelf = useMemo(() => ({
    later: shelfGroups.later.filter(isVisible),
    wrapped: shelfGroups.wrapped.filter(isVisible),
    archived: shelfGroups.archived.filter(isVisible),
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }), [shelfGroups, projectFilter, normalizedQuery, matchingProjects]);
  // While you search on Active, matches from Later and Done show at the end, tagged with their tab.
  const shelfListed = normalizedQuery ? [...snoozedSessions, ...settledSessions, ...filteredArchivedSessions] : [];
  const activeCount = new Set([...visiblePinnedSessions, ...mainRecentSessions, ...workingSessions].map(session => session.id)).size;
  const tabCounts = { active: activeCount, later: tabShelf.later.length, done: tabShelf.wrapped.length + tabShelf.archived.length };

  const activeProjectKey = (showProjectFolders ? appCards : groupedRecentProjects).find(group => group.sessions.some(session => session.id === activeSessionId))?.key;
  useLayoutEffect(() => {
    if (!activeProjectKey) return;
    setCollapsedProjects(previous => {
      if (!previous.has(activeProjectKey)) return previous;
      const next = new Set(previous);
      next.delete(activeProjectKey);
      return next;
    });
  }, [activeProjectKey, activeSessionId, setCollapsedProjects]);

  const toggleProjectCollapsed = key => {
    setCollapsedProjects(previous => {
      const next = new Set(previous);
      if (next.has(key)) next.delete(key);
      else next.add(key);
      return next;
    });
  };

  const visibleSessionCount = new Set([...filteredPinnedSessions, ...recentSessions, ...filteredArchivedSessions].map(session => session.id)).size;
  const workingExpanded = Boolean(normalizedQuery) || openShelves.working || workingSessions.some(session => session.id === activeSessionId);
  const hasAnyShelf = workingSessions.length > 0;
  const toggleShelf = key => setOpenShelves(previous => ({ ...previous, [key]: !previous[key] }));
  const hasAnyThread = recentSessions.length + filteredPinnedSessions.length + filteredArchivedSessions.length > 0;

  const [notice, setNotice] = useState(null);
  const dismissNotice = useCallback(() => setNotice(null), []);
  const handleArchive = async (id, options) => {
    const result = await onArchiveSession?.(id);
    if (result !== false) {
      setNotice({ message: 'Thread archived', actionLabel: 'Undo', ms: options?.via === 'swipe' ? 5000 : 8000, onAction: () => {
        if (options?.via === 'swipe') expectThreadReturn(id, 'done');
        return onUnarchiveSession?.(id);
      } });
    }
    return result;
  };

  const allKnownSessions = useMemo(() => [...new Map([
    ...visibleProjectGroups.flatMap(group => group.allSessions), ...pinnedSessions, ...archivedSessions,
  ].map(session => [session.id, session])).values()], [visibleProjectGroups, pinnedSessions, archivedSessions]);
  const removeAppCard = async (group) => {
    const { error } = await removeProjectCard({
      card: group,
      sessions: allKnownSessions.filter(session => sessionProjectPath(session) === group.key),
      archiveSession: onArchiveSession,
      removeProject: path => onCloseProject(path, []),
    });
    if (error) setNotice({ message: error, ms: 10000 });
  };
  const allKnownSessionsById = useMemo(() => new Map(allKnownSessions.map(session => [session.id, session])), [allKnownSessions]);
  const relatedSession = relatedFor ? allKnownSessionsById.get(relatedFor) : undefined;

  const commitMove = (session, path, targetId, after) => {
    const current = applyProjectOrder(allKnownSessions.filter(item => !item.thread?.archived && sessionProjectPath(item) === path).sort((a, b) => activityTime(b) - activityTime(a)), threadOrder.orders, sessionProjectPath).map(item => item.id);
    const next = moveRelative(current, session.id, targetId, after);
    if (!next) return Promise.resolve({ ok: true });
    restoreThreadFocusRef.current = { sessionId: session.id, projectKey: path };
    setMoveAnnouncement(`Moved ${session.thread?.topic || session.title || 'thread'} to position ${next.indexOf(session.id) + 1} of ${next.length}`);
    return threadOrder.reorder(path, next);
  };

  const reorderFor = (session, list) => {
    const path = sessionProjectPath(session);
    if (!threadOrder.ready || !path || session.thread?.archived) return null;
    const pinned = Boolean(session.thread?.pinned);
    const siblings = getSiblingsFor(list, path, pinned);
    if (siblings.length < 2) return null;
    const up = stepTarget(siblings, session.id, -1);
    const down = stepTarget(siblings, session.id, 1);
    const mark = dragState?.mark?.id === session.id ? (dragState.mark.after ? 'after' : 'before') : null;
    const accepts = Boolean(dragState && dragState.id !== session.id && dragState.siblings.includes(session.id));
    return {
      draggable: true,
      dragging: dragState?.id === session.id,
      dropMark: mark,
      canMoveUp: Boolean(up),
      canMoveDown: Boolean(down),
      onMove: delta => {
        const step = delta < 0 ? up : down;
        return step ? commitMove(session, path, step.targetId, step.after) : Promise.resolve({ ok: true });
      },
      onDragStart: event => {
        event.dataTransfer?.setData('text/plain', session.id);
        if (event.dataTransfer) event.dataTransfer.effectAllowed = 'move';
        setDragState({ id: session.id, siblings, mark: null });
      },
      onDragOver: event => {
        if (!accepts) return;
        event.preventDefault();
        if (event.dataTransfer) event.dataTransfer.dropEffect = 'move';
        const rect = event.currentTarget.getBoundingClientRect();
        const after = (Number.isFinite(event.clientY) ? event.clientY : 0) > rect.top + rect.height / 2;
        setDragState(current => (current?.mark?.id === session.id && current.mark.after === after ? current : { ...current, mark: { id: session.id, after } }));
      },
      onDragLeave: event => {
        if (event.currentTarget.contains(event.relatedTarget)) return;
        setDragState(current => (current?.mark?.id === session.id ? { ...current, mark: null } : current));
      },
      onDrop: event => {
        if (!accepts) return;
        event.preventDefault();
        const rect = event.currentTarget.getBoundingClientRect();
        const after = dragState.mark?.id === session.id ? dragState.mark.after : (Number.isFinite(event.clientY) ? event.clientY : 0) > rect.top + rect.height / 2;
        const dragged = allKnownSessionsById.get(dragState.id);
        setDragState(null);
        if (dragged) commitMove(dragged, path, session.id, after);
      },
      onDragEnd: () => setDragState(null),
    };
  };

  const renderCard = (session, _index, list = [], inCard = false) => {
    const path = sessionProjectPath(session);
    const gitPath = gitOwners.get(session.id);
    const jumpIndex = showJumpHints ? (jumpIndexById.get(session.id) ?? -1) : -1;
    const cardLayout = showProjectFolders && inCard;
    const machine = cardLayout ? threadMachine(session, environment, homeName) : null;
    return (
      <ThreadsSessionItem
        key={session.id}
        onItemRef={node => {
          const previous = threadNodesRef.current.get(session.id);
          if (node) threadNodesRef.current.set(session.id, node);
          else {
            if (previous?.contains(document.activeElement)) {
              restoreThreadFocusRef.current = { sessionId: session.id, projectKey: path || '__ungrouped__' };
            }
            threadNodesRef.current.delete(session.id);
          }
        }}
        session={session}
        projectName={projectNames.get(path) || projectNameFromPath(session.thread?.projectPath || session.cwd)}
        branch={branches[session.cwd] ?? branches[session.thread?.projectPath] ?? null}
        isBusy={Boolean(sessionActivity?.[session.id]?.isBusy)}
        busySince={sessionActivity?.[session.id]?.busySince || 0}
        gitDetails={gitPath ? gitDetails[gitPath] || null : null}
        jumpHint={jumpIndex >= 0 ? jumpIndex : null}
        cardLayout={cardLayout}
        machineName={machine?.name || ''}
        machineColor={machine ? machineColor(machine) : ''}
        shelfKind={shelfGroups.kindById.get(session.id) ?? null}
        isActive={session.id === activeSessionId}
        hasActivity={sessionActivity?.[session.id]?.needsAttention}
        onSelect={onSelectSession}
        onPin={onPinSession}
        onUnpin={onUnpinSession}
        onArchive={handleArchive}
        onUnarchive={onUnarchiveSession}
        onMarkUnread={onMarkUnread}
        onUpdateThreadMetadata={onUpdateThreadMetadata}
        onTopicChange={onTopicChange}
        onRenameSession={onRenameSession}
        onClose={onCloseSession}
        reorder={reorderFor(session, list)}
        onShowRelated={setRelatedFor}
        onEditGroups={setGroupTarget}
        onOpenWindow={openThreadWindow}
        onNotice={setNotice}
      />
    );
  };

  const apps = [
    ...(onToggleBrowser ? [{ label: 'Browser', icon: APP_ICONS.Browser, active: showBrowser, onSelect: onToggleBrowser }] : []),
    { label: 'Files', icon: APP_ICONS.Files, active: showFileManager, onSelect: onToggleFileManager },
    { label: 'Preview', icon: APP_ICONS.Preview, active: showPreview, onSelect: onTogglePreview },
    ...(onOpenIdeas ? [{ label: 'Ideas', icon: <IdeasBulbIcon size={14} />, onSelect: onOpenIdeas }] : []),
    ...(onOpenScreenshots ? [{ label: 'Screenshots', icon: APP_ICONS.Screenshots, onSelect: onOpenScreenshots }] : []),
    ...(onOpenProblems ? [{ label: 'Problems', icon: PROBLEMS_ICON, onSelect: onOpenProblems }] : []),
  ];

  const railContent = (
    <div className="pro-sidebar-rail">
      <button className="pro-rail-brand" type="button" onClick={onOpenWorkspaceStart} aria-label="Terminal v4 home" title="Terminal v4">
        <span className="pro-rail-brand-text" aria-hidden="true">V4</span>
      </button>

      <button
        className={`pro-rail-item${isCollapsed ? '' : ' active'}`}
        type="button"
        onClick={onToggle}
        aria-label={isCollapsed ? 'Show threads' : 'Hide threads'}
        aria-expanded={!isCollapsed}
        title={isCollapsed ? 'Show threads' : 'Hide threads'}
      >
        <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round">
          <path d="M4 6h16" />
          <path d="M4 12h16" />
          <path d="M4 18h16" />
        </svg>
      </button>

      <button
        className="pro-rail-item accent"
        type="button"
        onClick={() => (onOpenWorkspaceStart || onCreateSession)?.()}
        aria-label="New thread"
        title="New thread"
      >
        <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round">
          <line x1="12" y1="5" x2="12" y2="19" />
          <line x1="5" y1="12" x2="19" y2="12" />
        </svg>
      </button>

      {onCreateTerminal && <button className="pro-rail-item" type="button" onClick={onCreateTerminal} aria-label="New terminal" title="New terminal">
        <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true"><path d="m4 6 6 6-6 6m9 1h7" /></svg>
      </button>}
      {apps.map(app => <button key={app.label} className={`pro-rail-item${app.active ? ' active' : ''}`} type="button" onClick={app.onSelect}
        aria-label={app.label} title={app.label} {...(app.active === undefined ? {} : { 'aria-pressed': Boolean(app.active) })}>
        {app.icon}
      </button>)}
      {!onOpenIdeas && <button className="pro-rail-item" type="button" aria-label="Ideas" title="Open a project thread to use Ideas"
        onClick={() => {
          if (isCollapsed) onToggle?.();
          setNotice({ message: 'Open a project thread to use Ideas.' });
        }}>
        <IdeasBulbIcon size={14} />
      </button>}
      {workspacePath && <WorkspaceToolsButton iconOnly label="Project tools" aiOptions={aiOptions} onInsertContext={onInsertContext} workspacePath={workspacePath} currentSessionId={currentSessionId} latestAssistantText={latestAssistantText} readLatestAssistantText={readLatestAssistantText} onInsertPrompt={onInsertPrompt} onStartTask={onCreateSession} onSelectSession={onSelectHistorySession || onSelectSession} />}
      <div className="pro-rail-spacer" />

      <button className="pro-rail-item" type="button" onClick={onOpenSettings} aria-label="Settings" title="Settings">
        <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8">
          <circle cx="12" cy="12" r="3" />
          <path d="M19.4 15a1.65 1.65 0 0 0 .33 1.82l.06.06a2 2 0 0 1 0 2.83 2 2 0 0 1-2.83 0l-.06-.06a1.65 1.65 0 0 0-1.82-.33 1.65 1.65 0 0 0-1 1.51V21a2 2 0 0 1-2 2 2 2 0 0 1-2-2v-.09A1.65 1.65 0 0 0 9 19.4a1.65 1.65 0 0 0-1.82.33l-.06.06a2 2 0 0 1-2.83 0 2 2 0 0 1 0-2.83l.06-.06A1.65 1.65 0 0 0 4.68 15a1.65 1.65 0 0 0-1.51-1H3a2 2 0 0 1-2-2 2 2 0 0 1 2-2h.09A1.65 1.65 0 0 0 4.6 9a1.65 1.65 0 0 0-.33-1.82l-.06-.06a2 2 0 0 1 0-2.83 2 2 0 0 1 2.83 0l.06.06A1.65 1.65 0 0 0 9 4.68a1.65 1.65 0 0 0 1-1.51V3a2 2 0 0 1 2-2 2 2 0 0 1 2 2v.09a1.65 1.65 0 0 0 1 1.51 1.65 1.65 0 0 0 1.82-.33l.06-.06a2 2 0 0 1 2.83 0 2 2 0 0 1 0 2.83l-.06.06A1.65 1.65 0 0 0 19.4 9a1.65 1.65 0 0 0 1.51 1H21a2 2 0 0 1 2 2 2 2 0 0 1-2 2h-.09a1.65 1.65 0 0 0-1.51 1z" />
        </svg>
      </button>

      <button className="pro-rail-item" type="button" onClick={logout} aria-label="Logout" title="Logout">
        <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8">
          <path d="M9 21H5a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h4" />
          <polyline points="16 17 21 12 16 7" />
          <line x1="21" y1="12" x2="9" y2="12" />
        </svg>
      </button>
    </div>
  );

  return (
    <aside className={`pro-sidebar threads-sidebar has-fixed-rail${isCollapsed ? ' collapsed' : ''}`} aria-label="Threads">
      <div className="threads-sr-only" aria-live="polite">{moveAnnouncement}</div>
      {groupTarget && allKnownSessionsById.has(groupTarget) && <PinnedGroupDialog
        session={allKnownSessionsById.get(groupTarget)} onClose={() => setGroupTarget(null)} />}
      {relatedFor && relatedSession && <ThreadLineageDialog
        session={relatedSession}
        sessions={allKnownSessions}
        onOpen={onSelectSession}
        onClose={() => {
          restoreThreadFocusRef.current = { sessionId: relatedFor, projectKey: sessionProjectPath(relatedSession) || '__ungrouped__' };
          setRelatedFor(null);
        }}
      />}
      {railContent}
      {!isCollapsed && (<div className="threads-fold"><div className="threads-fold-inner">
        <ThreadNotice notice={notice} onDismiss={dismissNotice} />
        {threadOrder.error && <div className="thread-reorder-notice" role="status">
          <span>{threadOrder.error}</span>
          <button type="button" onClick={threadOrder.clearError}>Dismiss</button>
        </div>}
        <div className="pro-sidebar-panel">
          <div className="pro-sidebar-header">
            <h2 className="pro-sidebar-title">Threads</h2>
            {serverControl && <div className="pro-sidebar-header-actions"><div className="pro-sidebar-server">{serverControl}</div></div>}
          </div>

          <div className="threads-list-region threads-flight-layer" data-thread-flight-layer="">
          <div className="threads-list-body">
          <div className="pro-sidebar-toolbar">
            <div className="pro-sidebar-toolbar-row">
              <div className="pro-sidebar-search">
                <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
                  <circle cx="11" cy="11" r="8" />
                  <path d="m21 21-4.35-4.35" />
                </svg>
                <input
                  ref={searchRef}
                  type="text"
                  maxLength={256}
                  value={searchQuery}
                  onChange={(event) => { setSearchQuery(event.target.value); }}
                  onKeyDown={event => { if (event.key === 'Escape') setSearchQuery(''); }}
                  placeholder="Search threads…"
                  aria-label="Search threads"
                />
                {searchQuery && <button className="pro-sidebar-search-clear" type="button" aria-label="Clear search" title="Clear search" onClick={() => { setSearchQuery(''); searchRef.current?.focus(); }}>
                  <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" aria-hidden="true"><path d="m6 6 12 12M18 6 6 18" /></svg>
                </button>}
              </div>
              <ThreadsProjectFilter projects={visibleProjectGroups} selectedPath={projectFilter} onSelectPath={setProjectFilter}
                onCreateSession={onCreateSession} onCloseProject={onCloseProject} onAddProject={onAddProject} />
            </div>
          </div>

          <ThreadTabs tab={threadTab} onChange={setThreadTab} counts={tabCounts} dueSoon={shelfDueSoon} panelId={threadTabPanelId} />

          <div className="pro-sidebar-tree threads-card-list" aria-label={sessionLoadError ? 'Thread list may be incomplete' : `${visibleSessionCount} ${visibleSessionCount === 1 ? 'thread' : 'threads'}`}>
            {historyNavigationNotice && <div className="threads-history-navigation-notice" role="status">{historyNavigationNotice}</div>}
            {sessionLoadError && <div className="pro-empty-state">Thread list may be incomplete</div>}
            <HistoryNoticeLine />
            {normalizedQuery && <section className="threads-history-results" aria-label="Saved conversation results">
              <div className="pro-section-title">Conversation content</div>
              {historySearch.loading && <div className="pro-empty-state" role="status">Searching saved conversations…</div>}
              {historySearch.error && <div className="pro-empty-state" role="alert">{historySearch.error}</div>}
              {!historySearch.loading && !historySearch.error && historySearch.rows.length === 0 && <div className="pro-empty-state">No saved conversation matches</div>}
              {historySearch.rows.map(row => <button className="threads-history-result" type="button" key={row.sessionId}
                disabled={!onSelectHistoryResult && !onSelectHistorySession && !onSelectSession}
                onClick={() => onSelectHistoryResult ? onSelectHistoryResult(row) : (onSelectHistorySession || onSelectSession)?.(row.sessionId)}>
                <strong>{row.title || 'Untitled conversation'}</strong>
                <span>{row.snippet || 'No saved messages yet.'}</span>
              </button>)}
            </section>}
            {threadTab !== 'active' ? (
              <ShelfTabList id={threadTabPanelId} kind={threadTab} groups={tabShelf} activeSessionId={activeSessionId} searching={Boolean(normalizedQuery || projectFilter)}
                onOpenThread={onSelectSession} onUpdateThreadMetadata={onUpdateThreadMetadata} onUnarchiveSession={onUnarchiveSession} />
            ) : <div id={threadTabPanelId} className="threads-tab-active" role="tabpanel" aria-label="Active threads">
            {!normalizedQuery && !projectFilter && <PinnedThreadGroups sessions={allKnownSessionsById}
              onSelect={onSelectSession} activeId={activeSessionId} />}
            {!showProjectFolders && visiblePinnedSessions.length > 0 && (
              <div className="pro-tree-section threads-pinned">
                <div className="pro-section-title">Pinned</div>
                {visiblePinnedSessions.map(renderCard)}
              </div>
            )}

            <div className="pro-tree-section threads-recent">
              {showProjectFolders ? <>
              {appCards.map(group => (
                <AppCard
                  key={group.key}
                  card={group}
                  expanded={Boolean(normalizedQuery) || !collapsedProjects.has(group.key)}
                  onToggle={() => toggleProjectCollapsed(group.key)}
                  onAdd={group.projectPath && onCreateSession ? () => onCreateSession(group.projectPath) : undefined}
                  onRemove={group.projectPath && onCloseProject && onArchiveSession ? () => { void removeAppCard(group); } : undefined}
                  sessions={group.sessions}
                  onUpdateThreadMetadata={onUpdateThreadMetadata}
                  onNotice={setNotice}
                  toggleRef={node => {
                    if (node) projectTogglesRef.current.set(group.key, node);
                    else projectTogglesRef.current.delete(group.key);
                  }}
                >
                  {group.sessions.length > 0 && <div className="app-card-rows">{group.sessions.map((session, index, list) => renderCard(session, index, list, true))}</div>}
                </AppCard>
              ))}
              </> : mainRecentSessions.map((session, index) => renderCard(session, index, mainRecentSessions))}
              {hasAnyThread && activeCount === 0 && !normalizedQuery && !projectFilter && !sessionLoadError && <div className="pro-empty-state threads-active-empty">
                Nothing active. Start a thread, or bring one back from {tabCounts.later > 0 ? 'Later or Done' : 'Done'}.
              </div>}
              {!hasAnyThread && !sessionLoadError && sessionsLoading && <div className="pro-empty-state" role="status">Loading threads…</div>}
              {!hasAnyThread && !sessionLoadError && !sessionsLoading && (normalizedQuery || projectFilter || !(onOpenWorkspaceStart || onCreateSession)
                ? <div className="pro-empty-state">{normalizedQuery ? 'No matching thread names or projects' : projectFilter ? 'No matching threads' : 'No threads yet'}</div>
                : <div className="pro-empty-state threads-empty-start">
                  <p>No threads yet</p>
                  <button type="button" className="threads-empty-start-button" onClick={() => (onOpenWorkspaceStart || onCreateSession)?.()}>Start a thread</button>
                </div>)}
            </div>

            {shelfListed.length > 0 && (
              <section className="pro-tree-section threads-shelf-listed" aria-label="In Later and Done">
                <div className="pro-section-title">In Later and Done</div>
                {shelfListed.map(session => renderCard(session))}
              </section>
            )}

            {hasAnyShelf && (
              <div className="threads-lifecycle-shelves">
                {workingSessions.length > 0 && (
                  <section className="pro-tree-section threads-shelf threads-working" aria-label="Working threads">
                    <button
                      className="pro-section-title pro-section-disclosure threads-shelf-toggle"
                      type="button"
                      aria-label={`Working (${workingSessions.length})`}
                      aria-expanded={workingExpanded}
                      onClick={() => toggleShelf('working')}
                    >
                      <span className={`threads-project-chevron ${workingExpanded ? 'expanded' : ''}`} aria-hidden="true"><svg width="11" height="11" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2"><path d="m9 6 6 6-6 6" /></svg></span>
                      <span className="threads-shelf-dot threads-shelf-dot-working" aria-hidden="true" />
                      <span className="threads-shelf-label">Working</span>
                      <span className="threads-shelf-count">{workingSessions.length}</span>
                    </button>
                    {!workingExpanded && (
                      <div className="threads-shelf-preview" aria-hidden="true">
                        {workingSessions[0]?.thread?.topic || workingSessions[0]?.title || 'Running in background…'}
                        {workingSessions.length > 1 ? ` +${workingSessions.length - 1}` : ''}
                      </div>
                    )}
                    {workingExpanded && <div className="threads-shelf-list">{workingSessions.map(renderCard)}</div>}
                  </section>
                )}
              </div>
            )}
            </div>}
          </div>
          </div>
          </div>
        </div>
      </div></div>)}
    </aside>
  );
});

export default ThreadsSidebar;
