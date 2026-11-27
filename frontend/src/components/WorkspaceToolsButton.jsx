import { CollaborationPanel } from './CollaborationPanel';
import { SessionReplayPanel } from './SessionReplayPanel';
import { WorkspaceRewindPanel } from './WorkspaceRewindPanel';
import { useEffect, useId, useLayoutEffect, useRef, useState } from 'react';
import { useMobileDetect } from '../hooks/useMobileDetect';
import { useViewportMetrics } from '../hooks/useViewportHeight';
import { createPortal } from 'react-dom';
import { SessionHistorySearch } from './SessionHistorySearch';
import { LazyPanel } from './LazyPanel';
import { lazyWithChunkRecovery } from '../utils/lazyWithChunkRecovery';
import { WorkspaceProposalsPanel } from './WorkspaceProposalsPanel';
import { WorkspaceSkillsPanel } from './WorkspaceSkillsPanel';
import { WorkspaceProfileEditor } from './WorkspaceProfileButton';
import { NEW_TAB_AI_OPTIONS } from '../utils/aiProviders';
import { closeWorkspaceToolsPanel, hasWorkspaceToolsHost, openWorkspaceToolsPanel } from '../utils/workspaceToolsPanel';
import './WorkspaceToolsButton.css';

const WorkspaceGitPanel = lazyWithChunkRecovery(() => import('./WorkspaceGitPanel'), 'WorkspaceGitPanel', (module) => module.WorkspaceGitPanel);
const WorkspaceTasksPanel = lazyWithChunkRecovery(() => import('./WorkspaceTasksPanel'), 'WorkspaceTasksPanel', (module) => module.WorkspaceTasksPanel);
const EmbeddedFileManager = lazyWithChunkRecovery(() => import('./FileManager'), 'FileManager', (module) => module.FileManager);

const tabs = [['git', 'Git & worktrees'], ['history', 'History'], ['tasks', 'Tasks & schedules'], ['memory', 'Memory'], ['share', 'Share']];
const groups = [
  { label: 'Code & history', ids: ['git', 'history'] },
  { label: 'Plan & share', ids: ['tasks', 'memory', 'share'] },
];
const descriptions = {
  git: 'Changes, worktrees and checkpoints',
  files: 'Browse, search, send and receive files',
  history: 'Saved conversations and session replays',
  tasks: 'Manage tasks and schedules',
  memory: 'Knowledge, suggestions and skills',
  share: 'Share a conversation or a live terminal',
};
const TOOL_SECTIONS = {
  git: [['changes', 'Git'], ['rewind', 'Restore']],
  history: [['conversations', 'Conversations'], ['replays', 'Replays']],
  memory: [['knowledge', 'Knowledge'], ['learning', 'Suggestions'], ['skills', 'Installed skills']],
};
const DEFAULT_SECTIONS = Object.fromEntries(Object.entries(TOOL_SECTIONS).map(([id, list]) => [id, list[0][0]]));
// Tool ids from before the tabs were merged still open the matching tab and section.
const TOOL_ALIASES = {
  rewind: ['git', 'rewind'],
  replays: ['history', 'replays'],
  knowledge: ['memory', 'knowledge'],
  learning: ['memory', 'learning'],
  skills: ['memory', 'skills'],
  collaboration: ['share', null],
  transfers: ['files', null],
};

function resolveTool(id) {
  if (TOOL_ALIASES[id]) return { tool: TOOL_ALIASES[id][0], section: TOOL_ALIASES[id][1] };
  if (id === 'files' || tabs.some(([tabId]) => tabId === id)) return { tool: id, section: null };
  return null;
}

function sectionsFor(initialTool) {
  const resolved = resolveTool(initialTool);
  return resolved?.section ? { ...DEFAULT_SECTIONS, [resolved.tool]: resolved.section } : DEFAULT_SECTIONS;
}

const INSPECTOR_SECTIONS = [
  ['changes', 'Changes'],
  ['files', 'Files'],
  ['project', 'Project'],
];

const PROJECT_TOOLS = [
  ['memory', 'Memory'],
  ['tasks', 'Tasks'],
  ['history', 'History'],
  ['share', 'Share'],
];

const PROJECT_TOOL_IDS = new Set(PROJECT_TOOLS.map(([id]) => id));

