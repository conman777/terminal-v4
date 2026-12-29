// How the Orchestra board scales: the run modes that decide which tasks run together, the one-line
// progress summary, and when a wave of tasks becomes a grid or the detail pane docks beside the canvas.

export const RUN_MODES = [
  { id: 'sequential', label: 'One at a time' },
  { id: 'smart', label: 'Smart order' },
  { id: 'parallel', label: 'All at once' },
];

// The `parallel` flag of every task under a run mode. `tasks` carry the lead's own flag and the role of
// the member that runs each one. "All at once" still lets a final reviewer check everything on its own.
export function runModeFlags(mode, tasks) {
  if (mode === 'sequential') return tasks.map(() => false);
  if (mode === 'parallel') {
    const reviewsLast = tasks.length > 1 && tasks.at(-1).role === 'reviewer';
    return tasks.map((_, index) => !(reviewsLast && index === tasks.length - 1));
  }
  return tasks.map(task => Boolean(task.parallel));
}

export function taskCounts(tasks) {
  const counts = { total: tasks.length, done: 0, working: 0, waiting: 0, blocked: 0, unmerged: 0, skipped: 0, failed: 0 };
  for (const task of tasks) {
    if (task.status === 'done') counts.done += 1;
    else if (task.status === 'working') counts.working += 1;
    else if (task.status === 'blocked') counts[task.outcome || 'blocked'] += 1;
    else counts.waiting += 1;
  }
  return counts;
}

export function progressSummary({ total, done, working, waiting, blocked, unmerged, skipped, failed }) {
  return [`${done} of ${total} done`, working && `${working} working`, waiting && `${waiting} waiting`, blocked && `${blocked} blocked`,
    unmerged && `${unmerged} not merged`, skipped && `${skipped} skipped`, failed && `${failed} failed`]
    .filter(Boolean).join(' · ');
}

// Up to three tasks branch out of the line above them; a bigger wave is a wrapping grid fed by one line.
export const FORK_MAX = 3;
export const waveLayout = count => (count > FORK_MAX ? 'grid' : 'fork');

// The detail pane sits beside the canvas once the canvas is this wide; narrower, it opens under the task.
export const DOCK_MIN_WIDTH = 900;
export const canvasDocks = width => width >= DOCK_MIN_WIDTH;
