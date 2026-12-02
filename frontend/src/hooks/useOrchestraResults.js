import { useEffect, useMemo, useRef, useState } from 'react';
import { apiGet } from '../utils/api';
import { isSmallChange, mergeTurnChanges, pickDiffLines } from '../utils/orchestraResults';

const EMPTY = {};

const wantsChanges = (task, sessionId, lookOnly) => Boolean(sessionId) && (task.state === 'failed' || (task.state === 'done' && !lookOnly));

// The most-changed text file of a change: the one whose lines tell the story on a small tile.
const biggestTextFile = files => files.filter(file => !file.binary).sort((a, b) => b.added + b.removed - (a.added + a.removed))[0];

// The snapshots a turn is compared on live in the repository's object store, which the lead's folder shares
// with every task worktree, so the lead's folder can still show a diff after a clean merge removed the worktree.
async function loadLines(workspacePath, merged) {
  const file = biggestTextFile(merged.files);
  if (!workspacePath || !merged.range || !file) return null;
  try {
    const query = new URLSearchParams({ path: workspacePath, mode: 'turn', from: merged.range.from, to: merged.range.to, file: file.path });
    const diff = await apiGet(`/api/workspace/git/diff?${query}`);
    const picked = pickDiffLines(diff?.patch);
    return picked.lines.length ? picked : null;
  } catch {
    return null;
  }
}

// What each finished (or failed) worker changed, keyed by task index. A task is fetched once when it
// finishes and again only when its own state or merge state changes: no timers, no polling. The previous
// answer stays in place while a refetch is out, so a tile never blinks back to "loading".
export function useOrchestraResults({ tasks, workers, workspacePath, lookOnly = false }) {
  const [stored, setStored] = useState(EMPTY);
  const asked = useRef(new Map());
  const alive = useRef(true);
  useEffect(() => { alive.current = true; return () => { alive.current = false; }; }, []);

  const wanted = useMemo(() => tasks.flatMap((task, index) => {
    const sessionId = workers?.[index]?.sessionId || '';
    return wantsChanges(task, sessionId, lookOnly) ? [{ index, sessionId, key: `${sessionId}|${task.state}|${task.merge || ''}` }] : [];
  }), [tasks, workers, lookOnly]);
  const signature = wanted.map(item => `${item.index}:${item.key}`).join('\n');

  useEffect(() => {
    for (const { index, sessionId, key } of wanted) {
      if (asked.current.get(index) === key) continue;
      asked.current.set(index, key);
      const commit = value => {
        if (alive.current && asked.current.get(index) === key) setStored(current => ({ ...current, [index]: { sessionId, ...value } }));
      };
      apiGet(`/api/structured/sessions/${encodeURIComponent(sessionId)}/turn-changes`)
        .then(async data => {
          const merged = mergeTurnChanges(data?.turns);
          commit({ status: 'ready', ...merged, lines: isSmallChange({ fileCount: merged.files.length, added: merged.added, removed: merged.removed }) ? await loadLines(workspacePath, merged) : null });
        })
        .catch(() => {
          if (alive.current && asked.current.get(index) === key) setStored(current => (current[index]?.sessionId === sessionId ? current : { ...current, [index]: { sessionId, status: 'error' } }));
        });
    }
    // Eslint cannot see that `wanted` is a function of `signature` plus the inputs that rebuild it.
  }, [signature, workspacePath]); // eslint-disable-line react-hooks/exhaustive-deps

  return useMemo(() => Object.fromEntries(wanted.map(({ index, sessionId }) => {
    const known = stored[index];
    return [index, known && known.sessionId === sessionId ? known : { status: 'loading', sessionId }];
  })), [wanted, stored]);
}
