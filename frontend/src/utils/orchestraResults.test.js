import { describe, expect, it } from 'vitest';
import {
  SMALL_CHANGE_FILES, SMALL_CHANGE_LINES, buildResultTiles, elapsedLabel, extractFindings, isSmallChange, mergeTurnChanges, mergedTotals, pickDiffLines, treemapLayout, reviewSummary } from './orchestraResults';

const file = (path, added, removed, extra = {}) => ({ path, status: 'M', added, removed, ...extra });
const entry = (path, added, removed, binary = false) => ({ path, added, removed, binary });
const turn = (from, to, files) => ({ from, to, files, added: files.reduce((sum, item) => sum + item.added, 0), removed: files.reduce((sum, item) => sum + item.removed, 0) });

describe('mergeTurnChanges', () => {
  it('adds one turn up and keeps its snapshot range', () => {
    expect(mergeTurnChanges({ t1: turn('aaa', 'bbb', [file('src/a.js', 4, 1), file('src/b.js', 2, 0)]) })).toEqual({
      files: [entry('src/a.js', 4, 1), entry('src/b.js', 2, 0)], added: 6, removed: 1, turnCount: 1, range: { from: 'aaa', to: 'bbb' },
    });
  });

  it('sums a file touched by several turns and orders the range by how the snapshots chain', () => {
    const merged = mergeTurnChanges({
      'z-late': turn('bbb', 'ccc', [file('src/a.js', 3, 3), file('README.md', 1, 0)]),
      'a-early': turn('aaa', 'bbb', [file('src/a.js', 2, 1)]),
    });
    expect([merged.files.map(item => [item.path, item.added, item.removed]), merged.added, merged.removed, merged.turnCount, merged.range]).toEqual([
      [['src/a.js', 5, 4], ['README.md', 1, 0]], 6, 4, 2, { from: 'aaa', to: 'ccc' },
    ]);
  });

  it('gives no range when the turns do not chain', () => {
    expect(mergeTurnChanges({ one: turn('a', 'b', [file('x', 1, 0)]), two: turn('c', 'd', [file('y', 1, 0)]) }).range).toBeNull();
  });

  it('gives an empty result for no turns, garbage or a turn without files', () => {
    const empty = { files: [], added: 0, removed: 0, turnCount: 0, range: null };
    expect([mergeTurnChanges(null), mergeTurnChanges({}), mergeTurnChanges({ t: { from: 'a', to: 'b', files: [] } }), mergeTurnChanges({ t: 5 })]).toEqual([empty, empty, empty, empty]);
  });

  it('marks a file binary when any turn did', () => {
    expect(mergeTurnChanges({ t: turn('a', 'b', [file('logo.png', 0, 0, { binary: true })]) }).files[0].binary).toBe(true);
  });
});

describe('isSmallChange', () => {
  it('is true for up to three files and under forty changed lines', () => {
    expect([
      isSmallChange({ fileCount: SMALL_CHANGE_FILES, added: 20, removed: SMALL_CHANGE_LINES - 21 }),
      isSmallChange({ fileCount: 4, added: 2, removed: 0 }),
      isSmallChange({ fileCount: 1, added: SMALL_CHANGE_LINES, removed: 0 }),
      isSmallChange({ fileCount: 0, added: 0, removed: 0 }),
    ]).toEqual([true, false, false, false]);
  });
});

