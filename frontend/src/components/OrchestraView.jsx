import { Fragment, createContext, memo, useCallback, useContext, useEffect, useId, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { LightweightMarkdown } from './LightweightMarkdown';
import { OrchestraMark } from './OrchestraMark';
import { orchestraAnswerText } from '../utils/orchestraCards';
import { PLAN_ACCEPTED_TEXT, PLAN_CHANGE_PREFIX, RESULT_REVISE_PREFIX, planTasks, withPlanEdits } from '../utils/orchestraGraph';
import { TEAM_START_TEXT, addBuilderFor, inThreadBuilderLimit, isTeamResultsText, memberFor, normalizeTeam, pinAgents, reassignAgents, sameTeam } from '../utils/orchestraTeam';
import { RUN_MODES, canvasDocks, progressSummary, runModeFlags, taskCounts, waveLayout } from '../utils/orchestraBoard';
import { modelAppearance, taskSegments } from '../utils/orchestraAppearance';
import { buildResultTiles, canRetryTask, mergedTotals, reviewSummary } from '../utils/orchestraResults';
import { useConversationScroll } from '../hooks/useConversationScroll';
import { useOpenAtPlan } from '../hooks/useOpenAtPlan';
import { useThreadLinkCopy } from '../hooks/useThreadLinkCopy';
import { getActiveEnvironment } from '../utils/remoteEnvironments';
import { OrchestraProjectMap } from './OrchestraProjectMap';
import { EIGHT_BUILDERS_API_LEVEL, LOOK_ONLY_API_LEVEL, ORCHESTRA_REVISIONS_API_LEVEL, useServerSupports } from '../utils/serverCapabilities';
import { AgentQuestionCard } from './AgentQuestionCard';
import { OrchestraResultsWall } from './OrchestraResultsWall';
import { TEST_PLAN_PREFIX } from '../utils/orchestraTeam';
import { teamModelOptions } from './OrchestraTeamPicker';
import { PrivateOutputReview } from './PrivateOutputReview';
import { UncertainApprovalReview } from './UncertainApprovalReview';
import './OrchestraView.css';

const TASK_STATUS = { ask: 'Needs your OK', running: 'Working', done: 'Done', failed: 'Failed' };
const CARD_SUMMARY = {
  questions: card => (card.questions.length === 1 ? 'Asked a question' : `Asked ${card.questions.length} questions`),
  plan: card => `Proposed a plan · ${card.tasks.length} ${card.tasks.length === 1 ? 'task' : 'tasks'}`,
  done: card => card.summary,
};

function firstLine(text) {
  return String(text || '').replace(/[*`_#>]/g, '').trim().split('\n')[0] || '';
}

const FORK_HEIGHT = 36;
const STACKED_HEIGHT = 20;
const FORK_CORNER = 6;
const TREE_GAP = 14;

// Where a branch's vertical line sits over a row of `count` equal columns separated by `gap`.
function branchCenters(count, width, gap) {
  const column = (width - gap * (count - 1)) / count;
  return Array.from({ length: count }, (_, index) => index * (column + gap) + column / 2);
}

// One connector between the single line at `middle` and a column at `x`: down, a short horizontal run,
// down again, with rounded corners. Merges draw the same path upside down.
function branchPath(x, middle, merge) {
  const bend = FORK_HEIGHT / 2;
  const [from, to] = merge ? [x, middle] : [middle, x];
  const run = Math.abs(to - from);
  if (run < 1) return `M${from},0 V${FORK_HEIGHT}`;
  const radius = Math.min(FORK_CORNER, run / 2);
  const direction = to > from ? 1 : -1;
  return `M${from},0 V${bend - radius} Q${from},${bend} ${from + direction * radius},${bend} H${to - direction * radius} Q${to},${bend} ${to},${bend + radius} V${FORK_HEIGHT}`;
}

function useElementWidth(ref) {
  const [width, setWidth] = useState(0);
  useLayoutEffect(() => {
    const node = ref.current;
    if (!node) return undefined;
    setWidth(node.getBoundingClientRect().width);
    if (typeof ResizeObserver === 'undefined') return undefined;
    const observer = new ResizeObserver(([entry]) => setWidth(entry.contentRect.width));
    observer.observe(node);
    return () => observer.disconnect();
  }, [ref]);
  return width;
}

// The rows stack into one column on a phone (see the max-width rules in OrchestraView.css), where a
// fork would point at nothing, so the connector becomes a straight line.
function useStacked(count) {
  const query = count > 2 ? '(max-width: 640px)' : '(max-width: 480px)';
  const [stacked, setStacked] = useState(() => typeof window !== 'undefined' && Boolean(window.matchMedia?.(query).matches));
  useLayoutEffect(() => {
    const media = window.matchMedia?.(query);
    if (!media) return undefined;
    const update = () => setStacked(media.matches);
    update();
    media.addEventListener('change', update);
    return () => media.removeEventListener('change', update);
  }, [query]);
  return stacked;
}

function Branches({ count, merge = false, state = '', gap = TREE_GAP }) {
  const ref = useRef(null);
  const width = useElementWidth(ref) || 100;
  const stacked = useStacked(count);
  const height = stacked ? STACKED_HEIGHT : FORK_HEIGHT;
  const paths = stacked ? `M${width / 2},0 V${height}` : branchCenters(count, width, gap).map(x => branchPath(x, width / 2, merge)).join(' ');
  return (
    <svg ref={ref} className={`orc-fork${state ? ` is-${state}` : ''}`} viewBox={`0 0 ${width} ${height}`} style={stacked ? { height } : undefined} aria-hidden="true">
      <path d={paths} />
    </svg>
  );
}

function TaskCard({ task, number, source, model, selected, onSelect }) {
  const label = `Task ${number} · ${task.title}`;
  const preview = task.status === 'done' ? firstLine(task.result) : task.status === 'failed' ? firstLine(task.error) : '';
  return (
    <div className={`orc-node orc-task${task.status === 'ask' ? ' is-proposed' : ''}${selected ? ' is-selected' : ''}`}>
      <button type="button" className="orc-hit" aria-pressed={selected} aria-label={`Select task ${number}: ${task.title}`}
        onClick={() => onSelect?.(selected ? null : { key: task.key, label })} />
      <div className="orc-node-head"><span className="orc-num">{number}</span><span>{source === 'background' ? 'Background task' : source === 'subagent' ? 'Sub-agent' : 'Read-only task'}</span>{model && <span className="orc-meta">{model}</span>}</div>
      <div className="orc-task-body">
        <div className="orc-task-title">{task.title}</div>
        <div className="orc-status"><span className={`orc-dot is-${task.status}`} /><span className="orc-status-label">{TASK_STATUS[task.status]}</span>{preview && <span className="orc-status-text">{preview}</span>}</div>
        {selected && <div className="orc-details">
          <div className="orc-details-label">Brief</div>
          <p className="orc-brief">{task.prompt}</p>
          {(task.result || task.error) && <>
            <div className="orc-details-label">{task.error ? 'Error' : 'Result'}</div>
            <div className="orc-result" tabIndex={0} data-conversation-scroll-region>{task.error || task.result}</div>
          </>}
        </div>}
      </div>
    </div>
  );
}

// Sends a card reply and keeps the card usable if the agent did not accept it.
function useCardSend(onSend) {
  const [sending, setSending] = useState(false);
  const [error, setError] = useState('');
  const send = async (text) => {
    if (!onSend || sending) return false;
    setSending(true);
    setError('');
    try {
      await onSend(text);
      return true;
    } catch (sendError) {
      setError(sendError?.message || 'That did not send. Try again.');
      return false;
    } finally {
      setSending(false);
    }
  };
  return { send, sending, error, setError };
}

const OTHER = Symbol('other');

function QuestionsCard({ card, active, onSend }) {
  const [answers, setAnswers] = useState({});
  const [other, setOther] = useState({});
  const { send, sending, error, setError } = useCardSend(onSend);
  const choose = (index, value) => { setAnswers(current => ({ ...current, [index]: value })); setError(''); };
  const finalAnswers = card.questions.map((_, index) => (answers[index] === OTHER ? (other[index] || '').trim() : answers[index]));
  const submit = () => {
    if (finalAnswers.some(answer => !answer)) { setError('Pick an answer for each question.'); return; }
    send(orchestraAnswerText(card.questions, finalAnswers));
  };
  return (
    <div className="orc-card" role="group" aria-label="Orchestra questions">
      {card.questions.map((item, index) => (
        <fieldset key={item.question} className="orc-question" disabled={!active || sending}>
          <legend>{item.question}</legend>
          <div className="orc-options">
            {item.options.map(option => (
              <button key={option} type="button" className="orc-option" aria-pressed={answers[index] === option} onClick={() => choose(index, option)}>{option}</button>
            ))}
            {active && <button type="button" className="orc-option" aria-pressed={answers[index] === OTHER} onClick={() => choose(index, OTHER)}>Other…</button>}
          </div>
          {answers[index] === OTHER && <input className="orc-input" aria-label={`Your answer: ${item.question}`} value={other[index] || ''} autoFocus
            onChange={event => { setOther(current => ({ ...current, [index]: event.target.value })); setError(''); }}
            onKeyDown={event => { if (event.key === 'Enter') submit(); }} />}
        </fieldset>
      ))}
      {active && <div className="orc-card-actions">
        <button type="button" className="orc-btn is-primary" disabled={sending} onClick={submit}>Continue</button>
        {error && <span className="orc-error" role="alert">{error}</span>}
      </div>}
    </div>
  );
}
function RunModeControl({ mode, onChange, disabled }) {
  return (
    <div className="orc-modes" role="radiogroup" aria-label="Run mode">
      {RUN_MODES.map(item => (
        <button key={item.id} type="button" role="radio" aria-checked={mode === item.id} className="orc-mode" disabled={disabled} onClick={() => onChange(item.id)}>{item.label}</button>
      ))}
    </div>
  );
}

export const LOOK_ONLY_HINT = 'Agents can read but not change anything';

// A switch beside the run mode: the server then runs every agent read-only in the lead's folder.
function LookOnlyToggle({ on, onChange, disabled }) {
  return (
    <button type="button" role="switch" aria-checked={on} aria-describedby="orc-look-only-hint" className="orc-look-only" disabled={disabled} onClick={() => onChange(!on)}>
      <span className="orc-look-only-box" aria-hidden="true" />Look only
    </button>
  );
}

function PlanActions({ onSend, startText = PLAN_ACCEPTED_TEXT, buildStart = () => ({ text: startText }), runMode = null, lookOnly = null, autoRepair = null, modelsRow = null, notice = '' }) {
  const [changing, setChanging] = useState(false);
  const [change, setChange] = useState('');
  const { send, sending, error, setError } = useCardSend(onSend);
  const sendChange = () => {
    if (!change.trim()) { setError('Say what to change.'); return; }
    send(`${PLAN_CHANGE_PREFIX}${change.trim()}`);
  };
  const start = () => {
    const result = buildStart();
    if (result.error) { setError(result.error); return; }
    send(result.text);
  };
  return (
    <div className="orc-plan-actions" role="group" aria-label="Orchestra plan">
      {changing && <input className="orc-input" aria-label="What should change in the plan?" placeholder="What should change?" value={change} autoFocus disabled={sending}
        onChange={event => { setChange(event.target.value); setError(''); }} onKeyDown={event => { if (event.key === 'Enter') sendChange(); }} />}
      <div className="orc-card-actions">
        {changing
          ? <><button type="button" className="orc-btn is-primary" disabled={sending} onClick={sendChange}>Send change</button>
            <button type="button" className="orc-btn" disabled={sending} onClick={() => { setChanging(false); setError(''); }}>Cancel</button></>
          : <><button type="button" className="orc-btn is-primary" disabled={sending} onClick={start}>Start</button>
            <button type="button" className="orc-btn" disabled={sending} onClick={() => setChanging(true)}>Change plan</button>
            {runMode && <RunModeControl {...runMode} disabled={sending} />}
            {lookOnly && <LookOnlyToggle {...lookOnly} disabled={sending} />}
            {autoRepair && <button type="button" role="switch" aria-checked={autoRepair.on} aria-describedby="orc-repair-hint" className="orc-look-only" disabled={sending}
              onClick={() => autoRepair.onChange(!autoRepair.on)}><span className="orc-look-only-box" aria-hidden="true" />Auto repair</button>}</>}
        {error && <span className="orc-error" role="alert">{error}</span>}
      </div>
      {!changing && lookOnly && <p className="orc-hint" id="orc-look-only-hint">{LOOK_ONLY_HINT}</p>}
      {!changing && autoRepair && <p className="orc-hint" id="orc-repair-hint">If the reviewer finds a failed check, Auto repair retries one task and checks it again.</p>}
      {!changing && modelsRow}
      {!changing && notice && <p className="orc-hint" role="status">{notice}</p>}
      {!changing && !lookOnly?.on && runMode?.sharedFolder && <p className="orc-hint">This folder is not a Git project, so tasks run one at a time whichever mode you pick.</p>}
      {!changing && !lookOnly?.on && !runMode?.sharedFolder && runMode?.mode === 'parallel' && <p className="orc-hint">Agents work in separate copies; edits to the same file may need your help to merge.</p>}
    </div>
  );
}

function DoneCard({ card, active, onSend, contributions = [], activity = null }) {
  const { send, sending, error, setError } = useCardSend(onSend);
  const [revising, setRevising] = useState(false);
  const [revision, setRevision] = useState('');
  const canRevise = active && Boolean(onSend);
  const submitRevision = async () => {
    if (!revision.trim()) { setError('Say what to revise.'); return; }
    if (await send(`${RESULT_REVISE_PREFIX}${revision.trim()}`)) { setRevision(''); setRevising(false); }
  };
  return (
    <div className="orc-card" role="group" aria-label="Orchestra result">
      <p className="orc-done-summary">{card.summary}</p>
      {card.tryIt && <p className="orc-done-try"><span>Try it:</span> {card.tryIt}</p>}
      {contributions.length > 0 && <>
        <div className="orc-details-label">Who did what</div>
        <ul className="orc-contrib" aria-label="Agent contributions">
          {contributions.map(item => <li key={item.key}><span className="orc-agent">{item.agent}</span><span className="orc-contrib-title">{item.title}</span></li>)}
        </ul>
      </>}
      {(card.next.length > 0 || canRevise) && <>
        <div className="orc-details-label">What next?</div>
        <div className="orc-options">
          {card.next.map(item => <button key={item} type="button" className="orc-option" disabled={!active || sending} onClick={() => send(item)}>{item}</button>)}
          {canRevise && <button type="button" className="orc-option is-revise" aria-expanded={revising} disabled={sending}
            onClick={() => { setRevising(value => !value); setError(''); }}>Revise…</button>}
        </div>
      </>}
      {revising && canRevise && <div className="orc-revise">
        <input className="orc-input" aria-label="What should be revised?" placeholder="What should be revised?" value={revision} autoFocus disabled={sending}
          onChange={event => { setRevision(event.target.value); setError(''); }} onKeyDown={event => { if (event.key === 'Enter') submitRevision(); }} />
        <div className="orc-card-actions">
          <button type="button" className="orc-btn is-primary" disabled={sending} onClick={submitRevision}>Send revision</button>
          <button type="button" className="orc-btn" disabled={sending} onClick={() => { setRevising(false); setError(''); }}>Cancel</button>
        </div>
      </div>}
      {error && <p className="orc-error" role="alert">{error}</p>}
      {activity}
    </div>
  );
}

const CARDS = { questions: QuestionsCard, done: DoneCard };

function specializedApproval(approval) {
  return approval.decisionUncertain || approval.decisionUnconfirmed || ['ask_user', 'background_read_output'].includes(approval.toolName);
}

function ApprovalReview({ approval, sessionId, onApprove, onReview, disabled, isStreaming }) {
  if (approval.decisionUncertain || approval.decisionUnconfirmed) return <UncertainApprovalReview approval={approval} onReview={onReview} disabled={disabled} isStreaming={isStreaming} />;
  if (approval.toolName === 'ask_user') return <AgentQuestionCard questions={approval.toolInput?.questions || []} disabled={disabled || !onApprove}
    onAnswer={answers => onApprove?.(true, approval, answers)} onDismiss={() => onApprove?.(false, approval)} />;
  return <PrivateOutputReview sessionId={sessionId} approval={approval} disabled={disabled || !onApprove}
    onReject={onApprove ? value => onApprove(false, value) : undefined} />;
}

function ApprovalButtons({ approval, approveLabel, rejectLabel, onApprove, isApproving, allowForSession = false }) {
  return (
    <div className="orc-approval-actions">
      <button type="button" className="orc-btn is-primary" disabled={isApproving || !onApprove} onClick={() => onApprove?.(true, approval)}>{approveLabel}</button>
      {allowForSession && <button type="button" className="orc-btn" disabled={isApproving || !onApprove} onClick={() => onApprove?.(true, approval, undefined, { forSession: true })}>Allow for this session</button>}
      <button type="button" className="orc-btn" disabled={isApproving || !onApprove} onClick={() => onApprove?.(false, approval)}>{rejectLabel}</button>
    </div>
  );
}

const TASK_STATE_LABELS = { done: 'Done', working: 'Working', blocked: 'Blocked', waiting: 'Not started' };

// Consecutive parallel tasks share a row of the canvas; every other task gets a row of its own.
function taskRows(tasks) {
  const rows = [];
  for (const task of tasks) {
    const last = rows.at(-1);
    if (task.parallel && last?.[0].parallel) last.push(task); else rows.push([task]);
  }
  return rows;
}

function rowState(row, finished) {
  if (finished) return '';
  if (row.every(task => task.status === 'waiting')) return 'proposed';
  return row.some(task => task.status === 'working') ? 'live' : '';
}

// How many lines a wave draws on its connectors: a fork of up to three, or one line into and out of a grid.
const fanOf = count => (waveLayout(count) === 'grid' ? 1 : count);

// How many parallel branches converge into the result card that follows a finished build.
function mergeCount(previous, step) {
  if (previous?.kind !== 'build' || step.kind !== 'assistant' || step.card?.type !== 'done') return 0;
  return fanOf(taskRows(previous.tasks).at(-1)?.length || 0);
}

function handedOverActivity(previous) {
  return previous?.kind === 'build' && mergesInline(previous) && !previous.tracked ? <BuildActivity step={previous} /> : null;
}

// The server's run belongs to the newest build only: an older plan in the thread keeps the chat history's team and no controls.
const runTeam = (team, isLatest) => (team && team.control && !isLatest ? { ...team, control: undefined } : team);

// Once the server has a run it names each task's member; before that the team in the chat history decides.
const taskMember = (team, task) => team.control?.members?.[task.index] || memberFor(team, task, task.index);

function doneContributions(previous, team) {
  if (!team?.members?.length || previous?.kind !== 'build' || !previous.finished) return [];
  return previous.tasks.map(task => ({ key: task.key, title: task.title, agent: taskMember(team, task)?.label || '' })).filter(item => item.agent);
}

function RowLink({ from, to, state }) {
  const [above, below] = [fanOf(from), fanOf(to)];
  if (above > 1 && below > 1) return <><Branches count={above} merge state={state} /><Branches count={below} state={state} /></>;
  return <Branches count={Math.max(above, below)} merge={above > 1} state={state} />;
}

const HELPER_LABEL = { working: 'Working', done: 'Done', failed: 'Failed' };
const HELPER_DOT = { working: 'is-running', done: 'is-done', failed: 'is-failed' };

// A sub-agent or delegated task a worker started, drawn as a child of that worker's card.
function HelperCard({ helper }) {
  return (
    <div className={`orc-node orc-helper is-${helper.status}`} role="group" aria-label={`Helper: ${helper.title}`}>
      <div className="orc-helper-tag">↳ Helper</div>
      <div className="orc-helper-title">{helper.title}</div>
      <div className="orc-status"><span className={`orc-dot ${HELPER_DOT[helper.status]}`} /><span className="orc-status-label">{HELPER_LABEL[helper.status]}</span>
        {helper.status !== 'working' && helper.note && <span className="orc-status-text">{helper.note}</span>}</div>
    </div>
  );
}

const ROLE_LABEL = { builder: 'Builder', reviewer: 'Reviewer' };

function ModelSquare({ look }) {
  return <span className="orc-sq" style={{ '--orc-model': look.color }} aria-hidden="true">{look.initial}</span>;
}

// The state shown at the right of a task's header. A task the team could not finish says whether it
// failed, was skipped, or is waiting on the user.
function taskState(task) {
  if (task.status === 'done') return { text: '✓ Done', tone: 'done' };
  if (task.status === 'working') return { text: 'Working', tone: 'working' };
  if (task.status === 'blocked') {
    if (task.outcome === 'unmerged') return { text: 'Not merged', tone: 'blocked' };
    if (task.outcome === 'failed') return { text: 'Failed', tone: 'failed' };
    return { text: task.outcome === 'skipped' ? 'Skipped' : 'Needs you', tone: 'blocked' };
  }
  return { text: 'Up next', tone: 'waiting' };
}

const DetailContext = createContext({ docked: false, node: null });

// What a task did, oldest first, with the step it is on now marked. Team workers report finished
// steps as `log`; a lead working through the plan alone reports its notes as `activity`.
function detailSteps(task) {
  const live = task.status === 'working' || (task.status === 'blocked' && !task.outcome);
  const steps = (task.log || task.activity.map(item => item.text)).map(text => ({ text, now: false }));
  if (!live) return steps;
  if (task.log && task.note && task.note !== steps.at(-1)?.text) steps.push({ text: task.status === 'working' && !task.note.endsWith('…') ? `${task.note}…` : task.note, now: true });
  else if (steps.length) steps.at(-1).now = true;
  return steps;
}

// Folders and branches that hold work which is not in the project.
function KeptWork({ label, items }) {
  return <>
    <h4 className="orc-detail-label">{label}</h4>
    <ul className="orc-leftovers">{items.map(item => <li key={item.path}><code className="orc-code">{item.path}</code><span className="orc-leftover-branch">branch <code className="orc-code">{item.branch}</code></span></li>)}</ul>
  </>;
}

// One task opened: who runs it, what it was asked, what it is doing, and its result or error. Docked
// beside the canvas on a wide pane, otherwise it sits directly under the task's row.
function TaskDetail({ task, look, agent, role, extra, onClose }) {
  const { docked, node } = useContext(DetailContext);
  const number = task.index + 1;
  const steps = detailSteps(task);
  const body = (
    <div className="orc-detail" role="group" aria-label={`Task ${number} details`} style={{ '--orc-model': look.color }}>
      <div className="orc-detail-head">
        <ModelSquare look={look} />
        <span className="orc-detail-agent">{agent}</span>
        <span className="orc-task-role">{role}</span>
        <span className="orc-detail-actions">
          {extra.openThread && <button type="button" className="orc-link-btn" onClick={extra.openThread}>Open thread</button>}
          <button type="button" className="orc-detail-close" aria-label="Close task details" onClick={onClose}>×</button>
        </span>
      </div>
      <h3 className="orc-detail-title">Task {number} · {task.title}</h3>
      {task.brief && <><h4 className="orc-detail-label">What it was asked</h4><p className="orc-brief">{task.brief}</p></>}
      {(steps.length > 0 || !task.reply) && <h4 className="orc-detail-label">What it&rsquo;s doing</h4>}
      {steps.length
        ? <ol className="orc-activity-list orc-steps">{steps.map((step, index) => <li key={index} className={step.now ? 'is-now' : undefined} aria-current={step.now ? 'step' : undefined}>{step.text}</li>)}</ol>
        : !task.reply && <p className="orc-brief">Nothing yet.</p>}
      {task.error && <><h4 className="orc-detail-label">{task.foundProblem ? 'Problem' : 'Error'}</h4><div className="orc-result" tabIndex={0} data-conversation-scroll-region>{task.error}</div></>}
      {task.reply && (!task.error || task.foundProblem) && <><h4 className="orc-detail-label">{task.error ? 'Report' : 'Result'}</h4><div className="orc-reply orc-detail-result" tabIndex={0} data-conversation-scroll-region><LightweightMarkdown content={task.reply} /></div></>}
      {extra.controls?.({ detail: true })}
      {extra.unmerged?.path && <KeptWork label="Where its work is kept" items={[extra.unmerged]} />}
      {extra.leftovers?.length > 0 && <KeptWork label="Left from an earlier attempt" items={extra.leftovers} />}
    </div>
  );
  if (!docked) return body;
  return node ? createPortal(body, node) : null;
}

function TreeTask({ task, current, live, finished, selected, onSelect, renderInline, agent = '', member = null, leadModel = '', proposed = false, controls = null, modelMenu = null, moreMenu = null, statusMenu = null, children }) {
  const blinking = task.status === 'working' && current && live;
  const note = !finished && task.note;
  const look = modelAppearance(member || { model: leadModel });
  const state = taskState(task);
  const name = agent || leadModel || 'Orchestra';
  const stateLabel = task.outcome === 'unmerged' ? state.text : TASK_STATE_LABELS[task.status];
  const segments = taskSegments({ status: task.outcome === 'unmerged' ? 'done' : task.status, completed: Math.max(task.activity?.length || 0, task.steps || 0), live: blinking });
  return (
    <div className="orc-tree-cell">
      <div className={`orc-node orc-tree-task is-${task.status}${finished ? ' is-settled' : ''}${proposed ? ' is-proposed' : ''}${current ? ' is-current' : ''}${selected ? ' is-selected' : ''}`}
        style={{ '--orc-model': look.color }}>
        {onSelect && <button type="button" className="orc-hit" data-task-key={task.key} aria-pressed={selected} aria-label={`Select task ${task.index + 1}: ${task.title}`}
          onClick={() => onSelect(selected ? null : { key: task.key, label: `Task ${task.index + 1} · ${task.title}` })} />}
        <div className="orc-task-head">
          <div className="orc-tree-agent">
            {modelMenu ? modelMenu({ look, name }) : <><ModelSquare look={look} /><span className="orc-agent">{name}</span></>}
            {(!modelMenu || member?.role === 'reviewer') && <span className="orc-task-role">{member ? ROLE_LABEL[member.role] || 'Builder' : 'Lead'}</span>}
          </div>
          {moreMenu || (statusMenu
            ? <span className="orc-head-end"><span className={`orc-task-state is-${state.tone}`} aria-label={stateLabel}>{state.text}</span>{statusMenu}</span>
            : <span className={`orc-task-state is-${state.tone}`} aria-label={stateLabel}>{state.text}</span>)}
        </div>
        <div className="orc-task-body">
          <div className="orc-tree-heading"><span className="orc-tree-n" aria-hidden="true">{task.index + 1}.</span><div className="orc-tree-title">{task.title}</div></div>
          {note && <div className={task.status === 'working' ? 'orc-build-live' : task.status === 'blocked' && task.outcome !== 'unmerged' ? 'orc-build-note is-blocked' : 'orc-build-note'}>{note}{task.status === 'working' && current && live && !note.endsWith('…') ? '…' : ''}</div>}
          <div className="orc-seg" aria-hidden="true">{segments.map((segment, index) => <i key={index} className={segment ? `is-${segment}` : undefined} />)}</div>
          {children}
          {!selected && controls?.({ detail: false })}
        </div>
      </div>
      {task.branches.map(branch => <Fragment key={branch.key}><div className="orc-link" />{renderInline(branch)}</Fragment>)}
      {task.helpers?.map(helper => <Fragment key={helper.key}><div className="orc-link" /><HelperCard helper={helper} /></Fragment>)}
    </div>
  );
}

// The plan drawn as a canvas: tasks that run at the same time sit side by side, and the lines show
// what each task waits for. A wave of more than three tasks becomes a wrapping grid fed by one line.
// What needs the user attaches to the task it belongs to.
function TaskTree({ tasks, current = -1, live = false, finished = false, selectedKey, onSelect, onClose, attach = null, renderInline, lane = null, leadModel = '', leadLabel = '', proposed = false }) {
  const rows = taskRows(tasks);
  const extras = tasks.map(task => lane?.(task) || {});
  return (
    <div className="orc-tree">
      {rows.map((row, index) => {
        const grid = waveLayout(row.length) === 'grid';
        const opened = row.find(task => task.key === selectedKey);
        const extra = opened ? extras[opened.index] : null;
        const openedMember = extra?.member || null;
        const detail = opened && <TaskDetail task={opened} look={modelAppearance(openedMember || { model: leadModel })} agent={extra.agent || leadLabel || leadModel || 'Orchestra'}
          role={openedMember ? ROLE_LABEL[openedMember.role] || 'Builder' : 'Lead'} extra={extra} onClose={onClose} />;
        return (
          <Fragment key={row[0].key}>
            <RowLink from={index ? rows[index - 1].length : 1} to={row.length} state={rowState(row, finished)} />
            <div className={`orc-tree-row ${grid ? 'is-grid' : `is-cols-${row.length}`}`}>
              {row.map(task => {
                const taskExtra = extras[task.index];
                return (
                  <Fragment key={task.key}>
                    <TreeTask task={task} current={lane ? task.status === 'working' : task.index === current} live={lane ? true : live} finished={finished}
                      selected={selectedKey === task.key} onSelect={onSelect} renderInline={renderInline} agent={taskExtra.agent || leadLabel} member={taskExtra.member}
                      leadModel={leadModel} proposed={proposed} controls={taskExtra.controls} modelMenu={taskExtra.modelMenu} moreMenu={taskExtra.moreMenu} statusMenu={taskExtra.statusMenu}>
                      {task.index === current && attach}
                      {taskExtra.children}
                    </TreeTask>
                    {grid && task === opened && detail}
                  </Fragment>
                );
              })}
            </div>
            {!grid && detail}
          </Fragment>
        );
      })}
    </div>
  );
}

function BuildActivity({ step }) {
  const [open, setOpen] = useState(false);
  if (!step.activity.length) return null;
  const counts = [step.notes && `${step.notes} ${step.notes === 1 ? 'note' : 'notes'}`, step.toolSteps && `${step.toolSteps} tool ${step.toolSteps === 1 ? 'step' : 'steps'}`].filter(Boolean).join(' · ');
  return (
    <div className="orc-build-activity">
      <button type="button" className="orc-link-btn" aria-expanded={open} onClick={() => setOpen(value => !value)}>{open ? 'Hide activity' : `Show all activity (${counts})`}</button>
      {open && <ol className="orc-activity-list">{step.activity.map(item => <li key={item.key}>{item.text}</li>)}</ol>}
    </div>
  );
}

const NEEDS_DONE_TEXT = 'Done. Carry on with the plan.';
const NEEDS_SKIP_TEXT = 'Skip that and finish the plan without it.';

// Once the agent stops on a needs card, the turn is the user's: they act, then say so or skip it.
function NeedsRow({ needs, yourTurn, onSend }) {
  const { send, sending, error } = useCardSend(onSend);
  return (
    <div className="orc-needs" role="status">
      <span className="orc-needs-label">Needs you{yourTurn && <span className="orc-turn">Your turn</span>}</span>
      {needs.note}
      {yourTurn && onSend && <div className="orc-card-actions">
        <button type="button" className="orc-btn is-primary" disabled={sending} onClick={() => send(NEEDS_DONE_TEXT)}>Done, carry on</button>
        <button type="button" className="orc-btn" disabled={sending} onClick={() => send(NEEDS_SKIP_TEXT)}>Skip this, finish up</button>
        {error && <span className="orc-error" role="alert">{error}</span>}
      </div>}
    </div>
  );
}

const TEAM_STATUS = { working: 'working', needs: 'blocked', failed: 'blocked', done: 'done' };

// What an approval would do: the command, or the file a file tool would touch.
function approvalTarget(approval) {
  const input = approval?.toolInput && typeof approval.toolInput === 'object' ? approval.toolInput : {};
  const target = [input.command, input.file_path, input.path, input.url].find(value => typeof value === 'string' && value.trim());
  return target ? target.trim() : '';
}

// One worker's controls inside its task: its approval with the exact command, a retry when it
// could not start, and a way into its own thread.
function TaskRevision({ team, task, info }) {
  const [message, setMessage] = useState('');
  const supported = useServerSupports(ORCHESTRA_REVISIONS_API_LEVEL);
  const { control } = team;
  if (!supported || !info || control.lookOnly || !control.reviseTask) return null;
  const working = info.state === 'working' && control.status === 'running';
  const settled = control.status === 'reported' && control.tasks.every((item, index) =>
    (item.state === 'done' || (item.foundProblem && index === control.tasks.length - 1)) && item.merge !== 'notMerged');
  const canRevise = (working || settled) && !info.pendingRevision && taskMember(team, task)?.role === 'builder';
  const submit = async () => {
    if (await control.reviseTask(task.index, message.trim())) setMessage('');
  };
  return <>
    {info.revision && <><h4 className="orc-detail-label">Requested change</h4><p className="orc-brief">{info.revision}</p></>}
    {info.pendingRevision && <p className="orc-brief" role="status">{working ? 'Queued' : 'Not sent'} · {info.pendingRevision}</p>}
    {canRevise && <div className="orc-revision">
      <label className="orc-detail-label">Change task {task.index + 1}
        <textarea className="orc-input orc-textarea" rows={2} maxLength={2000} value={message} disabled={control.busy}
          placeholder="What should this agent change?" onChange={event => setMessage(event.target.value)} />
      </label>
      <div className="orc-card-actions">
        <button type="button" className="orc-btn is-primary" onClick={submit} disabled={control.busy || !message.trim()}>{working ? 'Queue revision' : 'Revise task'}</button>
        <span className="orc-hint">{working ? 'Starts after this task succeeds.' : 'Keeps the other builders’ results.'}</span>
      </div>
    </div>}
    {info.previous?.length > 0 && <details className="orc-attempts">
      <summary>Previous attempts ({info.previous.length})</summary>
      {info.previous.map(attempt => <div key={attempt.workerId}>
        <p className="orc-brief">{attempt.reply || 'No result recorded.'}</p>
        {team.onOpenWorker && <button type="button" className="orc-link-btn" onClick={() => team.onOpenWorker(attempt.workerId)}>Open previous thread</button>}
      </div>)}
    </details>}
  </>;
}

function TeamLane({ team, task, showOpen = true, detail = false }) {
  const worker = team.workers[task.index];
  const snapshot = worker ? team.snapshots[worker.sessionId] : null;
  const failure = team.failures[task.index];
  const control = team.control;
  const info = control?.tasks?.[task.index];
  const approval = snapshot?.approval;
  const command = approvalTarget(approval);
  const waiting = Boolean(info?.waitingForApprovalSince) && !approval && worker && team.onOpenWorker;
  const unmerged = team.unmerged?.[task.index];
  const failed = !unmerged && canRetryTask({ info, failure, workerFailed: snapshot?.state === 'failed' });
  const canStop = detail && info?.state === 'working' && control?.status === 'running';
  if (!worker && !failure && !failed && !unmerged) return null;
  return (
    <div className="orc-lane">
      {snapshot?.approvalError && <p className="orc-error" role="alert">{snapshot.approvalError}</p>}
      {approval && specializedApproval(approval) ? <ApprovalReview key={approval.approvalId} approval={approval} sessionId={worker.sessionId}
        onApprove={(approved, _, answers, options) => team.onApproveWorker?.(worker.sessionId, approved, answers, options)}
        onReview={() => team.onApproveWorker?.(worker.sessionId, 'review')} disabled={snapshot.isApproving} isStreaming={snapshot.isStreaming} />
        : approval && <div className="orc-lane-ask" role="group" aria-label={`Approval for task ${task.index + 1}`}>
        <p className="orc-approval-text">{approval.description || approval.toolName}</p>
        {command ? <code className="orc-code">{command}</code> : approval.toolName && <code className="orc-code">{approval.toolName}</code>}
        <div className="orc-approval-actions">
          <button type="button" className="orc-btn is-primary" disabled={snapshot.isApproving} onClick={() => team.onApproveWorker(worker.sessionId, true)}>Approve</button>
          <button type="button" className="orc-btn" disabled={snapshot.isApproving} onClick={() => team.onApproveWorker(worker.sessionId, true, undefined, { forSession: true })}>Allow for this session</button>
          <button type="button" className="orc-btn" disabled={snapshot.isApproving} onClick={() => team.onApproveWorker(worker.sessionId, false)}>Deny</button>
        </div>
      </div>}
      {waiting && <div className="orc-lane-wait" role="group" aria-label={`Task ${task.index + 1} is waiting`}>
        <span className="orc-lane-wait-text">Waiting for your approval</span>
        <button type="button" className="orc-btn" onClick={() => team.onOpenWorker(worker.sessionId)}>Open thread to approve</button>
      </div>}
      {unmerged && <div className="orc-lane-merge" role="group" aria-label={`Task ${task.index + 1} is not merged`}>
        <span className="orc-lane-wait-text">Finished, but not in your project yet.{unmerged.note ? ` ${unmerged.note}` : ''}</span>
        {control && <button type="button" className="orc-btn" disabled={control.busy} onClick={() => control.mergeAgain(task.index)}>Merge again</button>}
      </div>}
      {detail && worker && <TaskRevision key={worker.sessionId} team={team} task={task} info={info} />}
      <div className="orc-lane-actions">
        {canStop && <button type="button" className="orc-btn" disabled={control.busy} onClick={() => control.stopTask(task.index)}>Stop</button>}
        {failed && <button type="button" className="orc-btn" disabled={control?.busy} onClick={() => team.onRetryWorker(task.index)}>Retry</button>}
        {worker && showOpen && !waiting && <button type="button" className="orc-link-btn" onClick={() => team.onOpenWorker(worker.sessionId)}>Open thread</button>}
      </div>
    </div>
  );
}

function teamTasks(step, team) {
  return step.tasks.map(task => {
    const worker = team.workers[task.index];
    const snapshot = worker ? team.snapshots[worker.sessionId] : null;
    const failure = team.failures[task.index];
    const info = team.control?.tasks?.[task.index];
    const unmerged = Boolean(team.unmerged?.[task.index]);
    const status = unmerged ? 'blocked' : TEAM_STATUS[team.states[task.index]] || 'waiting';
    // Why a task failed other than not starting: stopped by you, timed out, or the worker gave up.
    const reason = !failure && info?.state === 'failed' ? info.error : '';
    const skipped = info?.state === 'skipped' || Boolean(failure?.startsWith('Not started'));
    // The lane says it when only the server knows the worker is waiting; the box says it when the worker's own approval card is here.
    const waitsOnServer = Boolean(info?.waitingForApprovalSince) && !snapshot?.approval;
    const activity = status === 'done' && snapshot?.state === 'working' ? '' : snapshot?.activity;
    const note = failure ? (skipped ? failure : `Couldn't start: ${failure}`) : reason || (snapshot?.approval ? 'Waiting for your approval'
      : activity || (waitsOnServer || status !== 'working' ? '' : 'Starting…'));
    const outcome = status !== 'blocked' ? '' : unmerged ? 'unmerged' : skipped ? 'skipped' : failure || reason || team.states[task.index] === 'failed' ? 'failed' : '';
    const reply = snapshot?.reply || info?.reply || '';
    const review = task.index === step.tasks.length - 1 && taskMember(team, task)?.role === 'reviewer';
    return { ...task, status, outcome, note, steps: snapshot?.steps || 0, log: snapshot?.log || [], reply: review ? reviewSummary(reply) : reply, error: outcome && !unmerged ? note : '', foundProblem: Boolean(info?.foundProblem), helpers: snapshot?.helpers || [] };
  });
}