function resolveInspectorState(initialTool) {
  const tool = resolveTool(initialTool)?.tool;
  if (tool === 'files') return { section: 'files', projectTool: 'memory', activeTool: 'files' };
  if (initialTool === 'project') return { section: 'project', projectTool: 'memory', activeTool: 'memory' };
  if (PROJECT_TOOL_IDS.has(tool)) return { section: 'project', projectTool: tool, activeTool: tool };
  return { section: 'changes', projectTool: 'memory', activeTool: 'git' };
}

function ToolSections({ toolId, active, onSelect, children }) {
  const list = TOOL_SECTIONS[toolId];
  const [visited, setVisited] = useState([active]);
  useEffect(() => { setVisited(current => current.includes(active) ? current : [...current, active]); }, [active]);
  const label = tabs.find(([id]) => id === toolId)?.[1] || toolId;
  return <div className="workspace-tools-sections">
    <div className="workspace-tools-section-switch" role="group" aria-label={`${label} sections`}>
      {list.map(([id, sectionLabel]) => <button key={id} type="button" aria-pressed={active === id} onClick={() => onSelect(id)}>{sectionLabel}</button>)}
    </div>
    {list.filter(([id]) => visited.includes(id)).map(([id]) => <div key={id} className="workspace-tools-section-body" hidden={active !== id}>{children(id)}</div>)}
  </div>;
}

function InspectorIcon({ name }) {
  const paths = {
    changes: <><circle cx="6" cy="5" r="2" /><circle cx="18" cy="5" r="2" /><circle cx="6" cy="19" r="2" /><path d="M6 7v10M18 7a8 8 0 0 1-8 8H6" /></>,
    files: <path d="M3 7V5h6l2 2h10v13H3Z" />,
    project: <path d="M4 4h6v6H4zM14 4h6v6h-6zM4 14h6v6H4zM14 14h6v6h-6z" />,
    browser: <><circle cx="12" cy="12" r="9" /><path d="M3 12h18M12 3a14 14 0 0 1 0 18M12 3a14 14 0 0 0 0 18" /></>,
    close: <path d="m6 6 12 12M6 18 18 6" />,
  };
  return (
    <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      {paths[name]}
    </svg>
  );
}

function renderToolBody(id, { workspacePath, currentSessionId, latestAssistantText, onStartTask, onSelectSession, onInsertPrompt, onInsertContext, onNavigateTerminal, projectTarget, aiOptions, turnRange, requestKey, sections = DEFAULT_SECTIONS, onSelectSection }, navigate, onClose) {
  const insertContext = onInsertContext || onInsertPrompt;
  const insertPrompt = onInsertPrompt ? prompt => navigate(onInsertPrompt, prompt) : undefined;
  const selectSession = onSelectSession ? sessionId => navigate(onSelectSession, sessionId) : undefined;
  const withSections = render => <ToolSections toolId={id} active={sections[id]} onSelect={section => onSelectSection?.(id, section)}>{render}</ToolSections>;
  return <>
    {id === 'git' && withSections(section => <>
      {section === 'changes' && <LazyPanel name="Git tools">
        <WorkspaceGitPanel key={turnRange ? requestKey : undefined} workspacePath={workspacePath} turnRange={turnRange}
          onStartTask={onStartTask ? path => navigate(onStartTask, path) : undefined} />
      </LazyPanel>}
      {section === 'rewind' && <WorkspaceRewindPanel workspacePath={workspacePath} onSelectSession={selectSession} />}
    </>)}
    {id === 'files' && <LazyPanel name="Files"><EmbeddedFileManager key={workspacePath} embedded isOpen initialPath={workspacePath} workspacePath={workspacePath} sessionId={currentSessionId || null} projectTarget={projectTarget || null} onNavigateTerminal={onNavigateTerminal} /></LazyPanel>}
    {id === 'history' && withSections(section => <>
      {section === 'conversations' && <SessionHistorySearch workspacePath={workspacePath} onInsertPrompt={insertPrompt} onSelectSession={selectSession} />}
      {section === 'replays' && <SessionReplayPanel workspacePath={workspacePath} sessionId={currentSessionId} />}
    </>)}
    {id === 'tasks' && <LazyPanel name="Tasks"><WorkspaceTasksPanel workspacePath={workspacePath} currentSessionId={currentSessionId} latestAssistantText={latestAssistantText} onInsertPrompt={insertPrompt} /></LazyPanel>}
    {id === 'memory' && withSections(section => <>
      {section === 'knowledge' && <WorkspaceProfileEditor embedded key={workspacePath} workspacePath={workspacePath} aiOptions={aiOptions || NEW_TAB_AI_OPTIONS}
        onInsertContext={insertContext ? context => navigate(insertContext, context) : undefined} onClose={onClose} />}
      {section === 'learning' && <WorkspaceProposalsPanel workspacePath={workspacePath} latestAssistantText={latestAssistantText} onRequestSuggestions={insertPrompt} />}
      {section === 'skills' && <WorkspaceSkillsPanel workspacePath={workspacePath} onInsertContext={insertPrompt} />}
    </>)}
    {id === 'share' && <CollaborationPanel workspacePath={workspacePath} sessionId={currentSessionId} onInsertPrompt={insertPrompt} />}
  </>;
}