describe('treemapLayout', () => {
  const area = block => block.w * block.h;
  const files = [file('rust/threadStore.rs', 200, 40), file('rust/cache.rs', 60, 0), file('rust/lib.rs', 10, 0), file('rust/threadStore_tests.rs', 40, 6), file('rust/old_scan.rs', 0, 30)];

  it('fills the whole square with blocks sized by the lines each file changed', () => {
    const blocks = treemapLayout(files);
    const total = 200 + 40 + 60 + 10 + 40 + 6 + 30;
    expect(blocks.map(block => [block.path, Math.round((area(block) / 10000) * total)])).toEqual([
      ['rust/threadStore.rs', 240], ['rust/cache.rs', 60], ['rust/threadStore_tests.rs', 46], ['rust/old_scan.rs', 30], ['rust/lib.rs', 10],
    ]);
  });

  it('keeps every block inside the square without overlaps', () => {
    const blocks = treemapLayout(files);
    const inside = blocks.every(block => block.x >= -1e-9 && block.y >= -1e-9 && block.x + block.w <= 100 + 1e-9 && block.y + block.h <= 100 + 1e-9);
    const overlap = blocks.some((a, i) => blocks.slice(i + 1).some(b => a.x < b.x + b.w - 1e-9 && b.x < a.x + a.w - 1e-9 && a.y < b.y + b.h - 1e-9 && b.y < a.y + a.h - 1e-9));
    expect([inside, overlap, Math.round(blocks.reduce((sum, block) => sum + area(block), 0))]).toEqual([true, false, 10000]);
  });

  it('tones a block by whether the file mostly added or mostly removed lines', () => {
    expect(Object.fromEntries(treemapLayout(files).map(block => [block.label, block.tone]))).toEqual({
      'threadStore.rs': 'add', 'cache.rs': 'add', 'lib.rs': 'add', 'threadStore_tests.rs': 'add', 'old_scan.rs': 'del',
    });
  });

  it('folds the smallest files into one "+N more" block past the limit', () => {
    const many = Array.from({ length: 9 }, (_, index) => file(`f${index}.js`, 10 - index, 0));
    const blocks = treemapLayout(many, { maxBlocks: 6 });
    expect([blocks.length, blocks.at(-1).label, blocks.at(-1).tone, blocks.at(-1).path]).toEqual([6, '+4 more', 'more', null]);
  });

  it('gives a file with no counted lines a visible block and handles an empty list', () => {
    expect([treemapLayout([]), treemapLayout([file('logo.png', 0, 0, { binary: true })]).map(block => [block.w, block.h])]).toEqual([[], [[100, 100]]]);
  });

  it('is the same every time for the same files', () => {
    expect(treemapLayout(files)).toEqual(treemapLayout([...files]));
  });
});

describe('pickDiffLines', () => {
  const patch = [
    'diff --git a/src/a.js b/src/a.js', 'index 111..222 100644', '--- a/src/a.js', '+++ b/src/a.js',
    '@@ -1,3 +1,3 @@', " import x from 'x';", '-// old note', '+// new note', ' keep',
    '@@ -20,4 +20,5 @@', '   before', '-  useEffect(() => refresh(), [list]);', '+  const listKey = ids.join("|");', '+  useEffect(() => refresh(), [listKey]);', '   after',
  ].join('\n');

  it('prefers real code over comment-only changes and returns the lines with their sign', () => {
    expect(pickDiffLines(patch)).toEqual({
      lines: [
        { kind: 'del', text: 'useEffect(() => refresh(), [list]);' },
        { kind: 'add', text: 'const listKey = ids.join("|");' },
        { kind: 'add', text: 'useEffect(() => refresh(), [listKey]);' },
      ],
      more: 2,
    });
  });

  it('falls back to comment lines when nothing else changed, and skips blank changes', () => {
    expect(pickDiffLines(['--- a/n', '+++ b/n', '@@ -1 +1 @@', '-// a', '+// b', '+', '-   '].join('\n'))).toEqual({
      lines: [{ kind: 'del', text: '// a' }, { kind: 'add', text: '// b' }], more: 0,
    });
  });

  it('does not take a deleted line that starts with dashes for a file header', () => {
    expect(pickDiffLines(['--- a/q.sql', '+++ b/q.sql', '@@ -1,2 +1,2 @@', '--- drop table', '+-- drop view'].join('\n')).lines).toEqual([
      { kind: 'del', text: '-- drop table' }, { kind: 'add', text: '-- drop view' },
    ]);
  });

  it('cuts a long line and caps the number of lines', () => {
    const long = `+${'x'.repeat(200)}`;
    const body = Array.from({ length: 9 }, (_, index) => `+line ${index}`);
    const picked = pickDiffLines(['@@ -0,0 +1,10 @@', long, ...body].join('\n'), { max: 4, width: 20 });
    expect([picked.lines.length, picked.lines[0].text, picked.more]).toEqual([4, `${'x'.repeat(19)}…`, 6]);
  });

  it('returns nothing for an empty or binary patch', () => {
    expect([pickDiffLines(''), pickDiffLines(undefined), pickDiffLines('Binary files a/x and b/x differ')]).toEqual(Array(3).fill({ lines: [], more: 0 }));
  });
});