function teamLane(team) {
  return task => {
    const member = taskMember(team, task);
    const worker = team.workers?.[task.index];
    const control = team.control;
    const running = control?.status === 'running' && control.tasks?.[task.index]?.state === 'working';
    return {
      agent: member.label,
      member,
      openThread: worker && team.onOpenWorker ? () => team.onOpenWorker(worker.sessionId) : null,
      controls: team.workers ? ({ detail }) => <TeamLane team={team} task={task} showOpen={!detail} detail={detail} /> : null,
      statusMenu: running ? <TaskRunMenu number={task.index + 1} disabled={control.busy} onStop={() => control.stopTask(task.index)} /> : null,
      unmerged: team.unmerged?.[task.index] || null,
      leftovers: control?.leftovers?.filter(item => item.task === task.index) || [],
    };
  };
}

// A finished build draws the merge into its result itself when nothing but the team's hand-off
// sits after its tasks; the hand-off note and the activity then move into the result card.
function mergesInline(build) {
  return Boolean(build.finished && build.events.every(event => event.kind === 'results'));
}

// The lead's line above a plan or build: who is speaking, then what it said.
function LeadSay({ model, label = '', children }) {
  return (
    <div className="orc-say">
      <div className="orc-lead">
        {model
          ? <><ModelSquare look={modelAppearance({ model })} /><span className="orc-lead-name">{label || model}</span><span className="orc-lead-role">Lead</span></>
          : <><OrchestraMark /><span className="orc-lead-name">Orchestra</span></>}
      </div>
      {children}
    </div>
  );
}