function WorkspaceToolsDialog({ workspacePath, currentSessionId, latestAssistantText, initialTool, onStartTask, onSelectSession, onInsertPrompt, onInsertContext, aiOptions, onClose }) {
  const resolvedInitial = resolveTool(initialTool)?.tool;
  const hasInitialTool = tabs.some(([id]) => id === resolvedInitial);
  const startingTool = hasInitialTool ? resolvedInitial : 'git';
  const [tab, setTab] = useState(startingTool);
  const [sections, setSections] = useState(() => sectionsFor(initialTool));
  const [navigationError, setNavigationError] = useState('');
  const [showTool, setShowTool] = useState(hasInitialTool);
  const isMobile = useMobileDetect();
  const [visited, setVisited] = useState(() => isMobile && !hasInitialTool ? [] : [startingTool]);
  const viewport = useViewportMetrics();
  const mounted = useRef(false);
  const dialogRef = useRef(null);
  const titleId = useId();
  const backRef = useRef(null);
  useEffect(() => {
    mounted.current = true;
    const root = document.getElementById('root');
    const previousInert = root?.inert;
    if (root) root.inert = true;
    if (isMobile && showTool) backRef.current?.focus({ preventScroll: true });
    else if (isMobile) document.getElementById(titleId + '-tab-' + tab)?.focus({ preventScroll: true });
    else dialogRef.current?.focus();
    return () => { mounted.current = false; if (root) root.inert = previousInert; };
  }, []);
  useLayoutEffect(() => {
    if (!isMobile) return;
    if (showTool) backRef.current?.focus({ preventScroll: true });
    else document.getElementById(titleId + '-tab-' + tab)?.focus({ preventScroll: true });
  }, [showTool, isMobile, tab, titleId]);
  useEffect(() => {
    if (!isMobile) setVisited(current => current.includes(tab) ? current : [...current, tab]);
  }, [isMobile, tab]);
  function selectTool(id) {
    setTab(id);
    setVisited(current => current.includes(id) ? current : [...current, id]);
    setShowTool(true);
    setNavigationError('');
  }
  function handleKeyDown(event) {
    if (event.isComposing || event.keyCode === 229) return;
    if (event.target.closest('[role="dialog"]') !== event.currentTarget) return;
    if (event.key === 'Escape') { event.preventDefault(); event.stopPropagation(); if (isMobile && showTool) setShowTool(false); else onClose(); }
    if (event.key !== 'Tab') return;
    const fields = [...dialogRef.current.querySelectorAll('*')].filter(element => {
      const focusable = element.matches('button, input, textarea, select, summary, a[href], [tabindex]');
      const collapsed = element.closest('details:not([open])');
      return focusable && element.tabIndex >= 0 && !element.matches(':disabled, input[type="hidden"]')
        && !element.closest('[hidden]') && (!collapsed || collapsed.querySelector(':scope > summary') === element);
    });
    if (!fields?.length) return;
    const first = fields[0];
    const last = fields[fields.length - 1];
    if (event.shiftKey && (document.activeElement === first || document.activeElement === dialogRef.current)) {
      event.preventDefault(); last.focus();
    } else if (!event.shiftKey && document.activeElement === last) {
      event.preventDefault(); first.focus();
    }
  }
  function navigate(callback, value) {
    setNavigationError('');
    try {
      const result = callback?.(value);
      if (result?.then) {
        result.then(() => { if (mounted.current) onClose(); }).catch(error => {
          if (mounted.current) setNavigationError(error?.message || 'Unable to open workspace');
        });
      } else onClose();
    } catch (error) {
      setNavigationError(error?.message || 'Unable to open workspace');
    }
  }
  return createPortal(<div className="modal-overlay workspace-tools-overlay" style={{ top: viewport.offsetTop, left: viewport.offsetLeft, width: viewport.width, height: viewport.height, right: 'auto', bottom: 'auto' }} onClick={event => {
    event.stopPropagation();
    if (event.target === event.currentTarget) onClose();
  }}>
    <section className="workspace-tools-dialog" role="dialog" aria-modal="true" aria-labelledby={titleId} tabIndex={-1} ref={dialogRef} onKeyDown={handleKeyDown}>
      <header><div>{isMobile && showTool && <button ref={backRef} type="button" className="workspace-tools-back" onClick={() => setShowTool(false)}><span aria-hidden="true">‹</span> All tools</button>}<h2 id={titleId}>{isMobile && showTool ? tabs.find(([id]) => id === tab)?.[1] : 'Project tools'}</h2><p title={workspacePath}>{workspacePath}</p></div>
        <button type="button" aria-label="Close workspace tools" onClick={onClose}>&times;</button></header>
      <div className="workspace-tools-body">
      <nav role="tablist" aria-label="Workspace tools" aria-orientation="vertical" className="workspace-tools-tabs" hidden={isMobile && showTool}>
        {groups.map(group => <div className="workspace-tools-group" key={group.label}><h3>{group.label}</h3>{group.ids.map(id => {
          const index = tabs.findIndex(([tabId]) => tabId === id);
          const label = tabs[index][1];
          return <button key={id} type="button" role="tab" id={titleId + '-tab-' + id} aria-label={label}
          aria-controls={titleId + '-panel-' + id} aria-selected={tab === id} tabIndex={tab === id ? 0 : -1}
          onClick={event => { event.currentTarget.focus({ preventScroll: true }); selectTool(id); }} onKeyDown={event => {
            if (!['ArrowLeft', 'ArrowRight', 'ArrowDown', 'ArrowUp', 'Home', 'End'].includes(event.key)) return;
            event.preventDefault();
            const next = event.key === 'Home' ? 0 : event.key === 'End' ? tabs.length - 1 : (index + (['ArrowRight', 'ArrowDown'].includes(event.key) ? 1 : -1) + tabs.length) % tabs.length;
            setTab(tabs[next][0]);
            document.getElementById(titleId + '-tab-' + tabs[next][0])?.focus();
          }}><span><span>{label}</span><small>{descriptions[id]}</small></span><span className="workspace-tools-chevron" aria-hidden="true">›</span></button>;
        })}</div>)}
      </nav>
      <div className="workspace-tools-content" hidden={isMobile && !showTool}>
        {navigationError && <p role="alert">{navigationError}</p>}
        {tabs.map(([id]) => <div key={id} role="tabpanel" id={titleId + '-panel-' + id} aria-labelledby={titleId + '-tab-' + id} tabIndex={0} hidden={tab !== id}>
          {visited.includes(id) && <>
            {renderToolBody(id, { workspacePath, currentSessionId, latestAssistantText, onStartTask, onSelectSession, onInsertPrompt, onInsertContext, aiOptions,
              sections, onSelectSection: (toolId, section) => setSections(current => ({ ...current, [toolId]: section })) }, navigate, onClose)}
          </>}
        </div>)}
      </div>
      </div>
    </section>
  </div>, document.body);
}

