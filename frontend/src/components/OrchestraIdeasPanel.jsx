import { useEffect, useMemo, useRef, useState } from 'react';
import { buildPlanIdeasPrompt, formatIdeaTime, ideaSizeLabel } from '../utils/orchestraIdeas';
import { projectNameFromPath } from '../utils/projectBadge';
import { IdeasNotesImport } from './IdeasNotesImport';
import './OrchestraIdeasPanel.css';

export function IdeasBulbIcon({ size = 14 }) {
  return (
    <svg width={size} height={size} viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.4" strokeLinecap="round" aria-hidden="true">
      <path d="M8 1.8a4.3 4.3 0 0 0-2.6 7.7c.5.4.8 1 .8 1.6v.4h3.6v-.4c0-.6.3-1.2.8-1.6A4.3 4.3 0 0 0 8 1.8ZM6.4 13.6h3.2" />
    </svg>
  );
}

export function OrchestraIdeasButton({ count = 0, open = false, onClick, compact = false, className = '' }) {
  return (
    <button
      type="button"
      className={`orc-ideas-trigger${open ? ' is-open' : ''}${compact ? ' is-compact' : ''}${className ? ` ${className}` : ''}`}
      aria-pressed={open}
      aria-label={count > 0 ? `Ideas (${count})` : 'Ideas'}
      title="Project ideas pad"
      onClick={onClick}
    >
      <IdeasBulbIcon size={14} />
      <span>Ideas</span>
      {count > 0 && <span className="orc-ideas-trigger-badge">{count}</span>}
    </button>
  );
}

function ModelSelector({ options, selected, open, onToggle, onSelect, disabled }) {
  if (!selected) return null;
  return (
    <div className="orc-ideas-model-wrap">
      <button
        type="button"
        className="orc-ideas-model-btn"
        aria-haspopup="menu"
        aria-expanded={open}
        aria-label={`With ${selected.label}`}
        disabled={disabled}
        onClick={event => { event.stopPropagation(); onToggle(); }}
      >
        <span>With</span>{' '}
        <strong>{selected.label}</strong>
        <svg width="10" height="10" viewBox="0 0 10 10" aria-hidden="true">
          <path d="M2 3.5 5 6.5 8 3.5" fill="none" stroke="currentColor" strokeWidth="1.3" />
        </svg>
      </button>
      {open && options.length > 0 && (
        <div className="orc-ideas-model-menu" role="menu" aria-label="Choose model for breakdown">
          {options.map(option => (
            <button
              key={option.key}
              type="button"
              role="menuitemradio"
              aria-checked={option.key === selected.key}
              className={option.key === selected.key ? 'is-selected' : undefined}
              onClick={event => { event.stopPropagation(); onSelect(option.key); }}
            >
              <span className="orc-ideas-model-name">{option.label}</span>
              {option.badge && <small>{option.badge}</small>}
            </button>
          ))}
        </div>
      )}
    </div>
  );
}