// One line and a thin bar for how far a started plan is. The text only changes when a count does, so a
// screen reader hears each change once.
function ProgressSummary({ tasks }) {
  const counts = taskCounts(tasks);
  const percent = counts.total ? Math.round((counts.done / counts.total) * 100) : 0;
  return (
    <div className="orc-progress" role="status" aria-live="polite" aria-atomic="true">
      <span className="orc-progress-text">{progressSummary(counts)}</span>
      <div className="orc-progress-bar" aria-hidden="true"><i style={{ width: `${percent}%` }} /></div>
    </div>
  );
}

// Above a started team's tasks: how far it is, and one button that stops everything, asked twice.
function RunHead({ tasks, control }) {
  const [confirming, setConfirming] = useState(false);
  // Stop all needs something to stop: with every task finished the run is only about to report.
  const running = control?.status === 'running' && control.tasks.some(task => ['working', 'starting', 'waiting'].includes(task.state));
  return (
    <div className="orc-run-head">
      <ProgressSummary tasks={tasks} />
      {control?.lookOnly && <span className="orc-look-tag" title={LOOK_ONLY_HINT}>Look only</span>}
      {running && (confirming
        ? <div className="orc-run-confirm" role="group" aria-label="Stop every task?">
          <span>Stop every task?</span>
          <button type="button" className="orc-btn is-danger" disabled={control.busy} onClick={() => { setConfirming(false); control.stopRun(); }}>Yes, stop all</button>
          <button type="button" className="orc-btn" onClick={() => setConfirming(false)}>Keep going</button>
        </div>
        : <button type="button" className="orc-btn orc-stop-all" disabled={control.busy} onClick={() => setConfirming(true)}>Stop all</button>)}
    </div>
  );
}