export function WorkspaceToolsPanel({ request, onClose = closeWorkspaceToolsPanel }) {
  const { workspacePath, currentSessionId, onStartTask, onSelectSession, onInsertPrompt, onNavigateTerminal, onOpenBrowser, projectTarget } = request;
  const initial = resolveInspectorState(request.initialTool);
  const [section, setSection] = useState(initial.section);
  const [projectTool, setProjectTool] = useState(initial.projectTool);
  const [sections, setSections] = useState(() => sectionsFor(request.initialTool));
  const [visited, setVisited] = useState([initial.activeTool]);
  const [navigationError, setNavigationError] = useState('');
  const latestAssistantText = request.readLatestAssistantText?.() ?? request.latestAssistantText;
  const titleId = useId();

  useEffect(() => {
    const resolved = resolveInspectorState(request.initialTool);
    setSection(resolved.section);
    if (resolved.section === 'project') setProjectTool(resolved.projectTool);
    const deepLinked = resolveTool(request.initialTool);
    if (deepLinked?.section) setSections(current => ({ ...current, [deepLinked.tool]: deepLinked.section }));
    setVisited(current => current.includes(resolved.activeTool) ? current : [...current, resolved.activeTool]);
    setNavigationError('');
  }, [request.key, request.initialTool]);

  const activeTool = section === 'changes' ? 'git' : section === 'files' ? 'files' : projectTool;
  const folderName = (workspacePath || '').split(/[\\/]/).filter(Boolean).pop() || 'Workspace';

  function selectSection(nextSection) {
    setSection(nextSection);
    const nextTool = nextSection === 'changes' ? 'git' : nextSection === 'files' ? 'files' : projectTool;
    setVisited(current => current.includes(nextTool) ? current : [...current, nextTool]);
    setNavigationError('');
  }

  function selectProjectTool(toolId) {
    setSection('project');
    setProjectTool(toolId);
    setVisited(current => current.includes(toolId) ? current : [...current, toolId]);
    setNavigationError('');
  }

  function handleHorizontalTabKey(event, list, currentIndex, onSelect, idPrefix) {
    if (!['ArrowLeft', 'ArrowRight', 'Home', 'End'].includes(event.key)) return;
    event.preventDefault();
    const next = event.key === 'Home' ? 0 : event.key === 'End' ? list.length - 1 : (currentIndex + (event.key === 'ArrowRight' ? 1 : -1) + list.length) % list.length;
    const nextId = list[next][0];
    onSelect(nextId);
    document.getElementById(`${idPrefix}${nextId}`)?.focus();
  }

  function navigate(callback, value) {
    setNavigationError('');
    try {
      const result = callback?.(value);
      if (result?.then) result.then(onClose).catch(error => setNavigationError(error?.message || 'Unable to open workspace'));
      else onClose();
    } catch (error) { setNavigationError(error?.message || 'Unable to open workspace'); }
  }

  return (
    <section
      className="workspace-tools-panel"
      aria-labelledby={titleId}
      onKeyDown={event => {
        if (event.isComposing || event.keyCode === 229) return;
        if (event.key === 'Escape' && !event.defaultPrevented) { event.preventDefault(); onClose(); }
      }}
    >
      <header className="workspace-tools-panel-header">
        <div className="workspace-tools-panel-heading">
          <h2 id={titleId}>Inspector</h2>
          <span className="workspace-tools-panel-path" title={workspacePath}>{folderName}</span>
        </div>
        <button type="button" className="workspace-tools-panel-close" aria-label="Close tools" title="Close inspector" onClick={onClose}>
          <InspectorIcon name="close" />
        </button>
      </header>

      <div className="workspace-tools-inspector-bar">
        <nav className="workspace-tools-segmented" role="tablist" aria-label="Inspector sections">
          {INSPECTOR_SECTIONS.map(([id, label], idx) => {
            const controlsId = id === 'changes' ? `${titleId}-panel-git` : id === 'files' ? `${titleId}-panel-files` : `${titleId}-panel-${projectTool}`;
            return (
              <button
                key={id}
                type="button"
                role="tab"
                id={`${titleId}-section-${id}`}
                aria-selected={section === id}
                aria-controls={controlsId}
                tabIndex={section === id ? 0 : -1}
                onClick={() => selectSection(id)}
                onKeyDown={event => handleHorizontalTabKey(event, INSPECTOR_SECTIONS, idx, selectSection, `${titleId}-section-`)}
              >
                <InspectorIcon name={id} />
                <span>{label}</span>
              </button>
            );
          })}
        </nav>
        {onOpenBrowser && (
          <button
            type="button"
            className="workspace-tools-browser-btn"
            aria-label="Open Browser"
            title="Switch to Browser panel"
            onClick={() => onOpenBrowser()}
          >
            <InspectorIcon name="browser" />
            <span>Browser</span>
          </button>
        )}
      </div>

      {section === 'project' && (
        <nav className="workspace-tools-subpills" role="tablist" aria-label="Project tools">
          {PROJECT_TOOLS.map(([id, label], idx) => (
            <button
              key={id}
              type="button"
              role="tab"
              id={`${titleId}-subtab-${id}`}
              aria-selected={projectTool === id}
              aria-controls={`${titleId}-panel-${id}`}
              tabIndex={projectTool === id ? 0 : -1}
              title={descriptions[id]}
              onClick={() => selectProjectTool(id)}
              onKeyDown={event => handleHorizontalTabKey(event, PROJECT_TOOLS, idx, selectProjectTool, `${titleId}-subtab-`)}
            >
              {label}
            </button>
          ))}
        </nav>
      )}

      <div className={`workspace-tools-panel-body${activeTool === 'files' ? ' is-flush' : ''}`}>
        {navigationError && <p className="workspace-tools-panel-error" role="alert">{navigationError}</p>}
        {visited.map(id => {
          const labelledBy = id === 'git' ? `${titleId}-section-changes` : id === 'files' ? `${titleId}-section-files` : `${titleId}-subtab-${id}`;
          return (
            <div
              key={id}
              role="tabpanel"
              id={`${titleId}-panel-${id}`}
              aria-labelledby={labelledBy}
              className={`workspace-tools-panel-tabpanel${id === 'files' ? ' workspace-tools-panel-tabpanel-files' : ''}`}
              hidden={activeTool !== id}
            >
              {renderToolBody(id, {
                workspacePath,
                currentSessionId,
                latestAssistantText,
                onStartTask,
                onSelectSession,
                onInsertPrompt,
                onInsertContext: request.onInsertContext,
                onNavigateTerminal,
                projectTarget,
                aiOptions: request.aiOptions,
                turnRange: request.turnRange,
                requestKey: request.key,
                sections,
                onSelectSection: (toolId, nextSection) => setSections(current => ({ ...current, [toolId]: nextSection })),
              }, navigate, onClose)}
            </div>
          );
        })}
      </div>
    </section>
  );
}