export function OrchestraIdeasPanel({
  open,
  mobile = false,
  workspacePath = '',
  ideas,
  canPlan = true,
  onPlanTasks,
  onClose,
  variant = 'side',
  planTarget = 'orchestra',
}) {
  const toComposer = planTarget === 'composer';
  const plannedMessage = toComposer
    ? 'Added to the composer. Review the plan request and send it when ready.'
    : 'Sent to the orchestrator. Its plan is in the chat.';
  const [tab, setTab] = useState('thoughts');
  const [draft, setDraft] = useState('');
  const [menuOpen, setMenuOpen] = useState(false);
  const [editingTaskId, setEditingTaskId] = useState(null);
  const [editingTitle, setEditingTitle] = useState('');
  const [flashThoughtId, setFlashThoughtId] = useState(null);
  const [plannedNotice, setPlannedNotice] = useState(false);
  const [planning, setPlanning] = useState(false);
  const [planError, setPlanError] = useState('');

  const inputRef = useRef(null);
  const thoughtNodesRef = useRef(new Map());
  const flashTimerRef = useRef(null);

  const projectLabel = useMemo(() => projectNameFromPath(workspacePath) || 'Project', [workspacePath]);
  const thoughtMap = useMemo(
    () => new Map((ideas?.thoughts || []).map(item => [item.id, item])),
    [ideas?.thoughts]
  );

  useEffect(() => {
    if (!open) {
      setMenuOpen(false);
      setEditingTaskId(null);
      return undefined;
    }
    const onKeyDown = (event) => {
      if (event.key === 'Escape') {
        if (menuOpen) setMenuOpen(false);
        else if (editingTaskId) setEditingTaskId(null);
        else onClose?.();
      }
    };
    document.addEventListener('keydown', onKeyDown);
    return () => document.removeEventListener('keydown', onKeyDown);
  }, [editingTaskId, menuOpen, onClose, open]);

  useEffect(() => () => {
    if (flashTimerRef.current) clearTimeout(flashTimerRef.current);
  }, []);

  if (!open || !ideas) return null;

  const {
    thoughts,
    tasks,
    loading,
    error,
    notice,
    dismissNotice,
    unusedCount,
    modelOptions,
    selectedModel,
    setSelectedModelKey,
    breakingDown,
    breakingCount,
    breakdownError,
    addThought,
    deleteThought,
    toggleTask,
    toggleAllReady,
    clearTaskSelection,
    renameTask,
    discardTask,
    answerTask,
    markPlanned,
    breakDownThoughts,
    stopBreakdown,
  } = ideas;

  const asks = tasks.filter(task => task.ask && !task.answer);
  const ready = tasks.filter(task => !task.ask || task.answer);
  const selectedTasks = ready.filter(task => task.selected);
  const allReadySelected = ready.length > 0 && ready.every(task => task.selected);

  const submitThought = () => {
    const trimmed = draft.trim();
    if (!trimmed) return;
    if (addThought(trimmed)) {
      setDraft('');
      setPlannedNotice(false);
      inputRef.current?.focus();
    }
  };

  const handleBreakDown = async () => {
    setMenuOpen(false);
    setPlannedNotice(false);
    setTab('tasks');
    const ok = await breakDownThoughts();
    if (!ok && stateHasNoTasks(tasks)) {
      // Keep the tasks tab open so the user sees any error clearly.
    }
  };

  const jumpToThought = (thoughtId) => {
    if (!thoughtId) return;
    setTab('thoughts');
    setFlashThoughtId(thoughtId);
    if (flashTimerRef.current) clearTimeout(flashTimerRef.current);
    requestAnimationFrame(() => {
      thoughtNodesRef.current.get(thoughtId)?.scrollIntoView?.({ block: 'nearest', behavior: 'smooth' });
    });
    flashTimerRef.current = setTimeout(() => setFlashThoughtId(null), 1500);
  };

  const commitRename = (taskId) => {
    if (editingTitle.trim()) renameTask(taskId, editingTitle);
    setEditingTaskId(null);
    setEditingTitle('');
  };

  const handlePlanSelected = async () => {
    if (!selectedTasks.length || !onPlanTasks || planning) return;
    const prompt = buildPlanIdeasPrompt(selectedTasks);
    if (!prompt) return;
    setPlanning(true);
    setPlanError('');
    try {
      await onPlanTasks(prompt);
      markPlanned(selectedTasks.map(task => task.id));
      setPlannedNotice(true);
      if (mobile) onClose?.();
    } catch (sendError) {
      setPlanError(sendError?.message || (toComposer ? 'Could not add selected ideas to the composer.' : 'Could not send selected ideas to Orchestra.'));
    } finally {
      setPlanning(false);
    }
  };

  const renderTaskCard = (task) => {
    const needsAnswer = Boolean(task.ask && !task.answer);
    const isEditing = editingTaskId === task.id;
    const firstSource = Array.isArray(task.from) && task.from.length > 0 ? thoughtMap.get(task.from[0]) : null;
    const displayBrief = task.answer
      ? (task.brief ? `${task.brief} · ${task.answer}` : task.answer)
      : task.brief;

    return (
      <div key={task.id} className={`orc-ideas-task${!needsAnswer && !task.selected ? ' is-off' : ''}`}>
        {needsAnswer ? (
          <span className="orc-ideas-check-spacer" aria-hidden="true" />
        ) : (
          <input
            type="checkbox"
            checked={Boolean(task.selected)}
            onChange={() => toggleTask(task.id)}
            aria-label={`Include ${task.title}`}
          />
        )}
        <div className="orc-ideas-task-main">
          {isEditing ? (
            <input
              type="text"
              className="orc-ideas-task-edit"
              aria-label="Task title"
              value={editingTitle}
              autoFocus
              onChange={event => setEditingTitle(event.target.value)}
              onBlur={() => commitRename(task.id)}
              onKeyDown={event => {
                if (event.key === 'Enter') {
                  event.preventDefault();
                  commitRename(task.id);
                } else if (event.key === 'Escape') {
                  event.preventDefault();
                  setEditingTaskId(null);
                  setEditingTitle('');
                }
              }}
            />
          ) : (
            <div className="orc-ideas-task-title">{task.title}</div>
          )}
          {displayBrief && <div className="orc-ideas-task-brief">{displayBrief}</div>}
          <div className="orc-ideas-task-tags">
            <span className={`orc-ideas-size is-${task.size || 'm'}`}>{ideaSizeLabel(task.size)}</span>
            {firstSource && (
              <button
                type="button"
                className="orc-ideas-from"
                title="Show the original thought"
                onClick={() => jumpToThought(firstSource.id)}
              >
                from “{firstSource.text.slice(0, 38)}{firstSource.text.length > 38 ? '…' : ''}”
              </button>
            )}
          </div>
          {needsAnswer && (
            <div className="orc-ideas-ask">
              <div className="orc-ideas-ask-q">{task.ask.question}</div>
              <div className="orc-ideas-ask-opts">
                {task.ask.options.map(option => (
                  <button
                    key={option}
                    type="button"
                    className="orc-ideas-opt"
                    onClick={() => answerTask(task.id, option)}
                  >
                    {option}
                  </button>
                ))}
              </div>
            </div>
          )}
        </div>
        <div className="orc-ideas-task-acts">
          <button
            type="button"
            className="orc-ideas-icon-btn"
            aria-label={`Rename ${task.title}`}
            title="Rename"
            onClick={() => {
              setEditingTaskId(task.id);
              setEditingTitle(task.title);
            }}
          >
            ✎
          </button>
          <button
            type="button"
            className="orc-ideas-icon-btn"
            aria-label={`Discard ${task.title}`}
            title="Discard"
            onClick={() => discardTask(task.id)}
          >
            ✕
          </button>
        </div>
      </div>
    );
  };

  return (
    <>
      {mobile && <div className="orc-ideas-scrim" onClick={onClose} aria-hidden="true" />}
      <aside
        className={`orc-ideas-panel${mobile ? ' is-mobile' : variant === 'overlay' ? ' is-overlay' : ''}`}
        aria-label="Project ideas"
        onClick={() => { if (menuOpen) setMenuOpen(false); }}
      >
        {mobile && <div className="orc-ideas-grab" aria-hidden="true" />}
        <div className="orc-ideas-head">
          <strong>Ideas</strong>
          <span className="orc-ideas-proj" title={workspacePath}>{projectLabel}</span>
          <button type="button" className="orc-ideas-icon-btn" onClick={onClose} aria-label="Close ideas">✕</button>
        </div>

        <div className="orc-ideas-tabs" role="tablist" aria-label="Ideas sections">
          <button
            type="button"
            role="tab"
            aria-selected={tab === 'thoughts'}
            className={tab === 'thoughts' ? 'is-selected' : undefined}
            onClick={() => { setTab('thoughts'); setMenuOpen(false); }}
          >
            Thoughts
            {thoughts.length > 0 && <span className="orc-ideas-tab-count">{thoughts.length}</span>}
          </button>
          <button
            type="button"
            role="tab"
            aria-selected={tab === 'tasks'}
            className={tab === 'tasks' ? 'is-selected' : undefined}
            onClick={() => { setTab('tasks'); setMenuOpen(false); }}
          >
            Potential tasks
            {(breakingDown || tasks.length > 0) && (
              <span className="orc-ideas-tab-count">{breakingDown ? '…' : tasks.length}</span>
            )}
          </button>
        </div>

        {notice && (
          <div className="orc-ideas-alert orc-ideas-notice" role="alert">
            <span>{notice}</span>
            {dismissNotice && (
              <button type="button" className="orc-ideas-notice-dismiss" aria-label="Dismiss notice" onClick={dismissNotice}>×</button>
            )}
          </div>
        )}
        {error && <div className="orc-ideas-alert" role="alert">{error}</div>}
        {breakdownError && tab === 'tasks' && <div className="orc-ideas-alert" role="alert">{breakdownError}</div>}
        {planError && tab === 'tasks' && <div className="orc-ideas-alert" role="alert">{planError}</div>}

        <div className="orc-ideas-body">
          {tab === 'thoughts' ? (
            <>
              <div className="orc-ideas-jot">
                <textarea
                  ref={inputRef}
                  rows={2}
                  value={draft}
                  placeholder="Jot a thought… messy is fine"
                  aria-label="Jot a thought"
                  onChange={event => setDraft(event.target.value)}
                  onKeyDown={event => {
                    if (event.key === 'Enter' && !event.shiftKey) {
                      event.preventDefault();
                      submitThought();
                    }
                  }}
                />
                <div className="orc-ideas-jot-row">
                  <span>Enter to add · Shift+Enter for a new line</span>
                  <button
                    type="button"
                    className="orc-ideas-add-btn"
                    disabled={!draft.trim()}
                    onClick={submitThought}
                  >
                    Add
                  </button>
                </div>
              </div>

              {ideas.importThoughts && <IdeasNotesImport ideas={ideas} projectLabel={projectLabel} />}

              {loading && !thoughts.length ? (
                <div className="orc-ideas-empty">Loading project ideas…</div>
              ) : thoughts.length === 0 ? (
                <div className="orc-ideas-empty">
                  <strong>Nothing jotted yet</strong>
                  Drop thoughts here as they come. When you are ready, the AI turns them into tasks you can plan.
                </div>
              ) : (
                <div className="orc-ideas-thought-list">
                  {[...thoughts].reverse().map(thought => (
                    <div
                      key={thought.id}
                      ref={node => {
                        if (node) thoughtNodesRef.current.set(thought.id, node);
                        else thoughtNodesRef.current.delete(thought.id);
                      }}
                      className={`orc-ideas-thought${thought.used ? ' is-used' : ''}${flashThoughtId === thought.id ? ' is-flash' : ''}`}
                    >
                      <span className="orc-ideas-dot" aria-hidden="true" />
                      <div className="orc-ideas-thought-copy">
                        <div className="orc-ideas-thought-text">{thought.text}</div>
                        <div className="orc-ideas-thought-meta">
                          {formatIdeaTime(thought.createdAt)}
                          {thought.used && <> · <span className="orc-ideas-used-tag">turned into tasks</span></>}
                        </div>
                      </div>
                      <button
                        type="button"
                        className="orc-ideas-icon-btn orc-ideas-thought-del"
                        aria-label={`Delete thought: ${thought.text.slice(0, 40)}`}
                        title="Delete thought"
                        onClick={() => deleteThought(thought.id)}
                      >
                        ✕
                      </button>
                    </div>
                  ))}
                </div>
              )}
            </>
          ) : breakingDown ? (
            <>
              <div className="orc-ideas-busy" role="status">
                <span className="orc-ideas-spin" aria-hidden="true" />
                <span>
                  {selectedModel?.label || 'Model'} is reading {breakingCount} {breakingCount === 1 ? 'thought' : 'thoughts'} and the project…
                </span>
              </div>
              <div className="orc-ideas-skel" aria-hidden="true" />
              <div className="orc-ideas-skel" aria-hidden="true" />
              <div className="orc-ideas-skel" aria-hidden="true" />
              <div className="orc-ideas-skel" aria-hidden="true" />
            </>
          ) : tasks.length === 0 ? (
            <div className="orc-ideas-empty">
              <strong>No potential tasks</strong>
              {plannedNotice
                ? plannedMessage
                : 'Break your thoughts down to see them here.'}
            </div>
          ) : (
            <>
              {asks.length > 0 && (
                <>
                  <div className="orc-ideas-sec">
                    <span>Needs a quick answer</span>
                  </div>
                  {asks.map(renderTaskCard)}
                </>
              )}
              {ready.length > 0 && (
                <>
                  <div className="orc-ideas-sec">
                    <span>Ready · {ready.length}</span>
                    <button type="button" onClick={toggleAllReady}>
                      {allReadySelected ? 'Clear all' : 'Select all'}
                    </button>
                  </div>
                  {ready.map(renderTaskCard)}
                </>
              )}
            </>
          )}
        </div>

        <div className="orc-ideas-foot">
          {tab === 'thoughts' ? (
            <>
              <div className="orc-ideas-foot-line">
                <ModelSelector
                  options={modelOptions}
                  selected={selectedModel}
                  open={menuOpen}
                  disabled={breakingDown}
                  onToggle={() => setMenuOpen(value => !value)}
                  onSelect={key => { setSelectedModelKey(key); setMenuOpen(false); }}
                />
                <span className="orc-ideas-grow" />
                <button
                  type="button"
                  className="orc-ideas-btn is-primary"
                  disabled={!unusedCount || breakingDown || !canPlan}
                  onClick={handleBreakDown}
                >
                  {breakingDown ? 'Breaking down…' : `Break into tasks${unusedCount ? ` · ${unusedCount}` : ''}`}
                </button>
              </div>
              <div className="orc-ideas-note">Only new thoughts are sent. Nothing runs until you plan it.</div>
            </>
          ) : breakingDown ? (
            <div className="orc-ideas-foot-line">
              <span className="orc-ideas-note orc-ideas-grow">You can keep jotting while it works.</span>
              <button type="button" className="orc-ideas-btn" onClick={stopBreakdown}>Stop</button>
            </div>
          ) : plannedNotice && tasks.length === 0 ? (
            <div className="orc-ideas-foot-line">
              <span className="orc-ideas-note orc-ideas-grow">{plannedMessage}</span>
              <button type="button" className="orc-ideas-btn" onClick={() => { setPlannedNotice(false); setTab('thoughts'); }}>
                Back to thoughts
              </button>
            </div>
          ) : (
            <div className="orc-ideas-foot-line">
              <ModelSelector
                options={modelOptions}
                selected={selectedModel}
                open={menuOpen}
                disabled={planning}
                onToggle={() => setMenuOpen(value => !value)}
                onSelect={key => { setSelectedModelKey(key); setMenuOpen(false); }}
              />
              <span className="orc-ideas-grow" />
              <button
                type="button"
                className="orc-ideas-btn"
                disabled={!selectedTasks.length || planning}
                onClick={clearTaskSelection}
              >
                Keep for later
              </button>
              <button
                type="button"
                className="orc-ideas-btn is-primary"
                disabled={!selectedTasks.length || !canPlan || planning}
                onClick={handlePlanSelected}
              >
                {toComposer
                  ? (planning ? 'Adding…' : `Add ${selectedTasks.length || ''} to composer`.replace('  ', ' '))
                  : (planning ? 'Sending…' : `Plan ${selectedTasks.length || ''} selected`.replace('  ', ' '))}
              </button>
            </div>
          )}
        </div>
      </aside>
    </>
  );
}

function stateHasNoTasks(tasks) {
  return !Array.isArray(tasks) || tasks.length === 0;
}
