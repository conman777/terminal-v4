// The Orchestra results wall: what each task's tile shows once the task has something to show. All of it
// is derived from data the board already has (the run's tasks, the worker snapshots) plus the files each
// worker's turns changed (`GET /api/structured/sessions/{id}/turn-changes`), so nothing here needs a server change.

export const SMALL_CHANGE_FILES = 3;
export const SMALL_CHANGE_LINES = 40;
const MAP_BLOCKS = 6;
const MAP_ASPECT = 2.6;
const DIFF_LINES = 6;
const DIFF_WIDTH = 64;
const FINDINGS = 3;
const FINDING_WIDTH = 140;

const asNumber = value => (Number.isFinite(value) ? value : 0);
const baseName = path => String(path).split('/').filter(Boolean).pop() || String(path);
const cut = (text, width) => (text.length > width ? `${text.slice(0, width - 1)}…` : text);

// The turns after the first one have a `from` that is the snapshot the turn before ended on, so the range
// from the first turn's start to the last turn's end is found by following that chain. The route returns
// the turns unordered; when they do not chain the range is unknown.
function chainRange(turns) {
  if (turns.length === 1) return { from: turns[0].from, to: turns[0].to };
  const ends = new Set(turns.map(item => item.to));
  const starts = turns.filter(item => !ends.has(item.from));
  if (starts.length !== 1) return null;
  const seen = new Set();
  let current = starts[0];
  while (current && !seen.has(current)) {
    seen.add(current);
    const next = turns.find(item => item !== current && item.from === current.to && !seen.has(item));
    if (!next) break;
    current = next;
  }
  return seen.size === turns.length ? { from: starts[0].from, to: current.to } : null;
}

// Everything one worker changed, from the `turns` object the route answers with: one entry per file
// (counts summed across turns), the totals, and the snapshot range the diff pane can open.
export function mergeTurnChanges(turns) {
  const list = Object.values(turns && typeof turns === 'object' ? turns : {}).filter(item => item && Array.isArray(item.files) && item.files.length);
  const byPath = new Map();
  for (const item of list) {
    for (const entry of item.files) {
      if (typeof entry?.path !== 'string') continue;
      const known = byPath.get(entry.path) || { path: entry.path, added: 0, removed: 0, binary: false };
      known.added += asNumber(entry.added);
      known.removed += asNumber(entry.removed);
      known.binary = known.binary || entry.binary === true;
      byPath.set(entry.path, known);
    }
  }
  const files = [...byPath.values()];
  return {
    files,
    added: files.reduce((sum, entry) => sum + entry.added, 0),
    removed: files.reduce((sum, entry) => sum + entry.removed, 0),
    turnCount: list.length,
    range: list.length ? chainRange(list) : null,
  };
}

// A change this small is better shown as its own lines than as a map.
export const isSmallChange = ({ fileCount, added, removed }) => fileCount >= 1 && fileCount <= SMALL_CHANGE_FILES && added + removed < SMALL_CHANGE_LINES;

// Splits the weights of `items` (kept in order) into two runs of nearly equal weight.
function balancedSplit(items) {
  const total = items.reduce((sum, item) => sum + item.weight, 0);
  let left = 0;
  let best = { at: 1, gap: Infinity };
  for (let at = 1; at < items.length; at += 1) {
    left += items[at - 1].weight;
    const gap = Math.abs(total / 2 - left);
    if (gap < best.gap) best = { at, gap };
  }
  return best.at;
}

function placeBlocks(items, rect) {
  if (items.length === 1) return [{ ...items[0], ...rect }];
  const at = balancedSplit(items);
  const [first, second] = [items.slice(0, at), items.slice(at)];
  const share = first.reduce((sum, item) => sum + item.weight, 0) / items.reduce((sum, item) => sum + item.weight, 0);
  if (rect.w * MAP_ASPECT >= rect.h) {
    const width = rect.w * share;
    return [...placeBlocks(first, { ...rect, w: width }), ...placeBlocks(second, { ...rect, x: rect.x + width, w: rect.w - width })];
  }
  const height = rect.h * share;
  return [...placeBlocks(first, { ...rect, h: height }), ...placeBlocks(second, { ...rect, y: rect.y + height, h: rect.h - height })];
}

// "Where it changed": one block per file in a 100 × 100 square, each as large as the lines it changed,
// the biggest first. Past `maxBlocks` the smallest files share one "+N more" block.
export function treemapLayout(files, { maxBlocks = MAP_BLOCKS } = {}) {
  const items = files
    .map(entry => ({ path: entry.path, label: baseName(entry.path), tone: asNumber(entry.removed) > asNumber(entry.added) ? 'del' : 'add', weight: Math.max(1, asNumber(entry.added) + asNumber(entry.removed)) }))
    .sort((a, b) => b.weight - a.weight);
  if (!items.length) return [];
  const shown = items.length > maxBlocks
    ? [...items.slice(0, maxBlocks - 1), { path: null, label: `+${items.length - maxBlocks + 1} more`, tone: 'more', weight: items.slice(maxBlocks - 1).reduce((sum, item) => sum + item.weight, 0) }]
    : items;
  return placeBlocks(shown, { x: 0, y: 0, w: 100, h: 100 });
}

