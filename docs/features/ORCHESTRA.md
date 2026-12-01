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
- The lead proposes a ```` ```orchestra ```` plan card of up to 12 tasks. Tasks marked
  `"parallel": true` next to each other form one **wave**; every other task is a wave of its own.
- Starting the plan sends `TEAM_START_TEXT` (with an `<orchestra-plan-edits>` block when
  the user edited the tasks).
- At the end the lead receives one message starting with `TEAM_RESULTS_PREFIX`, with a
  `Task N · title (member)` block per task, followed by the same instructions block.

`rust/crates/api/src/orchestra/plan.rs` and `text.rs` mirror this protocol on the server;
keep them in step with the frontend when either changes.

## The team

A team is up to **8 builders** (`builder-1` … `builder-8`) and at most one `reviewer`, each on any
agent and model the user picked, and any task can go to any member. The cap lives in two places that
must agree: `MAX_TEAM_BUILDERS` in `frontend/src/utils/orchestraTeam.js` (also used by the team
picker) and `MAX_BUILDERS` in `rust/crates/api/src/orchestra/plan.rs`. A server older than the
frontend still reads only 4 builders and hands the others' tasks to the first four by turns, so
update the API binary together with the frontend. The per-task model menu in the proposed plan
lists every member (see "Changing the team in a thread").

The lead line on the canvas shows the model the way the team picker names it
(`Agent · Model`, from the agent catalog), and falls back to the raw model id.

## Changing the team in a thread

The team is not only chosen on the new-thread screen. While a plan is proposed and waiting for
Start, the canvas lets the user change it:

- **Models row**: between the Start row and the tasks, a "Models" row with one chip per builder model
  in play (colour square, name, "· 2 tasks", and an × that removes it), a dashed "+ Add model" chip
  that lists the models not yet in use, and on the right "Checked by" with the reviewer's model and a
  menu to change it ("No check" clears it). With no team it shows only the label and "+ Add model".
  The × is absent on the last builder, so a plan that has a team keeps one. At the in-thread builder
  limit (4, see below) "+ Add model" is hidden. This replaces the old "Team · N" button and popover;
  `OrchestraTeamPicker` is still used on the new-thread screen.
- **The model in a task's header is the button** (name "Model for task 1: Claude · Sonnet 5.5"). Its
  menu lists the models already in use with a muted task count on the right and a tick on the task's
  current one, then a divider and every other available conversation model (the options of
  `teamModelOptions(agents)`, from the catalog the pane already loads for the lead's label), then a
  divider and "Use <model> for every task" (every builder task goes to this model; shown only when
  some builder task is elsewhere). A checker on the same model as a builder is listed too, marked
  "· checks", so a task can still go back to it. No `builder-1` / `reviewer` names appear in the UI.
  Picking a model that is not a member adds it as the last builder (an identical member is reused,
  never copied) and gives the task to it; at the in-thread limit a short message appears instead (see
  "A server older than the frontend" below for why that limit is 4, not 8). Tasks that name no member
  are pinned to the member they show as soon as a team exists, so adding a builder never moves them.
  The menu opens in place under the header, never in a portal. "Lead does it" is offered only while
  the team is empty: with a team, the server hands every task to a member (`member_for`), so a
  per-task lead option would be a promise it cannot keep. Adding the first model to a plan that had
  no team moves the whole plan onto the team, and a muted line says so.
- **Task "···" menu** at the right of the header: "Edit task" (opens the title and brief fields; reads
  "Done editing" while open), "Run alongside the task before" (the parallel flag, with a tick when
  on) and, below a divider, "Remove task" (hidden for the only task). While a plan is proposed the
  header shows no "Up next" state; started tasks keep their state and stay read-only.
- **Removing a model** (the × on its chip) reassigns its tasks by member identity (agent and model),
  not by position, because builders are renumbered: tasks follow their model. A removed model's tasks
  go to the first builder that is left (the chip's × is absent on the last one), and one muted line
  names what moved. Changes made in another pane still go through `reassignAgents` (the builder that
  took the member's place, reviewer tasks to the first builder, the lead when none is left).

How it reaches the server: no new message or endpoint. Every Orchestra message already carries the
team in the hidden `Team:` line, and the server takes the latest `Team:` line at or before the start
message, the start message included (`started_plan`). The frontend sends every message with the
thread's effective team (the edited one, else the team in its history), so the start message carries
the edited team, and the tasks' member names come from the `<orchestra-plan-edits>` block. The start
is the bare `TEAM_START_TEXT` only when neither the team nor any task changed; otherwise the edits
block names every task's member explicitly, so the server never guesses from positions. A test in
`orchestra/tests.rs` pins that the start message's team wins over the one the plan was proposed for.

Where the edit lives before Start: per thread in this browser's `localStorage`
(`terminalV4OrchestraThreadTeams`, `utils/orchestraThreadTeam.js`, read through
`useOrchestraThreadTeam`), so a reload or another pane on the same browser shows the same team. It is
an override of the team in the thread's history: once any message carries the edited team the
history agrees and the override is dropped, and the override is ignored when the history's team
changed under it. Another device sees the edit only from the next message on. Which task is on which
member before Start is not stored; after a reload the tasks follow the team by model.

Models are fixed once the plan starts: the Models row and the task menus are shown only while the
plan waits for Start.

A server older than the frontend: the team and the edits reach it the same way, so it runs
whatever the start message says, with one difference: it reads only 4 builders. With 5 to 8
builders it hands the tasks of builders 5 to 8 to the first four by turns, which is not the model
the canvas shows. So the canvas adds builders to a thread's team only up to
`IN_THREAD_BUILDER_LIMIT` (4, in `utils/orchestraTeam.js`); raise it to `MAX_TEAM_BUILDERS` once the
API binary is rebuilt. The new-thread screen still allows 8, so rebuild the binary before using more
than 4 builders there.

A thread that already has a team cannot go back to no team: a message without a `Team:` line does
not cancel an earlier one (the canvas and the server both keep looking back), so the Models row
refuses to remove the last builder there.

## The board

The canvas draws the plan as a tree of task panels (model, role, state, a title and step
segments). It scales to a full plan:

- A wave of up to three tasks branches out of the line above it, as before. A **wave of more
  than three** is a wrapping grid of the same panels: 3 per row, 2 below about 680px of canvas
  and 1 on phones (measured on the canvas, not the window), fed by one plain line in and one out.
  Titles clamp to two lines in a grid and every panel carries its task number.
- Above the first task row of a started team plan, a status line reads
  "3 of 10 done · 3 working · 4 waiting" (blocked and failed counts appear when not zero) with a
  4px bar filled to the done fraction. The text changes only when a count does.
- Selecting a task opens its **detail**: the model, role and "Open thread", "What it was asked"
  (the brief), "What it's doing" (finished steps oldest first, the current one emphasised, from the
  worker's `log`), the result or error, and the task's approval card and Retry. On a canvas about
  900px or wider it is a 340px pane docked to the right that stays in place while the tasks
  scroll; narrower, it opens directly under the selected panel's row. Escape or the close button
  closes it and returns focus to the panel. The next message still goes to the selected task.

## Copying the thread's link

A small icon button, "Copy link to this thread", sits at the top right of the canvas, out of the
flow so it never moves the steps. It copies the lead thread's link (`<origin>/?thread=<sessionId>`,
see `THREAD_LINKS.md`) and says "Link copied" for about two seconds, or "Could not copy the link".

## Run modes

Next to Start in the proposed plan, a control picks how the tasks run:

- **One at a time**: every task's `parallel` flag becomes false.
- **Smart order** (default): the lead's own flags, plus any the user changed by hand.
- **All at once**: every task is parallel, except that a final task given to the reviewer still
  runs last on its own.

The mode works by rewriting each task's `parallel` flag in the `<orchestra-plan-edits>` block that
goes with `TEAM_START_TEXT`; the server already builds waves from those flags (`team_waves` in
`plan.rs`), so no protocol change is needed. The per-task "Run alongside the task before" ticks show the result, and
editing one by hand moves the control back to Smart order. An unchanged Smart plan still sends the
bare `TEAM_START_TEXT`. The control is shown only for a team plan with more than one task. A
folder that is not a Git project runs one task at a time whatever the mode (see Worker
isolation); the canvas does not know that before the run starts, so it says nothing about it.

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
- `frontend/src/utils/orchestraTeam.test.js` covers moving tasks when the team changes
  (`reassignAgents`) and adding a model (`addBuilderFor`); `orchestraThreadTeam.test.js` and
  `useOrchestraThreadTeam.test.jsx` cover the per-thread edit; `OrchestraView.test.jsx` covers the Models
  row, the header model menu and the "···" menu; `TerminalPane.test.jsx` checks that Start sends the edited team.
- `frontend/src/utils/orchestraBoard.test.js` covers the run-mode flags, the summary counts and
  the grid and dock choices. `OrchestraView.test.jsx` covers the board, run modes and detail in
  jsdom; `OrchestraView.browser.test.jsx` checks real Chromium layout (grid columns, nothing past
  the canvas from 360 to 1300px with ten tasks, the docked pane staying put, 44px touch targets), including a sweep with the Models row or a task
  menu open.