export function WorkspaceToolsButton(props) {
  const isMobile = useMobileDetect();
  const [open, setOpen] = useState(false);
  const triggerRef = useRef(null);
  const wasOpen = useRef(false);
  const accessibleLabel = props.ariaLabel || props.label || 'Workspace tools';
  useEffect(() => { if (!open && wasOpen.current) triggerRef.current?.focus({ preventScroll: true }); wasOpen.current = open; }, [open]);
  function close() { setOpen(false); }
  return <>
    <button className={`workspace-tools-button${props.iconOnly ? ' workspace-tools-button-icon-only' : ''}`} type="button" ref={triggerRef} aria-label={accessibleLabel}
      aria-haspopup="dialog" aria-expanded={open} title={accessibleLabel}
      disabled={!props.workspacePath} onClick={() => {
        if (!isMobile && hasWorkspaceToolsHost()) openWorkspaceToolsPanel({ ...props, latestAssistantText: props.readLatestAssistantText?.() ?? props.latestAssistantText });
        else setOpen(true);
      }}>
      {props.icon || (props.iconOnly && <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
        {props.initialTool === 'git'
          ? <><circle cx="6" cy="5" r="2" /><circle cx="18" cy="5" r="2" /><circle cx="6" cy="19" r="2" /><path d="M6 7v10M18 7a8 8 0 0 1-8 8H6" /></>
          : props.initialTool === 'files'
            ? <path d="M3 7V5h6l2 2h10v13H3Z" />
            : <path d="M4 4h6v6H4zM14 4h6v6h-6zM4 14h6v6H4zM14 14h6v6h-6z" />}
      </svg>)}
      {!props.iconOnly && (props.label || 'Tools')}
    </button>
    {open && <WorkspaceToolsDialog key={props.workspacePath} {...props} latestAssistantText={props.readLatestAssistantText?.() ?? props.latestAssistantText} onClose={close} />}
  </>;
}