// The server refused to start the plan (or could not be reached). The plan is still there to try again.
function StartError({ control }) {
  return (
    <div className="orc-start-error" role="alert">
      <span className="orc-start-error-text">Couldn&rsquo;t start: {control.startError}</span>
      <button type="button" className="orc-btn" onClick={() => control.retryStart()}>Try again</button>
    </div>
  );
}

// Under a started run's board: one tile per task showing a picture of its work. Only for a run the server
// has, with more than one task, since a lone task's panel and detail already say everything.
function ResultsWall({ tasks, team, selectedKey, onSelect, workspacePath, onSend, isStreaming }) {
  const { control } = team;
  const tiles = buildResultTiles({
    tasks, control, results: team.results, workers: team.workers, failures: team.failures, labels: tasks.map(task => taskMember(team, task)?.label || ''), now: Date.now(),
  });
  const canSumUp = Boolean(onSend) && !isStreaming && control.status === 'reported';
  return (
    <OrchestraResultsWall tiles={tiles} totals={mergedTotals(tiles)} selectedKey={selectedKey} onSelect={onSelect} workspacePath={workspacePath} busy={control.busy}
      onOpenThread={team.onOpenWorker} onRetry={team.onRetryWorker} onMerge={control.mergeAgain} onSumUp={canSumUp ? onSend : null} />
  );
}