const COMMENT_ONLY = /^(\/\/|\/\*|\*|#(?!include)|<!--)/;
const IMPORT_LINE = /^(import\s|#include\b|(const|let|var)\s+.*=\s*require\()/;

// The lines of a unified diff worth showing on a small tile: real code over comments, imports and blank
// lines, from the hunk with the most such lines first. `more` is how many changed lines are left out.
export function pickDiffLines(patch, { max = DIFF_LINES, width = DIFF_WIDTH } = {}) {
  const hunks = [];
  let inHunk = false;
  for (const raw of String(patch || '').split('\n')) {
    const line = raw.replace(/\r$/, '');
    if (line.startsWith('diff --git ')) { inHunk = false; continue; }
    if (line.startsWith('@@')) { hunks.push([]); inHunk = true; continue; }
    if (!inHunk || (line[0] !== '+' && line[0] !== '-')) continue;
    const text = line.slice(1).trim();
    if (text) hunks.at(-1).push({ kind: line[0] === '+' ? 'add' : 'del', text });
  }
  const total = hunks.reduce((sum, hunk) => sum + hunk.length, 0);
  const important = line => !COMMENT_ONLY.test(line.text) && !IMPORT_LINE.test(line.text);
  const anyImportant = hunks.some(hunk => hunk.some(important));
  const wanted = anyImportant ? hunks.map(hunk => hunk.filter(important)) : hunks;
  const best = wanted.reduce((pick, hunk, index) => (hunk.length > (wanted[pick]?.length ?? -1) ? index : pick), 0);
  const ordered = wanted.length ? [wanted[best], ...wanted.filter((_, index) => index !== best)] : [];
  const lines = ordered.flat().slice(0, max).map(line => ({ kind: line.kind, text: cut(line.text, width) }));
  return { lines, more: total - lines.length };
}

const LIST_ITEM = /^\s*(?:[-*•●]|\d+[.)])\s+(\S.*)$/;

function plain(text) {
  return text
    .replace(/\[([^\]]*)\]\([^)]*\)/g, '$1')
    .replace(/(\*\*|__|`)/g, '')
    .replace(/^\[[ xX]\]\s*/, '')
    .trim();
}

// What a look-only task found: its first three list items and how many there are. A reply with no list
// shows its first lines instead and gives no count, since lines are not findings.
export function extractFindings(reply) {
  const lines = String(reply || '').split('\n');
  const listed = [];
  const prose = [];
  let fenced = false;
  for (const line of lines) {
    if (line.trim().startsWith('```')) { fenced = !fenced; continue; }
    if (fenced) continue;
    const item = LIST_ITEM.exec(line);
    if (item) listed.push(plain(item[1]));
    else if (line.trim() && !line.trim().startsWith('#')) prose.push(plain(line));
  }
  if (listed.length) return { items: listed.slice(0, FINDINGS).map(text => cut(text, FINDING_WIDTH)), count: listed.length, listed: true };
  return { items: prose.slice(0, FINDINGS).map(text => cut(text, FINDING_WIDTH)), count: 0, listed: false };
}

// "12s", "4m", "1h 5m": how long a task has been running, from a clock the caller passes in.
export function elapsedLabel(startedAt, now) {
  if (!Number.isFinite(startedAt) || !Number.isFinite(now) || now < startedAt) return '';
  const seconds = Math.floor((now - startedAt) / 1000);
  if (seconds < 60) return `${seconds}s`;
  const minutes = Math.floor(seconds / 60);
  if (minutes < 60) return `${minutes}m`;
  return minutes % 60 ? `${Math.floor(minutes / 60)}h ${minutes % 60}m` : `${Math.floor(minutes / 60)}h`;
}

// A task can be retried unless it only waits for an earlier task's failure (that one comes back by itself
// when its cause is retried). Shared with the task lane so the tile and the lane always agree.
export function canRetryTask({ info, failure, workerFailed = false }) {
  const dependent = info?.state === 'skipped' && info.skippedBecause != null;
  return !dependent && (Boolean(failure) || info?.state === 'failed' || workerFailed || info?.state === 'skipped');
}