describe('extractFindings', () => {
  it('takes the first three list items and counts them all', () => {
    expect(extractFindings('Here is what I found:\n\n- **Settings** read 4 times at boot\n- Fonts block `first paint`\n* [link](http://x) is slow\n1. Fourth thing\n')).toEqual({
      items: ['Settings read 4 times at boot', 'Fonts block first paint', 'link is slow'], count: 4, listed: true,
    });
  });

  it('reads numbered lists with brackets and ignores the intro line', () => {
    expect(extractFindings('Findings\n1) one\n2) two')).toEqual({ items: ['one', 'two'], count: 2, listed: true });
  });

  it('falls back to the first lines when the reply has no list, without claiming a count', () => {
    expect(extractFindings('# Report\n\nThe startup path is fine.\n\nNothing blocks paint.\nSecond line.\nThird.\nFourth.')).toEqual({
      items: ['The startup path is fine.', 'Nothing blocks paint.', 'Second line.'], count: 0, listed: false,
    });
  });

  it('is empty for an empty reply', () => {
    expect([extractFindings(''), extractFindings(undefined), extractFindings('```\ncode\n```')]).toEqual(Array(3).fill({ items: [], count: 0, listed: false }));
  });
});

describe('elapsedLabel', () => {
  const now = 1_000_000_000;
  it('counts seconds, minutes and hours from the start', () => {
    expect([elapsedLabel(now - 12_000, now), elapsedLabel(now - 4 * 60_000 - 20_000, now), elapsedLabel(now - 3_600_000 - 5 * 60_000, now), elapsedLabel(now - 100, now)]).toEqual(['12s', '4m', '1h 5m', '0s']);
  });
  it('says nothing without a start or with a start in the future', () => {
    expect([elapsedLabel(null, now), elapsedLabel(undefined, now), elapsedLabel(now + 5000, now)]).toEqual(['', '', '']);
  });
});