function ReviewStatus({ control }) {
  const last = control.tasks.at(-1);
  const prior = control.repairTask ? `Task ${control.repairTask} used the one automatic repair. ` : '';
  let status = 'Auto repair is on. The reviewer will check the combined result.';
  if (last?.state === 'working') status = 'The reviewer is checking the combined result.';
  else if (last?.state === 'done' && last.merge === 'merged') status = `Reviewer reported a pass. ${reviewSummary(last.reply)}`;
  else if (last?.state === 'failed' || last?.state === 'skipped') status = 'Checks need your attention.';
  else if (control.repairTask) status = 'Waiting for the next review.';
  return <p className="orc-hint" role="status">{prior}{status}</p>;
}

// V4 writes this message to the lead itself, so it is not shown as something the user said.
function ResultsHandover() {
  return <div className="orc-results">Sent every agent's results to the lead</div>;
}

function BuildCanvas({ step, isStreaming, selectedKey, onSelect, onClose, onSend, renderInline, team = null, merge = 0, model = '', modelLabel = '', workspacePath = '' }) {
  const live = isStreaming && step.working;
  const tasks = team ? teamTasks(step, team) : step.tasks;
  const reviewing = team && step.events.some(event => event.kind === 'results');
  const needs = step.needs && <NeedsRow key={step.needs.key} needs={step.needs} yourTurn={!isStreaming && !step.working && !step.approvals.length} onSend={onSend} />;
  const asks = (needs || step.approvals.length > 0) && <>{step.approvals.map(approval => <Fragment key={approval.key}>{renderInline(approval)}</Fragment>)}{needs}</>;
  const attached = step.current >= 0;
  return (
    <div className="orc-build" role="group" aria-label="Plan progress">
      {step.text && <LeadSay model={model} label={modelLabel}><span className="orc-say-text">{firstLine(step.text)}</span></LeadSay>}
      {team?.control?.startError && <StartError control={team.control} />}
      {team && <RunHead tasks={tasks} control={team.control} />}
      {team?.control?.autoRepair && <ReviewStatus control={team.control} />}
      {team?.control?.actionError && <p className="orc-error orc-action-error" role="alert">{team.control.actionError}</p>}
      <TaskTree tasks={tasks} current={step.current} live={live} finished={step.finished && team?.control?.status !== 'running'} selectedKey={selectedKey} onSelect={onSelect} onClose={onClose}
        attach={attached ? asks : null} renderInline={renderInline} lane={team ? teamLane(team) : null} leadModel={model} leadLabel={modelLabel} />
      {team?.control?.tasks?.length > 1 && tasks.length > 1 && <ResultsWall tasks={tasks} team={team} selectedKey={selectedKey} onSelect={onSelect} workspacePath={workspacePath} onSend={onSend} isStreaming={isStreaming} />}
      {team?.notice && (!step.finished || team.control?.autoRepair) && <><div className="orc-link" /><div className="orc-needs" role="status"><span className="orc-needs-label">Team</span>{team.notice}
        {team.control?.status === 'failed' && <div className="orc-card-actions"><button type="button" className="orc-btn is-primary" disabled={team.control.busy} onClick={() => team.control.resumeRun()}>Resume</button></div>}</div></>}
      {!step.tracked && !step.finished && (!team || reviewing) && (step.latest || step.hasWork || live) && <><div className="orc-link" />
        <div className="orc-build-latest">
          {live && <span className="orc-dot is-running" />}
          <div><div className="orc-build-live">{step.latest || 'Starting the plan…'}</div>{step.hasWork && <div className="orc-build-work">{step.work}</div>}</div>
        </div></>}
      {!attached && asks && <><div className="orc-link" /><div className="orc-build-asks">{asks}</div></>}
      {merge > 0 && mergesInline(step)
        ? (merge > 1 ? <div className="orc-merge"><Branches count={merge} merge state="done" /></div> : <div className="orc-link is-done" />)
        : <>
          {step.events.map(event => (
            <Fragment key={event.key}><div className="orc-link" />{event.kind === 'reply' ? <div className="orc-you">{event.text}</div>
              : event.kind === 'results' ? <ResultsHandover /> : renderInline(event)}</Fragment>
          ))}
          {!step.tracked && <BuildActivity step={step} />}
        </>}
    </div>
  );
}

const MAX_PLAN_TASKS = 12;

// The tasks as the user can edit them. With a team, each task carries the member that will run it, so
// changing the plan can never silently reassign the others.
function proposedDraft(step, team) {
  return step.card.tasks.map((task, index) => ({
    id: index, title: task.title, brief: task.brief || '', parallel: Boolean(task.parallel),
    agent: team?.members?.length ? memberFor(team, task, index)?.name || '' : task.agent || '',
  }));
}

const sameDraft = (draft, original) => draft.length === original.length && draft.every((item, index) => {
  const base = original[index];
  return item.title.trim() === base.title && item.brief.trim() === base.brief && item.parallel === base.parallel && item.agent === base.agent;
});

const numberList = numbers => (numbers.length > 1 ? `${numbers.slice(0, -1).join(', ')} and ${numbers.at(-1)}` : String(numbers[0]));

// One muted line for tasks that had to change hands because the team changed.
function moveNotice({ moved, toLead }, team) {
  if (!moved.length) return '';
  if (toLead) return 'No builders are left, so the lead does these tasks itself.';
  const numbers = moved.map(item => item.index + 1);
  const target = moved.every(item => item.to === moved[0].to) ? team?.members.find(member => member.name === moved[0].to)?.label : '';
  return `${numbers.length > 1 ? 'Tasks' : 'Task'} ${numberList(numbers)} moved${target ? ` to ${target}` : ' to the next builder'}: ${numbers.length > 1 ? 'their models' : 'its model'} left the team.`;
}

function pickerKey(option) { return `model:${option.agentId}\n${option.model}`; }

const sameModel = (a, b) => a.agentId === b.agentId && a.model === b.model;
const taskCount = count => `${count} ${count === 1 ? 'task' : 'tasks'}`;

const MenuClose = createContext(() => {});

function Caret() {
  return <svg className="orc-pm-caret" width="10" height="10" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="2" aria-hidden="true"><path d="m3.5 6 4.5 4.5L12.5 6" /></svg>;
}

// A button that opens a small menu in place (never in a portal, so it always sits by its button). Arrow
// keys move between items, Escape or a click outside closes it, and picking an item closes it too.
function PopMenu({ label, menuLabel, className = '', menuClassName = '', title, value, trigger, children }) {
  const [open, setOpen] = useState(false);
  const root = useRef(null);
  const button = useRef(null);
  const menuId = useId();
  useEffect(() => {
    if (!open) return undefined;
    (root.current?.querySelector('[role^="menuitem"][aria-checked="true"]') || root.current?.querySelector('[role^="menuitem"]'))?.focus();
    const dismiss = event => { if (!root.current?.contains(event.target)) setOpen(false); };
    document.addEventListener('pointerdown', dismiss);
    return () => document.removeEventListener('pointerdown', dismiss);
  }, [open]);
  const close = useCallback(() => { setOpen(false); button.current?.focus(); }, []);
  const handleKeyDown = event => {
    if (event.key === 'Escape' && open) { event.preventDefault(); event.stopPropagation(); close(); return; }
    if (!['ArrowDown', 'ArrowUp', 'Home', 'End'].includes(event.key)) return;
    event.preventDefault();
    if (!open) { setOpen(true); return; }
    const nodes = [...root.current.querySelectorAll('[role^="menuitem"]')];
    const index = nodes.indexOf(document.activeElement);
    const next = event.key === 'Home' ? 0 : event.key === 'End' ? nodes.length - 1 : Math.min(Math.max(index + (event.key === 'ArrowDown' ? 1 : -1), 0), nodes.length - 1);
    nodes[next]?.focus();
  };
  return (
    <div className="orc-pm" ref={root} onKeyDown={handleKeyDown} onBlur={event => { if (event.relatedTarget && !event.currentTarget.contains(event.relatedTarget)) setOpen(false); }}>
      <button type="button" ref={button} className={`orc-pm-trigger ${className}`} aria-label={label} title={title} data-value={value} aria-haspopup="menu" aria-expanded={open}
        aria-controls={open ? menuId : undefined} onClick={() => setOpen(value => !value)}>{trigger}</button>
      {open && <div id={menuId} role="menu" aria-label={menuLabel || label} className={`orc-pm-menu ${menuClassName}`}>
        <MenuClose.Provider value={close}>{children}</MenuClose.Provider>
      </div>}
    </div>
  );
}

