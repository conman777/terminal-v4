# Orchestra teams

Orchestra mode turns a thread into a planning canvas. With a team, the thread is the
**lead**: it plans, each task goes to its own **worker** thread on the model the user
picked for that team member, and the lead checks the combined result.

The server runs the team. Closing the tab, locking the phone or switching devices does
not stop it, and every device shows the same progress.

## The message protocol

The frontend owns the conversation protocol (`frontend/src/utils/orchestraTeam.js`,
`orchestraMode.js`, `orchestraGraph.js`, `orchestraCards.js`):

- Each Orchestra message carries hidden lead instructions in an `<orchestra-mode>` block.
  With a team, the block ends with a `Team: {...}` line listing the members.
- The lead proposes a ```` ```orchestra ```` plan card. Tasks marked `"parallel": true`
  next to each other form one **wave**; every other task is a wave of its own.
- Starting the plan sends `TEAM_START_TEXT` (with an `<orchestra-plan-edits>` block when
  the user edited the tasks).
- At the end the lead receives one message starting with `TEAM_RESULTS_PREFIX`, with a
  `Task N · title (member)` block per task, followed by the same instructions block.

`rust/crates/api/src/orchestra/plan.rs` and `text.rs` mirror this protocol on the server;
keep them in step with the frontend when either changes.

## How a run works

1. When the canvas shows a started team plan that is not finished, it calls
   `POST /api/orchestra/runs {leadId}`. The server reads the team, the tasks (edited
   ones win), the request and the instructions block from the lead's **stored history**
   and starts a run keyed on the start message's position, so repeated calls from any
   device return the same run. A plan whose results already reached the lead (for
   example from the earlier browser-run teams) is refused.
2. The coordinator (`rust/crates/api/src/orchestra.rs`) runs the waves in order. For each
   task it creates a worker thread on the member's provider and model
   (`Task N · title`), links it to the lead in thread lineage, sets Claude workers in
   Auto-edit to Supervised (Claude refuses commands in Auto-edit without asking) and
   sends the worker prompt.
3. It watches the workers through their session event streams. A turn counts as over only
   on an explicit end event (`turn_completed`, Claude's `session_ended`, or V4's idle
   status). It is done when it ended successfully with an assistant reply. A 60-second
   recheck is only a safety net.
4. When every wave has finished, it waits until the lead is not busy, sets a Claude lead
   in Auto-edit to Supervised, and sends the results message once.

Approvals still happen in the browser: the canvas follows each worker's own thread and
shows its approval cards. Retrying a failed or skipped task
(`POST /api/orchestra/runs/{id}/tasks/{index}/retry`) starts a new worker for it, which
replaces the old one in thread lineage, and the lead gets the results again afterwards.

The canvas reads runs from `GET /api/orchestra/runs?leadId=…`. It refreshes every 10
seconds while the page is visible and the run is still going, never while the page is
hidden, again when the page becomes visible, and shortly after a worker it follows finishes.

## Worker isolation

When the lead's folder is a Git project on a branch with at least one commit, each task
gets its own managed worktree (the same kind as Git & worktrees). Its branch is named
after the task (`codex/task-2-add-editing-<id>`), and it is cut from the lead's branch as
it stands when the task's wave starts. Workers run in the matching folder inside their
worktree, and their prompt tells them not to switch branches or commit.

When a wave finishes, the coordinator handles each finished task in plan order. It
commits what the worker left in its worktree (`Task N: title`) and merges the branch
into the lead's checkout with `git merge --no-ff`. Repository hooks are skipped for these
automatic commits and merges. After a clean merge the worktree and its branch are removed.
The next wave therefore starts from the merged result.

If Git refuses a merge (a conflict, local changes in the way, or the lead's folder having
moved to another branch), the coordinator never forces it:

- it aborts the merge, so the lead's branch is unchanged;
- it records a **needs-attention** item naming the files and where the work is kept;
- it marks the remaining tasks skipped and leaves other unmerged worktrees in place;
- it reports to the lead straight away, listing the needs-attention items after the task
  results.

Folders that are not Git projects, are on a detached HEAD or have no commits fall back to
the shared folder. There, tasks run one at a time, and the worker prompt says the folder is
shared.

## Saved state and restarts

Each run is saved before every step under
`$TERMINAL_DATA_DIR/orchestra-runs/<sha256(owner)>/<run>.json`, owner-private. A saved
run holds the task states, worker ids, the request id of every prompt and of the results
message, worktrees, merge states and needs-attention items. Request ids are saved before
sending and reused, and the coordinator first checks whether the message already arrived,
so a crash between steps does not create a second worker or send twice. One narrow gap
remains: a crash between a worker being created and its id being saved can leave one
extra, unprompted worker thread.

On startup (`start_services`) unfinished runs resume:

- Workers that were still busy did not survive the restart, because agent processes are
  stopped. Their tasks become failed ("Stopped when the server restarted.") and the run
  becomes **interrupted**. Nothing more starts until the user retries those tasks.
- A run that was between steps (starting a task, merging, or waiting to report) carries on.

`shutdown_services` stops the coordinator first, so it never reads the sessions shutting
down as failed work.

## Tests

- `rust/crates/api/src/orchestra/tests.rs` covers the plan protocol, wave ordering, worker
  outcomes, the results format, shared-folder runs, worktree merges, merge conflicts,
  restart recovery, start failures, a busy lead, owner scoping and the routes.
- `frontend/src/hooks/useOrchestraTeam.test.jsx` covers the viewer: starting a run once,
  mapping states, retries and visibility-aware refreshes.