describe('buildResultTiles', () => {
  const idle = { state: 'done', merge: 'merged', mergeNote: '', error: '', skippedBecause: null, startedAt: null, reply: '' };
  const base = { tasks: [], control: { tasks: [], leftovers: [], lookOnly: false }, results: {}, workers: {}, failures: {}, labels: [], now: 10_000_000 };
  const task = (index, extra = {}) => ({ key: `k${index}`, index, title: `Task ${index}`, status: 'done', outcome: '', note: '', steps: 0, reply: '', error: '', ...extra });
  const ready = (files, extra = {}) => ({ status: 'ready', files, added: files.reduce((s, f) => s + f.added, 0), removed: files.reduce((s, f) => s + f.removed, 0), turnCount: 1, range: { from: 'a', to: 'b' }, lines: null, ...extra });
  const build = (tasks, infos, { control = {}, ...rest } = {}) => buildResultTiles({ ...base, tasks, ...rest, control: { ...base.control, tasks: infos.map(info => ({ ...idle, ...info })), ...control } });

  it('draws a big merged change as the map with its totals and merge state', () => {
    const [tile] = build([task(0)], [{}], { results: { 0: ready([file('a.rs', 200, 10), file('b.rs', 100, 5), file('c.rs', 30, 0), file('d.rs', 8, 0)]) }, labels: ['Sonnet'] });
    expect([tile.kind, tile.view, tile.added, tile.removed, tile.fileCount, tile.merge, tile.agent, tile.blocks.length]).toEqual(['changes', 'map', 338, 15, 4, 'merged', 'Sonnet', 4]);
  });

  it('draws a small change as its diff lines once they arrived, and as the map until then', () => {
    const files = [file('a.js', 3, 1)];
    const lines = { lines: [{ kind: 'del', text: 'a' }, { kind: 'add', text: 'b' }], more: 0 };
    const [early] = build([task(0)], [{}], { results: { 0: ready(files) } });
    const [late] = build([task(0)], [{}], { results: { 0: ready(files, { lines }) } });
    expect([early.view, late.view, late.lines]).toEqual(['map', 'diff', lines.lines]);
  });

  it('says a finished task is loading its picture before the changes arrive', () => {
    const [tile] = build([task(0)], [{}], { results: { 0: { status: 'loading' } } });
    expect([tile.kind, tile.view]).toEqual(['changes', 'loading']);
  });

  it('shows the reply of a finished task that changed nothing', () => {
    const [tile] = build([task(0, { reply: '**Checked** everything.\nAll fine.' })], [{}], { results: { 0: ready([]) } });
    expect([tile.kind, tile.headline, tile.view, tile.changes]).toEqual(['report', 'Checked everything.', 'plain', 'none']);
  });

  it('does not say a task changed nothing when its changes could not be read or were never asked for', () => {
    const [unreadable] = build([task(0)], [{}], { results: { 0: { status: 'error' } } });
    const [unasked] = build([task(0)], [{}]);
    expect([unreadable.kind, unreadable.changes, unasked.kind, unasked.changes]).toEqual(['report', 'unavailable', 'report', '']);
  });

  it('draws a look-only task as its first findings and never as a change', () => {
    const [tile] = build([task(0, { reply: '- one\n- two\n- three\n- four' })], [{ merge: 'pending' }], { control: { lookOnly: true }, results: { 0: ready([file('x', 1, 1)]) } });
    expect([tile.kind, tile.findings, tile.merge]).toEqual(['look', { items: ['one', 'two', 'three'], count: 4, listed: true }, '']);
  });

  it('uses the server reply when the worker has not reported one here', () => {
    const [tile] = build([task(0, { reply: '' })], [{ reply: '- from the server' }], { control: { lookOnly: true } });
    expect(tile.findings.items).toEqual(['from the server']);
  });

  it('draws a working task with its elapsed time and the counts the board has', () => {
    const [tile] = build([task(0, { status: 'working', note: 'Reading the CSS…', steps: 5 })], [{ state: 'working', startedAt: 10_000_000 - 4 * 60_000 }], { labels: ['Sonnet'] });
    expect([tile.kind, tile.elapsed, tile.note, tile.steps, tile.agent]).toEqual(['running', '4m', 'Reading the CSS…', 5, 'Sonnet']);
  });

  it('keeps a task that waits for an approval in the running tile', () => {
    const [tile] = build([task(0, { status: 'blocked', note: 'Waiting for your approval' })], [{ state: 'working' }]);
    expect([tile.kind, tile.note]).toEqual(['running', 'Waiting for your approval']);
  });

  it('draws a failed task with the first line of its error and what was kept', () => {
    const failed = task(0, { status: 'blocked', outcome: 'failed', error: 'Stopped: merge conflict in FEATURES.md\nmore detail' });
    const [kept] = build([failed], [{ state: 'failed', merge: 'pending' }], { control: { leftovers: [{ task: 0, id: 'w', path: '/p', branch: 'codex/task-1' }] } });
    const [onBranch] = build([failed], [{ state: 'failed', merge: 'pending', branch: 'codex/task-1-x' }], { results: { 0: ready([file('a', 1, 0), file('b', 1, 0)]) } });
    const [shared] = build([failed], [{ state: 'failed', merge: 'pending' }], { results: { 0: ready([file('a', 1, 0)]) } });
    expect([kept.kind, kept.error, kept.kept, onBranch.kept, shared.kept]).toEqual([
      'failed', 'Stopped: merge conflict in FEATURES.md', 'Changes kept on branch codex/task-1', '2 files changed, kept on branch codex/task-1-x', '1 file changed, kept in the shared folder',
    ]);
  });

  it('does not call work kept aside when a review that found a problem was already merged', () => {
    const failed = task(0, { status: 'blocked', outcome: 'failed', error: 'The reviewer found a problem.' });
    expect(build([failed], [{ state: 'failed', merge: 'merged', branch: 'codex/task-1-x' }], { results: { 0: ready([file('a', 1, 0)]) } })[0].kept).toBe('');
  });

  it('never says a failed task kept nothing, because an empty or missing answer proves nothing', () => {
    const failed = task(0, { status: 'blocked', outcome: 'failed', error: 'Timed out' });
    const tiles = [{ 0: ready([]) }, { 0: { status: 'error' } }, { 0: { status: 'loading' } }, {}].map(results => build([failed], [{ state: 'failed' }], { results })[0].kept);
    expect(tiles).toEqual(['', '', '', '']);
  });

  it('keeps no work note on a failed look-only task, which has nothing to keep', () => {
    const failed = task(0, { status: 'blocked', outcome: 'failed', error: 'Timed out' });
    expect(build([failed], [{ state: 'failed' }], { control: { lookOnly: true, leftovers: [{ task: 0, id: 'w', path: '/p', branch: 'b' }] }, results: { 0: ready([file('a', 1, 0)]) } })[0].kept).toBe('');
  });

  it('offers a retry on a failed task but not on one that only waits for an earlier failure', () => {
    const failed = task(0, { status: 'blocked', outcome: 'failed', error: 'Timed out' });
    const skipped = task(1, { status: 'blocked', outcome: 'skipped', error: 'Skipped because task 1 failed' });
    const [a, b] = build([failed, skipped], [{ state: 'failed' }, { state: 'skipped', skippedBecause: 0 }]);
    expect([a.canRetry, b.kind, b.canRetry]).toEqual([true, 'skipped', false]);
  });

  it('draws a waiting task as up next', () => {
    expect(build([task(0, { status: 'waiting' })], [{ state: 'waiting', merge: 'pending' }])[0].kind).toBe('waiting');
  });

  it('carries the merge note and a way to merge again when git refused', () => {
    const unmerged = task(0, { status: 'blocked', outcome: 'unmerged' });
    const [tile] = build([unmerged], [{ merge: 'notMerged' }], { results: { 0: ready([file('a', 3, 0)]) } });
    expect([tile.kind, tile.merge, tile.canMerge, tile.canRetry]).toEqual(['changes', 'notMerged', true, false]);
  });

  it('points at the worker thread and the diff only when they exist', () => {
    const [withBoth, without] = build([task(0), task(1)], [{}, {}], { workers: { 0: { sessionId: 'ss-a' } }, results: { 0: ready([file('a', 3, 0)]), 1: ready([file('b', 3, 0)], { range: null }) } });
    expect([withBoth.sessionId, withBoth.range, without.sessionId, without.range]).toEqual(['ss-a', { from: 'a', to: 'b' }, '', null]);
  });
});