function MenuItem({ role = 'menuitem', checked, look, meta, tone = '', value, onSelect, children }) {
  const close = useContext(MenuClose);
  return (
    <button type="button" role={role} aria-checked={role === 'menuitem' ? undefined : Boolean(checked)} className={`orc-pm-item${tone ? ` is-${tone}` : ''}`} data-value={value}
      onClick={() => { onSelect(); close(); }}>
      {look && <ModelSquare look={look} />}
      <span className="orc-pm-label">{children}</span>
      {meta && <span className="orc-pm-meta">{meta}</span>}
      {checked && <span className="orc-pm-check" aria-hidden="true">✓</span>}
    </button>
  );
}

const MenuDivider = () => <div className="orc-pm-divider" role="separator" />;

// The model in a task's header is the button: the models already in use first (with how many tasks
// each has), then the rest on this computer, then a shortcut that gives every builder task this model.
function TaskModelMenu({ number, look, name, entries, others, current, onPick, onUseForAll }) {
  return (
    <PopMenu className="orc-model-btn" label={`Model for task ${number}: ${name}`} menuLabel={`Models for task ${number}`} title={name} value={current}
      trigger={<><ModelSquare look={look} /><span className="orc-agent">{name}</span><Caret /></>}>
      {entries.map(entry => (
        <MenuItem key={entry.value} role="menuitemradio" value={entry.value} checked={entry.value === current} look={entry.look} meta={`${taskCount(entry.count)}${entry.checker ? ' · checks' : ''}`} onSelect={() => onPick(entry.choice)}>{entry.label}</MenuItem>
      ))}
      {others.length > 0 && <>
        <MenuDivider />
        {others.map(option => <MenuItem key={option.value} role="menuitemradio" value={option.value} look={option.look} onSelect={() => onPick(option.choice)}>{option.label}</MenuItem>)}
      </>}
      {onUseForAll && <><MenuDivider /><MenuItem tone="muted" onSelect={onUseForAll}>Use {name} for every task</MenuItem></>}
    </PopMenu>
  );
}

function TaskMoreMenu({ number, parallel, editing, canRemove, onToggleParallel, onToggleEdit, onRemove }) {
  return (
    <PopMenu className="orc-more-btn" label={`Options for task ${number}`} menuLabel={`Options for task ${number}`} menuClassName="is-more" trigger={<span aria-hidden="true">···</span>}>
      <MenuItem onSelect={onToggleEdit}>{editing ? 'Done editing' : 'Edit task'}</MenuItem>
      <MenuItem role="menuitemcheckbox" checked={parallel} onSelect={onToggleParallel}>Run alongside the task before</MenuItem>
      {canRemove && <><MenuDivider /><MenuItem tone="danger" onSelect={onRemove}>Remove task</MenuItem></>}
    </PopMenu>
  );
}

// A running task's own menu: the one thing it offers is stopping it.
function TaskRunMenu({ number, disabled, onStop }) {
  return (
    <PopMenu className="orc-more-btn" label={`Options for task ${number}`} menuLabel={`Options for task ${number}`} menuClassName="is-more" trigger={<span aria-hidden="true">···</span>}>
      <MenuItem tone="danger" onSelect={() => { if (!disabled) onStop(); }}>Stop</MenuItem>
    </PopMenu>
  );
}

function TaskEditFields({ number, item, onChange }) {
  return (
    <div className="orc-edit">
      <div className="orc-edit-fields">
        <input className="orc-input" aria-label={`Task ${number} title`} placeholder="Task title" value={item.title} autoFocus onChange={event => onChange({ title: event.target.value })} />
        <textarea className="orc-input orc-textarea" aria-label={`Task ${number} brief`} placeholder="What the agent needs to know" rows={3} value={item.brief} onChange={event => onChange({ brief: event.target.value })} />
      </div>
    </div>
  );
}

// One line above the tasks: every builder model in play with its task count, a way to add another,
// and the model that checks the work. Without a team it is just the label and the add button.
function ModelsRow({ builders, reviewer, counts, addOptions, reviewerOptions, canAdd, onAdd, onRemove, onReviewer }) {
  return (
    <div className="orc-models" role="group" aria-label="Models">
      <span className="orc-models-label">Models</span>
      {builders.map(member => (
        <span key={member.name} className="orc-mchip">
          <ModelSquare look={modelAppearance(member)} />
          <span className="orc-mchip-name">{member.label}</span>
          <span className="orc-mchip-count">· {taskCount(counts[member.name] || 0)}</span>
          {builders.length > 1 && <button type="button" className="orc-mchip-x" aria-label={`Remove ${member.label}`} onClick={() => onRemove(member)}>×</button>}
        </span>
      ))}
      {canAdd && <PopMenu className="orc-mchip is-add" menuLabel="Models to add" trigger="+ Add model">
        {addOptions.length ? addOptions.map(option => <MenuItem key={option.value} role="menuitemradio" look={modelAppearance(option)} onSelect={() => onAdd(option)}>{option.label}</MenuItem>)
          : <div className="orc-pm-empty">Every model is already in use</div>}
      </PopMenu>}
      {builders.length > 0 && <span className="orc-models-by">
        <span className="orc-models-label">Checked by</span>
        <PopMenu className="orc-mchip" label={`Checked by: ${reviewer?.label || 'No check'}`} menuLabel="Who checks the work" menuClassName="is-end"
          trigger={<>{reviewer && <ModelSquare look={modelAppearance(reviewer)} />}<span className="orc-mchip-name">{reviewer?.label || 'No check'}</span><Caret /></>}>
          <MenuItem role="menuitemradio" checked={!reviewer} onSelect={() => onReviewer(null)}>No check</MenuItem>
          {reviewerOptions.map(option => (
            <MenuItem key={option.value} role="menuitemradio" checked={Boolean(reviewer) && sameModel(reviewer, option)} look={modelAppearance(option)} onSelect={() => onReviewer(option)}>{option.label}</MenuItem>
          ))}
        </PopMenu>
      </span>}
    </div>
  );
}

// Moves every task with its member when the team changes, then pins the tasks that named none.
const reassignDraft = (draft, from, to) => {
  const { agents } = reassignAgents(draft.map(item => item.agent), from, to);
  const pinned = pinAgents(agents, to);
  return draft.map((item, index) => ({ ...item, agent: pinned[index] }));
};