const firstText = text => cut(String(text || '').split('\n').map(line => plain(line.replace(/^#+\s*/, ''))).find(Boolean) || '', 160);
const pluralFiles = count => (count === 1 ? '1 file' : `${count} files`);

// Only says what the data shows: a leftover worktree is listed because it holds work, and recorded changed
// files are kept in the task's branch (or, with no worktree, in the shared folder). An empty or missing
// answer proves nothing about a task that stopped, so it says nothing.
function keptNote({ leftover, result, branch }) {
  if (leftover) return `Changes kept on branch ${leftover.branch}`;
  if (result?.status !== 'ready' || !result.files.length) return '';
  return `${pluralFiles(result.files.length)} changed, kept ${branch ? `on branch ${branch}` : 'in the shared folder'}`;
}

// A reviewer ends its report with a JSON verdict for the server. People read the report without it, or
// the verdict's evidence when there is no other text.
export function reviewSummary(reply) {
  const text = String(reply || '').trim();
  const match = /(?:```(?:json)?\s*)?(\{[^{}]*"verdict"[\s\S]*\})(?:\s*```)?$/.exec(text);
  if (!match) return text;
  try {
    const { evidence } = JSON.parse(match[1]);
    return text.slice(0, match.index).trim() || (typeof evidence === 'string' && evidence.trim()) || text;
  } catch {
    return text;
  }
}

// One tile per task. `tasks` are the board's tasks (status, note, reply, steps), `control` the server run
// (per-task state, merge, startedAt), `results` the changes fetched for each finished worker.
export function buildResultTiles({ tasks, control, results = {}, workers = {}, failures = {}, labels = [], now }) {
  return tasks.map(task => {
    const { index } = task;
    const info = control?.tasks?.[index] || {};
    const result = results[index];
    const lookOnly = control?.lookOnly === true;
    const failure = failures[index];
    const files = result?.status === 'ready' ? result.files : [];
    const base = {
      key: task.key, index, number: index + 1, title: task.title, agent: labels[index] || '', sessionId: workers[index]?.sessionId || '',
      kind: 'waiting', merge: '', canRetry: false, canMerge: false, added: 0, removed: 0, fileCount: 0, paths: [], range: null, view: 'plain',
    };
    if (info.state === 'skipped' || (task.status === 'blocked' && task.outcome === 'skipped')) {
      return { ...base, kind: 'skipped', error: firstText(task.error || info.error || failure), canRetry: canRetryTask({ info, failure }) };
    }
    if (task.outcome === 'failed' || info.state === 'failed' || failure) {
      const leftover = control?.leftovers?.find(item => item.task === index);
      const kept = lookOnly || info.merge === 'merged' ? '' : keptNote({ leftover, result, branch: info.branch });
      return { ...base, kind: 'failed', error: firstText(task.error || info.error || failure), kept, canRetry: canRetryTask({ info, failure, workerFailed: task.outcome === 'failed' }) };
    }
    const unmerged = task.outcome === 'unmerged';
    if (task.status === 'working' || (task.status === 'blocked' && !unmerged)) {
      return { ...base, kind: 'running', elapsed: elapsedLabel(info.startedAt, now), note: task.note || '', steps: task.steps || 0 };
    }
    if (task.status !== 'done' && !unmerged) return base;
    const reply = task.reply || info.reply || '';
    if (lookOnly) {
      const verdict = /^QA (PASS|ISSUE|BLOCKED) \| ([^\r\n]{1,160})\r?(?:\n|$)/.exec(reply.trim());
      const report = verdict ? { status: verdict[1], summary: verdict[2].trim() } : null;
      return { ...base, kind: 'look', findings: extractFindings(reply), ...(report && { report }) };
    }
    if (result?.status === 'loading' && !result.files) return { ...base, kind: 'changes', view: 'loading' };
    if (!files.length) return { ...base, kind: 'report', headline: firstText(reply), changes: result?.status === 'ready' ? 'none' : result?.status === 'error' ? 'unavailable' : '' };
    const small = isSmallChange({ fileCount: files.length, added: result.added, removed: result.removed });
    const picked = small ? result.lines : null;
    return {
      ...base, kind: 'changes', added: result.added, removed: result.removed, fileCount: files.length, paths: files.map(entry => entry.path), range: result.range || null,
      merge: info.merge || '', canMerge: info.merge === 'notMerged',
      ...(picked?.lines?.length ? { view: 'diff', lines: picked.lines, moreLines: picked.more } : { view: 'map', blocks: treemapLayout(files) }),
    };
  });
}

// "All merged so far": only what git actually merged, with a file touched by two tasks counted once.
export function mergedTotals(tiles) {
  const merged = tiles.filter(tile => tile.kind === 'changes' && tile.merge === 'merged');
  return {
    added: merged.reduce((sum, tile) => sum + tile.added, 0),
    removed: merged.reduce((sum, tile) => sum + tile.removed, 0),
    fileCount: new Set(merged.flatMap(tile => tile.paths)).size,
    taskCount: merged.length,
  };
}