describe('mergedTotals', () => {
  it('adds up only merged tasks and counts a file touched by two tasks once', () => {
    const tiles = [
      { kind: 'changes', merge: 'merged', added: 10, removed: 2, paths: ['a.js', 'b.js'] },
      { kind: 'changes', merge: 'merged', added: 5, removed: 1, paths: ['b.js', 'c.js'] },
      { kind: 'changes', merge: 'notMerged', added: 99, removed: 99, paths: ['z.js'] },
      { kind: 'look', merge: '', added: 0, removed: 0, paths: [] },
    ];
    expect(mergedTotals(tiles)).toEqual({ added: 15, removed: 3, fileCount: 3, taskCount: 2 });
  });

  it('is zero when nothing merged yet', () => {
    expect(mergedTotals([])).toEqual({ added: 0, removed: 0, fileCount: 0, taskCount: 0 });
  });
});

describe('reviewSummary', () => {
  const verdict = '{"verdict":"fail","evidence":"The title says helo."}';
  it.each([
    ['only a verdict', verdict, 'The title says helo.'],
    ['a report and a verdict', `I opened the page.\n\n${verdict}`, 'I opened the page.'],
    ['a report and a fenced verdict', `I opened the page.\n\`\`\`json\n${verdict}\n\`\`\``, 'I opened the page.'],
    ['a report that quotes a verdict in the middle', `It printed ${verdict} and stopped.`, `It printed ${verdict} and stopped.`],
    ['broken JSON', 'Done {"verdict": oops}', 'Done {"verdict": oops}'],
    ['a verdict without evidence', '{"verdict":"pass"}', '{"verdict":"pass"}'],
    ['nothing', undefined, ''],
  ])('reads %s', (_name, reply, expected) => { expect(reviewSummary(reply)).toBe(expected); });
});