// `team` is the team the thread's history carries, which is what the lead planned for. `teamEdit` is
// the team the user can change right here before Start (see useOrchestraThreadTeam); the start message
// carries it, and the server reads it from there.
function PlanProposal({ testBatch, step, active, onSend, selectedKey, onSelect, onClose, workspacePath, onFileClick, team = null, teamEdit = null, model = '', modelLabel = '', sharedFolder = false }) {
  const builderLimit = inThreadBuilderLimit(useServerSupports(EIGHT_BUILDERS_API_LEVEL));
  const lookOnlyServer = useServerSupports(LOOK_ONLY_API_LEVEL);
  const repairServer = useServerSupports(ORCHESTRA_REVISIONS_API_LEVEL);
  const [autoRepair, setAutoRepair] = useState(false);
  const [lookOnly, setLookOnly] = useState(testBatch);
  const editable = active && Boolean(onSend);
  const editTeam = teamEdit ? teamEdit.team : team;
  const planTeam = editable ? editTeam : team;
  const original = useMemo(() => proposedDraft(step, team), [step, team]);
  const [draft, setDraft] = useState(() => reassignDraft(original, team, editTeam));
  const [mode, setMode] = useState('smart');
  const [open, setOpen] = useState(() => new Set());
  const [notice, setNotice] = useState('');
  const nextId = useRef(original.length);
  const draftRef = useRef(draft);
  draftRef.current = draft;
  const previousTeam = useRef(editTeam);
  // A team change by hand (or in another pane) moves each task with its member, so what the panel
  // header shows is always the model that runs the task.
  useLayoutEffect(() => {
    const previous = previousTeam.current;
    previousTeam.current = editTeam;
    if (sameTeam(previous, editTeam)) return;
    const result = reassignAgents(draftRef.current.map(item => item.agent), previous, editTeam);
    const pinned = pinAgents(result.agents, editTeam);
    setDraft(current => current.map((item, index) => ({ ...item, agent: pinned[index] ?? item.agent })));
    const text = moveNotice(result, editTeam);
    if (text) setNotice(text);
  }, [editTeam]);
  const allOptions = useMemo(() => (teamEdit ? teamModelOptions(teamEdit.agents) : []), [teamEdit]);
  const others = useMemo(() => allOptions.filter(option => !editTeam?.members.some(member => sameModel(member, option))), [allOptions, editTeam]);
  // The run mode decides every task's `parallel` flag; Smart order keeps the flags the lead set or the user edited.
  const flags = runModeFlags(mode, draft.map((item, index) => ({ parallel: item.parallel, role: planTeam ? memberFor(planTeam, { agent: item.agent }, index)?.role : 'builder' })));
  const effective = draft.map((item, index) => ({ ...item, parallel: flags[index] }));
  const tasks = editable
    ? planTasks(step, effective.map(({ title, brief, parallel, agent }) => ({ title: title.trim() || 'New task', brief, parallel, agent })))
    : planTasks(step);
  const update = (id, patch) => setDraft(current => current.map(item => (item.id === id ? { ...item, ...patch } : item)));
  const toggleParallel = id => {
    setDraft(effective.map(item => (item.id === id ? { ...item, parallel: !item.parallel } : item)));
    setMode('smart');
  };
  const toggle = id => setOpen(current => {
    const next = new Set(current);
    if (next.has(id)) next.delete(id); else next.add(id);
    return next;
  });
  const addTask = () => {
    const id = nextId.current;
    nextId.current += 1;
    const builder = planTeam?.members?.find(member => member.role === 'builder') || planTeam?.members?.[0];
    setDraft(current => [...current, { id, title: '', brief: '', parallel: false, agent: builder?.name || '' }]);
    setOpen(current => new Set(current).add(id));
  };
  const removeTask = id => setDraft(current => (current.length > 1 ? current.filter(item => item.id !== id) : current));
  const startText = planTeam ? TEAM_START_TEXT : PLAN_ACCEPTED_TEXT;
  // Only a team run can be look only, and only a server that reads the switch (level 3) is offered it.
  const lookOnlyOffered = lookOnlyServer && Boolean(planTeam);
  const lookOnlyOn = lookOnlyOffered && lookOnly;
  const repairOffered = repairServer && !getActiveEnvironment() && planTeam && !sharedFolder && !lookOnlyOn && effective.length > 1
    && effective.every((item, index) => memberFor(planTeam, item, index)?.role === (index === effective.length - 1 ? 'reviewer' : 'builder'));
  const repairOn = repairOffered && autoRepair;
  const buildStart = () => {
    const blank = draft.filter(item => !item.title.trim());
    if (blank.length) {
      setOpen(current => new Set([...current, ...blank.map(item => item.id)]));
      return { error: 'Give every task a title.' };
    }
    if (!lookOnlyOn && !repairOn && sameDraft(effective, original) && sameTeam(planTeam, team)) return { text: startText };
    // A changed team names every task's member, so the server never has to guess from positions.
    return { text: withPlanEdits(startText, effective.map(({ title, brief, parallel, agent }, index) => ({
      title: title.trim(), brief: brief.trim(), parallel, agent: planTeam ? memberFor(planTeam, { agent }, index).name : agent,
    })), { lookOnly: lookOnlyOn, autoRepair: repairOn }) };
  };
  const applyTeamMembers = members => {
    if (!normalizeTeam({ members }) && (members.length || team)) {
      setNotice(members.length ? 'Add a builder first, then choose a reviewer.' : 'This thread already has a team, so keep at least one builder.');
      return;
    }
    teamEdit.onChange(members);
    setNotice('');
  };
  // Adds a model to the team as a builder (or finds it there) and gives back its member name, or null
  // when the team is full.
  const addBuilder = option => {
    const added = addBuilderFor(teamEdit.members, option, builderLimit);
    if (added.limit) { setNotice(`A team can have up to ${builderLimit} builders here. Remove one to add another.`); return null; }
    if (added.members !== teamEdit.members) teamEdit.onChange(added.members);
    return added.name;
  };
  const chooseAgent = (id, choice) => {
    if (choice.kind !== 'model') { update(id, { agent: choice.kind === 'lead' ? '' : choice.name }); setNotice(''); return; }
    const name = addBuilder(choice.option);
    if (name === null) return;
    update(id, { agent: name });
    setNotice(!editTeam && draft.length > 1 ? `A team runs the whole plan, so the other tasks go to ${choice.option.label} too until you pick another model for them.` : '');
  };
  const addModel = option => {
    if (addBuilder(option) === null) return;
    setNotice(!editTeam && draft.length > 1 ? `A team runs the whole plan, so every task goes to ${option.label} until you pick another model for a task.` : '');
  };
  const memberNames = draft.map((item, index) => (planTeam ? memberFor(planTeam, { agent: item.agent }, index)?.name || '' : ''));
  const isBuilderName = name => planTeam?.members.find(member => member.name === name)?.role === 'builder';
  const counts = memberNames.reduce((all, name) => ({ ...all, [name]: (all[name] || 0) + 1 }), {});
  const giveEveryTaskTo = name => {
    setDraft(current => current.map((item, index) => (isBuilderName(memberNames[index]) ? { ...item, agent: name } : item)));
    setNotice('');
  };
  const builders = planTeam?.members.filter(member => member.role === 'builder') || [];
  // A removed model's tasks go to the first builder that is left, before the team changes, so the
  // team-change effect then only renames members and has nothing else to move.
  const removeModel = member => {
    const remaining = planTeam.members.filter(other => other.name !== member.name);
    const target = remaining.find(other => other.role === 'builder');
    if (!target) return;
    const moved = memberNames.flatMap((name, index) => (name === member.name ? [{ index, to: target.name }] : []));
    if (moved.length) setDraft(current => current.map((item, index) => (moved.some(entry => entry.index === index) ? { ...item, agent: target.name } : item)));
    applyTeamMembers(remaining);
    if (moved.length) setNotice(moveNotice({ moved, toLead: false }, planTeam));
  };
  const entries = planTeam
    ? planTeam.members.map(member => ({
      value: member.name, label: member.label, look: modelAppearance(member), count: counts[member.name] || 0, choice: { kind: 'member', name: member.name },
      // A checker on the same model as a builder would otherwise look like a second copy of it.
      checker: member.role === 'reviewer' && builders.some(builder => sameModel(builder, member)),
    }))
    : [{ value: '', label: 'Lead does it', look: modelAppearance({ model }), count: draft.length, choice: { kind: 'lead' } }];
  const otherItems = others.map(option => ({ value: pickerKey(option), label: option.label, look: modelAppearance(option), choice: { kind: 'model', option } }));
  const lane = editable
    ? task => {
      const item = effective[task.index];
      const member = planTeam ? memberFor(planTeam, task, task.index) : null;
      const number = task.index + 1;
      const elsewhere = member?.role === 'builder' && memberNames.some((name, index) => name !== member.name && isBuilderName(name) && index !== task.index);
      return {
        agent: member?.label || '',
        member,
        modelMenu: item && (({ look, name }) => <TaskModelMenu number={number} look={look} name={name} entries={entries} others={otherItems} current={member?.name || ''}
          onPick={choice => chooseAgent(item.id, choice)} onUseForAll={elsewhere ? () => giveEveryTaskTo(member.name) : null} />),
        moreMenu: item && <TaskMoreMenu number={number} parallel={item.parallel} editing={open.has(item.id)} canRemove={draft.length > 1}
          onToggleParallel={() => toggleParallel(item.id)} onToggleEdit={() => toggle(item.id)} onRemove={() => removeTask(item.id)} />,
        children: item && open.has(item.id) && <TaskEditFields number={number} item={item} onChange={patch => update(item.id, patch)} />,
      };
    }
    : planTeam ? task => { const member = memberFor(planTeam, task, task.index); return { agent: member.label, member }; } : null;
  const modelsRow = editable && teamEdit
    ? <ModelsRow builders={builders} reviewer={planTeam?.members.find(member => member.role === 'reviewer') || null} counts={counts} addOptions={others} reviewerOptions={allOptions}
      canAdd={builders.length < builderLimit} onAdd={addModel}
      onRemove={removeModel}
      onReviewer={option => applyTeamMembers([...builders, ...(option ? [{ role: 'reviewer', agentId: option.agentId, model: option.model, label: option.label }] : [])])} />
    : null;
  return (
    <div className="orc-build" role="group" aria-label="Proposed plan" data-plan-awaiting={active ? '' : undefined}>
      <LeadSay model={model} label={modelLabel}>
        {step.text
          ? <div className="orc-reply orc-say-text"><LightweightMarkdown content={step.text} workspacePath={workspacePath} onFileClick={onFileClick} /></div>
          : <span className="orc-say-text">{tasks.length === 1 ? 'One task' : `${tasks.length} tasks`}</span>}
      </LeadSay>
      {active && <PlanActions onSend={onSend} startText={startText} buildStart={buildStart} runMode={planTeam && tasks.length > 1 ? { mode, onChange: setMode, sharedFolder } : null}
        autoRepair={repairOffered ? { on: repairOn, onChange: setAutoRepair } : null}
        lookOnly={lookOnlyOffered ? { on: lookOnlyOn, onChange: setLookOnly } : null} modelsRow={modelsRow} notice={notice} />}
      <TaskTree tasks={tasks} selectedKey={selectedKey} onSelect={onSelect} onClose={onClose} renderInline={() => null} lane={lane} leadModel={model} leadLabel={modelLabel} proposed />
      {editable && draft.length < MAX_PLAN_TASKS && <button type="button" className="orc-btn orc-add-task" onClick={addTask}>+ Add task</button>}
    </div>
  );
}

// Copies the lead thread's link. A zero-height sticky row keeps the button at the top of the canvas without shifting the steps.
function CopyThreadLink({ sessionId }) {
  const { state, copy } = useThreadLinkCopy();
  return (
    <div className="orc-copy-link"><div className="orc-copy-bar">
      {state === 'copied' && <span className="orc-copy-note" role="status">Link copied</span>}
      {state === 'failed' && <span className="orc-copy-note is-error" role="alert">Could not copy the link</span>}
      <button type="button" className="orc-copy-btn" aria-label="Copy link to this thread" title="Copy link to this thread" onClick={() => copy(sessionId)}>
        <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
          <path d="M10 14a4.5 4.5 0 0 0 6.4 0l3.1-3.1a4.5 4.5 0 0 0-6.4-6.4l-1 1" /><path d="M14 10a4.5 4.5 0 0 0-6.4 0l-3.1 3.1a4.5 4.5 0 0 0 6.4 6.4l1-1" />
        </svg>
      </button>
    </div></div>
  );
}

export const OrchestraView = memo(function OrchestraView({
  steps = [],
  model = '',
  isStreaming = false,
  onApprove,
  onReviewApproval,
  sessionId,
  requiresCleanup = false,
  isInterrupting = false,
  isApproving = false,
  approvalError = '',
  onSelect,
  selectedKey = null,
  workspacePath,
  onFileClick,
  flow = null,
  onSend,
  allowApprovalForSession = false,
  team = null,
  teamEdit = null,
  onOpenThread,
  modelLabel = '',
  sharedFolder = false,
}) {
  const modern = useServerSupports(ORCHESTRA_REVISIONS_API_LEVEL);
  const shellRef = useRef(null);
  const shellWidth = useElementWidth(shellRef);
  const docked = canvasDocks(shellWidth);
  const [dockNode, setDockNode] = useState(null);
  const dock = useMemo(() => ({ docked, node: dockNode }), [docked, dockNode]);
  // Closing a task's detail hands focus back to the task's panel.
  const closeDetail = () => {
    const key = selectedKey;
    onSelect?.(null);
    const panel = [...(shellRef.current?.querySelectorAll('.orc-hit[data-task-key]') || [])].find(node => node.dataset.taskKey === key);
    panel?.focus();
  };
  const handleKeyDown = event => {
    if (event.key !== 'Escape' || event.defaultPrevented || !selectedKey || event.target.closest?.('input, textarea, select')) return;
    event.preventDefault();
    closeDetail();
  };
  const [expanded, setExpanded] = useState(() => new Set());
  const { containerRef, autoScrollRef, handleScroll } = useConversationScroll({ deps: [steps, flow, isStreaming, expanded, selectedKey] });
  // A plan that waits for Start opens in view, with Start and Change plan on screen, instead of at the bottom.
  const awaitingPlan = !isStreaming && Boolean(flow?.cardKey) && steps.some(step => step.key === flow.cardKey && step.card?.type === 'plan');
  const noteScroll = useOpenAtPlan({ containerRef, autoScrollRef, sessionKey: sessionId, hasContent: steps.length > 0, awaitingPlan, isStreaming, content: steps });
  const toggleExpanded = key => setExpanded(current => {
    const next = new Set(current);
    if (next.has(key)) next.delete(key); else next.add(key);
    return next;
  });
  const visibleSteps = steps.filter(step => step.kind !== 'assistant' || step.text || step.card || step.streaming || step.cardPending
    || step.cards?.some(card => card.type === 'needs'));
  let lastAssistant = -1;
  visibleSteps.forEach((step, index) => { if (step.kind === 'assistant') lastAssistant = index; });

  const latestBuild = [...steps].reverse().find(step => step.kind === 'build');
  const latestBuildKey = latestBuild?.key;
  const selectFromMap = index => {
    const task = latestBuild?.tasks[index];
    if (!task) return;
    autoScrollRef.current = false;
    onSelect({ key: task.key, label: `Task ${index + 1} · ${task.title}` });
    requestAnimationFrame(() => {
      const detail = shellRef.current?.querySelector('.orc-detail');
      detail?.scrollIntoView?.({ block: 'nearest' });
      detail?.querySelector('textarea, button')?.focus({ preventScroll: true });
    });
  };
  const renderStep = (step, index) => {
    if (step.kind === 'error') return <div className="orc-start-error"><span className="orc-start-error-text">{step.text}</span></div>;
    if (step.kind === 'user' && isTeamResultsText(step.text)) return <ResultsHandover />;
    if (step.kind === 'user') {
      return (
        <div className="orc-you">
          {step.stepRef && <div className="orc-ref">Re: {step.stepRef}</div>}
          <div className="orc-you-text">{step.text}</div>
        </div>
      );
    }
    if (step.kind === 'assistant') {
      const latest = index === lastAssistant;
      const awaiting = Boolean(step.card) && flow?.cardKey === step.key && !isStreaming;
      const open = latest || awaiting || expanded.has(step.key);
      if (step.card?.type === 'plan' && open) {
        const request = visibleSteps.slice(0, index).reverse().find(item => item.kind === 'user');
        return <PlanProposal testBatch={Boolean(request?.text?.startsWith(TEST_PLAN_PREFIX))} step={step} active={awaiting && Boolean(onSend)} onSend={onSend} selectedKey={selectedKey} onSelect={onSelect} onClose={closeDetail}
          workspacePath={workspacePath} onFileClick={onFileClick} team={team} teamEdit={teamEdit} model={model} modelLabel={modelLabel} sharedFolder={sharedFolder} />;
      }
      const Card = step.card ? CARDS[step.card.type] : null;
      const needs = step.cards?.filter(card => card.type === 'needs').at(-1);
      if (!step.text && !Card && needs && !step.streaming) {
        return <div className="orc-node"><div className="orc-node-head"><OrchestraMark /><span>Orchestra</span></div><div className="orc-needs" role="status"><span className="orc-needs-label">Needs you</span>{needs.note}</div></div>;
      }
      const summary = step.card && !step.text ? CARD_SUMMARY[step.card.type](step.card) : firstLine(step.text);
      return (
        <div className={`orc-node${open ? '' : ' is-folded'}${awaiting ? ' is-awaiting' : ''}`}>
          {!latest && !awaiting && <button type="button" className="orc-hit" aria-expanded={open}
            aria-label={open ? 'Fold this Orchestra reply' : 'Open this Orchestra reply'} onClick={() => toggleExpanded(step.key)} />}
          <div className="orc-node-head"><OrchestraMark /><span>Orchestra</span>
            {!open ? <span className="orc-summary">{summary}</span>
              : awaiting ? <span className="orc-turn">Your turn</span> : model && <span className="orc-meta">{model}</span>}
          </div>
          {open && step.text && <div className="orc-reply"><LightweightMarkdown content={step.text} workspacePath={workspacePath} onFileClick={onFileClick} /></div>}
          {open && Card && <Card card={step.card} active={awaiting && Boolean(onSend)} onSend={onSend}
            contributions={step.card.type === 'done' && index > 0 ? doneContributions(visibleSteps[index - 1], runTeam(team, visibleSteps[index - 1].key === latestBuildKey)) : undefined}
            activity={step.card.type === 'done' && index > 0 ? handedOverActivity(visibleSteps[index - 1]) : undefined} />}
          {open && !step.text && !Card && <div className="orc-thinking">{step.cardPending ? 'Preparing options…' : 'Thinking…'}</div>}
        </div>
      );
    }
    if (step.kind === 'build') {
      return <BuildCanvas step={step} isStreaming={isStreaming} selectedKey={selectedKey} onSelect={onSelect} onClose={closeDetail} onSend={onSend}
        renderInline={inner => renderStep(inner, -1)} team={runTeam(team, step.key === latestBuildKey)} model={model} modelLabel={modelLabel} workspacePath={workspacePath} merge={index >= 0 && visibleSteps[index + 1] ? mergeCount(step, visibleSteps[index + 1]) : 0} />;
    }
    if (step.kind === 'work') {
      return (
        <div className="orc-work"><span className={`orc-dot is-${step.running ? 'running' : 'done'}`} /><span>{step.summary}</span></div>
      );
    }
    if (step.kind === 'approval' && specializedApproval(step.approval)) return <div className="orc-node orc-approval">
      {approvalError && <p className="orc-error" role="alert">{approvalError}</p>}
      <ApprovalReview key={step.approval.approvalId} approval={step.approval} sessionId={sessionId} onApprove={onApprove}
        onReview={onReviewApproval} disabled={isApproving || requiresCleanup || isInterrupting} isStreaming={isStreaming} />
    </div>;
    if (step.kind === 'approval') {
      return (
        <div className="orc-node orc-approval" role="group" aria-label="Approval needed">
          <div className="orc-node-head"><OrchestraMark /><span>Orchestra</span><span className="orc-meta">Needs your OK</span></div>
          <p className="orc-approval-text">{step.approval.description || step.approval.toolName}</p>
          {approvalTarget(step.approval) ? <code className="orc-code is-command">{approvalTarget(step.approval)}</code>
            : step.approval.toolName && <code className="orc-code">{step.approval.toolName}</code>}
          {approvalError && <p className="orc-error" role="alert">{approvalError}</p>}
          <ApprovalButtons approval={step.approval} approveLabel="Approve" rejectLabel="Deny" onApprove={onApprove} isApproving={isApproving}
            allowForSession={allowApprovalForSession && !step.approval.toolName?.startsWith('background_') && !step.approval.toolName?.startsWith('browser_')} />
        </div>
      );
    }
    const count = step.tasks.length;
    const settled = step.tasks.every(task => task.status === 'done' || task.status === 'failed');
    const forkState = step.needsApproval ? 'proposed' : settled ? '' : 'live';
    return (
      <div className="orc-branch">
        <Branches count={count} state={forkState} gap={16} />
        <div className="orc-cols" style={{ gridTemplateColumns: `repeat(${count}, minmax(0, 1fr))` }}>
          {step.tasks.map((task, taskIndex) => (
            <div className="orc-col" key={task.key}>
              <TaskCard task={task} number={taskIndex + 1} source={step.source} model={model}
                selected={selectedKey === task.key} onSelect={onSelect} />
            </div>
          ))}
        </div>
        {step.needsApproval && (
          <div className="orc-ask" role="group" aria-label="Approval needed">
            <p>Orchestra wants to run {step.source === 'subagent' ? (count === 1 ? 'a sub-agent' : `${count} sub-agents in parallel`) : count === 1 ? 'a read-only task' : `${count} read-only tasks in parallel`}{step.source === 'background' ? ' in the background' : ''}.</p>
            {step.approval?.description && <p className="orc-ask-detail">{step.approval.description}</p>}
            {approvalError && <p className="orc-error" role="alert">{approvalError}</p>}
            <ApprovalButtons approval={step.approval} approveLabel={count === 1 ? 'Run task' : `Run ${count} tasks`} rejectLabel="Not now" onApprove={onApprove} isApproving={isApproving} />
          </div>
        )}
        {settled && index >= 0 && index < visibleSteps.length - 1 && <Branches count={count} merge gap={16} />}
      </div>
    );
  };

  return (
    <DetailContext.Provider value={dock}>
    <div className="orc-shell" ref={shellRef} onKeyDown={handleKeyDown}>
    <section className="orchestra-view" aria-label="Orchestra canvas" ref={containerRef} onScroll={() => { if (!noteScroll()) handleScroll(); }}>
      {sessionId && <CopyThreadLink sessionId={sessionId} />}
      <div className="orc-inner">
        {modern && !getActiveEnvironment() && workspacePath && <OrchestraProjectMap workspacePath={workspacePath} sessionId={sessionId}
          currentRunId={team?.control?.runId} runStatus={team?.control?.status} onSelectTask={onSelect && latestBuild ? selectFromMap : null} onOpenThread={onOpenThread || team?.onOpenWorker} />}
        {steps.length === 0 ? (
          <div className="orc-empty">
            <OrchestraMark size={22} />
            <h2>What should we build?</h2>
            <p>Describe it below. In Orchestra, the conversation becomes steps on this canvas, and you can select any step to reply to it.</p>
          </div>
        ) : visibleSteps.map((step, index) => (
          <Fragment key={step.key}>
            {index > 0 && step.kind !== 'branch' && visibleSteps[index - 1].kind !== 'branch' && !(mergeCount(visibleSteps[index - 1], step) && mergesInline(visibleSteps[index - 1]))
              && <div className={`orc-link${mergeCount(visibleSteps[index - 1], step) ? ' is-done' : ''}`} />}
            {renderStep(step, index)}
          </Fragment>
        ))}
        {isStreaming && visibleSteps.length > 0 && visibleSteps[visibleSteps.length - 1].kind === 'user' && (
          <><div className="orc-link" /><div className="orc-node"><div className="orc-node-head"><OrchestraMark /><span>Orchestra</span></div><div className="orc-thinking">Thinking…</div></div></>
        )}
      </div>
    </section>
    {docked && selectedKey && <div className="orc-pane" ref={setDockNode} />}
    </div>
    </DetailContext.Provider>
  );
});
