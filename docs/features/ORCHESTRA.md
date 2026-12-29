# Orchestra teams

Orchestra mode turns a thread into a planning canvas. With a team, the thread is the
**lead**: it plans, each task goes to its own **worker** thread on the model the user
picked for that team member, and the lead checks the combined result.

The server runs the team. Closing the tab, locking the phone or switching devices does
not stop it, and every device shows the same progress.

## Project map and revisions

With API level 4, select a local project and open **Project map** on the start screen or canvas to see up to 20 saved team
plans in the current folder. Running plans come first. Expand a plan to see its
tasks. Selecting one in the current run opens its details on the canvas. Tasks
in other plans link to their worker threads. The map refreshes while active and reads
only the signed-in user's run records. It does not scan project files.

You can browse saved plans without a configured agent. To start a new team plan, choose a compatible agent in **Settings → Providers**, then select **Orchestra** and choose a team.

Select a builder in the latest team plan and enter a change in its detail panel.
**Queue revision** accepts one follow-up while the builder works. It starts in a
fresh thread after the current attempt succeeds and, in Git, merges. If that
attempt fails, the panel shows the unsent change. **Revise task** is available
after the plan reports back and the lead is free. It keeps the other builders'
results and reruns a final reviewer. Resolve blocked tasks first. A failed final
verification can also be addressed by revising the affected builder.

The API accepts a zero-based task index at
`POST /api/orchestra/runs/{id}/tasks/{index}/revise` with the current
`workerId` and a `message` of 1–2000 characters. Stale attempts, other users'
runs, look-only plans and changes of branch are rejected. The plan keeps up to
ten previous attempt summaries per task with links to the worker threads.

## Automatic checks

On a writable Git plan with builders followed by one reviewer, **Auto repair**
is off by default. Enabling it sends `autoRepair: true` in the plan edits.
The final reviewer checks the merged work in a separate Git worktree. The
reviewer reports a pass, a failure tied to a numbered task, or an inconclusive
result, with evidence. These are the agent's observations. V4 checks the format
and worktree state but cannot independently prove that a claimed test ran.

One attributed failure can start a new attempt for that builder followed by
another review. The one-repair limit survives restarts and manual revisions.
V4 never merges the verification worker's edits. Changed review copies, denied
approvals, invalid or inconclusive verdicts and repeat failures require human
attention. An unavailable Git worktree or ineligible plan disables auto repair
and shows a notice. Look-only runs never use automatic repair.

With Auto repair off, or when it cannot run, a reviewer in the last place is still asked to end its report with the
same verdict, if the plan may write and has a builder (`verification.rs`). "Fail" and "inconclusive" mark its task **Failed** with "The reviewer found a
problem." or "The reviewer could not confirm the result." plus the evidence, and the run asks for your attention.
Nothing is repaired or undone: revise the builder's task, or retry the review. A report without a readable verdict
counts as finished, as before. The verdict's JSON is never shown; the task's details show the report itself.

## Reasoning level

A team member without a level of its own works at the lead's level when it is the same agent as the lead and its
model accepts that level (`with_reasoning` in `orchestra/run.rs`). Otherwise it runs at its own default.

## Errors from the lead

An error in the lead's thread, such as a rejected key or a missing sign-in, appears as a step on the canvas and not
only in the chat. The message in which V4 hands every agent's results to the lead is labelled as such on the canvas
and folded in the chat, since the user did not write it.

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

## The results wall

Under the board of a started team run with **more than one task** (and only the newest build in the
thread, since only it has a server run) the canvas draws a grid of tiles, one per task, that turns
into a picture of each task's work as it finishes. Three columns on a wide canvas, two below about
680px and one below about 440px of canvas (container queries, like the task grid). Tiles are flat: 1px
borders, no glow, no gradient, app tokens only.

| Tile | When | Shows |
| --- | --- | --- |
| Changes (map) | finished, changed files | "Where it changed": one block per file in a square, each as large as the lines it changed (green mostly added, red mostly removed; the smallest files fold into "+N more" past six blocks). Footer `+N −M · K files` and the merge state |
| Changes (key lines) | the change is small: at most 3 files and under 40 changed lines | The most important changed lines with +/− colouring (real code before comments, imports and blank lines), `key lines` label, same footer |
| Report | finished, no recorded file changes (a project without a first commit never has any) | The first line of its reply and "No file changes recorded" ("Couldn't read its changes" when that request failed, "Finished" when it was never made: an empty answer is not proof that nothing changed) |
| Look only | the run is look only | The first 3 findings (list items of the reply, else its first lines), the `look-only` label and "N findings · 0 edits" ("Report · 0 edits" when the reply has no list, since lines are not findings) |
| Running | working or waiting on an approval | Dashed border, the member's label and elapsed time (from the run's `startedAt`), the activity note and step count the board already has |
| Failed / Skipped | failed, stopped, timed out or skipped | The first line of the error and, only when the data shows it, that the work was kept: "Changes kept on branch …" (a `leftovers` entry), or "N files changed, kept on branch …" / "kept in the shared folder" (recorded changed files and the task's `worktree` branch). It never says nothing was kept, since an empty or missing answer proves nothing about a task that stopped. A look-only task has nothing to keep and fetches nothing |
| Up next | not started | Dashed border |

Merge state in the footer is "✓ merged", "Not merged" (with **Merge again**) or "Merge pending".
A failed or stopped tile has **Retry** under the same rule as the task lane (`canRetryTask` in
`utils/orchestraResults.js`, which the lane now uses too), so a task that only waits for an earlier failure
offers none. Every tile with a worker has **Open thread**, and a tile whose changes have a snapshot range has
**Open diff** (the diff pane beside the chat, or full screen on a phone, like "Open diff" on a turn's changes).
Clicking the tile itself selects the task and opens its detail (docked or under its row) and scrolls it into
view; clicking again closes it. The tile is one button (`.orw-hit`) under its content, the same pattern as the
task panels, and the tile's own buttons are labelled "Retry task N", "Merge task N again",
"Open thread for task N" and "Open the diff of task N" so they never collide with the lane's buttons.

**Summary bar** under the grid: "All merged so far +N −M · K files", counting only tasks whose merge state is
`merged` and each file once even when two tasks touched it. It has **Ask lead to sum up**, which sends the lead
one message, only once the run is `reported` and the lead is not answering (a message to the lead while tasks
still run would race the results message the server sends). It has no "combined diff" or "preview" button:
there is no single diff range for several merged tasks and no known URL to preview, so those are left out.

Where the data comes from, with no new endpoint and no polling:

- The run (`GET /api/orchestra/runs`, already refreshed every 3 seconds while running) gives each task's
  `state`, `merge`, `error`, `startedAt`, `reply` and worktree `branch` (the last three are new in `control.tasks`;
  the worker's own snapshot wins when this device follows it) and `leftovers`.
- **Changes** come from `GET /api/structured/sessions/{worker}/turn-changes`, fetched by
  `useOrchestraResults` (called in `TerminalPane` next to `useOrchestraTeam`, passed as `team.results`) once
  when a task finishes or fails, and again only when that task's worker, state or merge state changes (a retry
  has a new worker; "pending" to "merged" refetches). The previous answer stays on screen while a refetch is
  out. A look-only run fetches nothing. The turns come back unordered, so they are summed per file and the
  range is found by chaining each turn's `from` to the one before's `to`; when they do not chain there is no
  range, no diff lines and no Open diff.
- **Key lines** are one more request, `GET /api/workspace/git/diff?mode=turn` for the most-changed text file,
  asked against the **lead's folder**. The turn snapshots are tree objects in the repository's object store,
  which the lead's folder shares with every task worktree, so it still answers after a clean merge removed the
  worktree. If that request fails the tile keeps the map.
- Elapsed time is computed when the board renders (it updates whenever the board does) and has its own
  non-shrinking span in the tile header, so a long agent label is clipped instead of it; a finished tile
  shows no duration because the run records only when a task started.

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

1. When the user presses Start, the page that sent the start message calls
   `POST /api/orchestra/runs {leadId}` once the message is on its way (`markStart` in
   `useOrchestraTeam`, called from `sendOrchestraReply`). Opening or viewing a thread never
   posts: it only reads `GET /api/orchestra/runs?leadId=` (one shared read per lead). A started plan
   with no run at all shows "Couldn't start" with **Try again**, which posts. The server reads the team, the tasks (edited
   ones win), the request and the instructions block from the lead's **stored history**
   and starts a run keyed on the start message's position, so repeated calls from any
   device return the same run. A plan whose results already reached the lead (for
   example from the earlier browser-run teams) is refused.
2. The coordinator (`rust/crates/api/src/orchestra.rs`) runs the waves in order. For each
   task it creates a worker thread on the member's provider and model
   (`Task N · title`), links it to the lead in thread lineage, gives it the lead's access
   mode (Auto unless the user chose another) and sends the worker prompt. A Claude worker on Auto runs
   routine actions by itself; anything Auto would refuse becomes an approval card.
3. It watches the workers through their session event streams. A turn counts as over only
   on an explicit end event (`turn_completed`, Claude's `session_ended`, or V4's idle
   status). It is done when it ended successfully with an assistant reply. A 60-second
   recheck is only a safety net.
4. When every wave has finished, it waits until the lead is not busy and sends the results
   message once. The lead keeps its own access mode.

Approvals still happen in the browser: the canvas follows each worker's own thread and
shows its approval cards. Retrying a failed, stopped, timed-out or skipped task
(`POST /api/orchestra/runs/{id}/tasks/{index}/retry`) starts a new worker for it, which
replaces the old one in thread lineage, and the lead gets the results again afterwards.

## When a task fails

Waves are the adjacent `parallel: true` tasks of the plan (a shared folder still runs them one at a time,
but this rule uses the plan's waves, so a failed task's plan-wave siblings still run). If any task of a
wave ends **Failed** (could not start, the worker gave up, the user stopped it, or it timed out),
every task in a **later** wave that has not started is marked **Skipped** with the reason
"Skipped because task N failed", a final reviewer task included. A task that is unmerged
(see Worker isolation) holds back later waves the same way. The tasks of the failed task's own wave are
unaffected, so with "All at once" (one wave) siblings finish and merge. When nothing is left to
run the run finishes and reports to the lead what succeeded, failed and was skipped.
**Retry** on the failed task re-queues the tasks skipped because of it (`skippedBecause`); retrying
a skipped task whose cause is still open is refused with "Retry task N first". Tasks skipped
before this rule existed have no `skippedBecause` and are retried by hand.

## Run controls

Routes (all owner-scoped; a refusal is a 409 whose `error` the canvas shows):

- `POST /api/orchestra/runs/{id}/tasks/{index}/cancel`: interrupts the worker's turn through the
  session manager's normal stop and marks the task Failed with "Stopped by you". It is saved first, so
  the driver never records a different reason; if the interrupt fails the task goes back to working
  and its skipped dependents are un-skipped. The run goes on by the wave rule above.
- `POST /api/orchestra/runs/{id}/cancel`: (refused when every task already finished) stops every running worker, marks tasks that never started
  Skipped, keeps finished but unmerged work as "not merged" and ends the run as **interrupted** (the
  existing status) with "You stopped the run. Retry a task to carry on." No report goes to the lead.
- `POST /api/orchestra/runs/{id}/tasks/{index}/merge` and `/runs/{id}/resume`: see below.

**Deadlines** are checked by the driver's existing 60 second recheck, no new timer: a working task is
interrupted and marked Failed after `IDLE_LIMIT_MS` (20 minutes with no worker event) or
`TOTAL_LIMIT_MS` (2 hours since its turn started), in `orchestra/run.rs`. A worker that is waiting for
the user's approval or answer is not idle, so only the total limit applies to it. Tasks saved before the
deadlines existed have no `startedAt` and are never timed out. Tests inject the clock and the waits
(`Timing`).

Each task in the run response carries `error` (the failure or skip reason), `skippedBecause`, `merge`
and `mergeNote`; a working task also carries `lastActivityAt` and `waitingForApprovalSince` (when its
worker raised an approval or question nobody answered), read from the worker's session when the run is
listed rather than saved on every event.

The canvas: a running task has a "···" menu next to its state with **Stop**, and a Stop button in its
detail; the line above the tasks has **Stop all** while the run is running (it asks "Stop every task?"
first); a task waiting for approval shows "Waiting for your approval" with **Open thread to approve**
(from the server's `waitingForApprovalSince`, so it shows on devices that are not following the worker);
a failed or stopped task shows its reason and **Retry**; a skipped task shows why and, when its cause is
gone or unrelated, Retry. A refused control (for example "Retry task 1 first") appears in red under the
progress line. The tasks' model labels come from the server run once it exists (`run.tasks[i].member`);
before Start they come from the chat history's team.

**Start refused.** If `POST /api/orchestra/runs` is refused or the server cannot be reached, the canvas
shows "Couldn't start: <the server's reason>" above the progress line with **Try again**. It no longer
posts again by itself until Try again is pressed.

**Stopped on errors.** A step (starting a task, merging, reporting, waiting) that fails 5 times in a row
(`MAX_STEP_FAILURES`, 15 seconds apart) ends the run as **failed** with the error text, which the canvas
shows in the Team notice with **Resume** (`POST /api/orchestra/runs/{id}/resume`). Resume sets the run
running again and the driver re-enters at the same step.

A worker's session can read as idle while its turn is still running. While the server has the task starting
or working (`taskRunning` on the worker), idle without a reply is therefore not shown as a failure; an
explicit failure still is.

The canvas reads runs from `GET /api/orchestra/runs?leadId=…`. It refreshes every 3
seconds (`TEAM_REFRESH_MS`) while the page is visible and the run is still going, never while the page is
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

**Where worker threads are listed.** A worker's session runs in its worktree (`cwd`), but its
thread's project (`thread.projectPath`) is the lead's project: the lead thread's own project, else the
lead's folder. This is set as soon as the worker is created (`orchestra/projects.rs`,
`Host::set_project`), so workers sit under their real project in the thread list and never under a
folder named after a worktree id. Only the project changes: the session, Files, Git and the results
wall still use the worktree `cwd` (the built session carries it as `worktreeCwd`, which `App.jsx` prefers
for Files, Git and project tools). At startup the coordinator also moves older workers that are
still listed under a `workspace-git/*/*/checkouts/*` folder (even one that has been deleted) to
their lead's project, using the saved runs (the worker, and the worker a retry replaced) and the
lead's saved forks. It keeps each thread's folder, update time and activity time, so the list does
not reorder. A thread no run names, or whose lead has no usable project, is left alone.

If Git refuses a merge (a conflict, local changes in the way, or the lead's folder having
moved to another branch), the coordinator never forces it:

- it aborts the merge, so the lead's branch is unchanged;
- it records a **needs-attention** item naming the files and where the work is kept, and the
  short reason as the task's `mergeNote`;
- it still merges every other task of the wave that merges cleanly: only the conflicting ones are
  reported, so one conflict no longer leaves clean work stranded;
- the tasks of later waves are skipped ("Not started: an earlier task's changes need attention
  first.") because the next wave would start without that work;
- the lead gets the report with the needs-attention items after the task results.

**What the canvas says.** Such a task shows **Not merged** instead of Done, is counted as "not merged" in the
progress line, and says "Finished, but not in your project yet." with the short `mergeNote`. The branch and
folder are in the task's detail and in the note for the lead, not on the board. The phone view shows the
same without the Merge again button.

**Merged by the lead.** The lead often settles the conflict itself. When a run that is not running is read,
an unmerged task whose worktree is clean and whose branch is already in the lead's branch
(`git::is_merged`) becomes merged. The tasks skipped because of it stay skipped but can be retried; none
starts by itself. The canvas reads the run again when the lead's turn ends. A lead that copied the
changes without merging the branch is not recognised, and the task stays Not merged.

**Merge again** (`POST /api/orchestra/runs/{id}/tasks/{index}/merge`): a Done task whose merge was
refused keeps its worktree. After the user fixed the cause (committed or stashed the lead's changes,
checked out the branch again) the button puts the task back to merge-pending, clears its attention note,
re-queues the later tasks skipped because of it and runs the driver again. It is refused for tasks
that are not in that state.

**Retry and worktrees.** Retrying a task starts a new attempt in a new worktree. The previous attempt's
worktree and branch are removed when they hold nothing: no uncommitted files and no commits beyond the
lead's branch. Workers are told not to commit, so a worktree that was used usually has uncommitted
files and is kept; kept ones are recorded in the run's `leftovers` (task, path, branch) and listed in
the task's detail. `orchestra/cleanup.rs` still removes only merged worktrees, and only while Git confirms
that nothing new was added to them since.

Folders that are not Git projects, are on a detached HEAD or have no commits fall back to
the shared folder. There, tasks run one at a time, and the worker prompt says the folder is
shared. A look-only run (below) uses no worktrees at all and runs a wave together.

## Look-only runs

A plan can be started **Look only**: the agents read the project and report, and nothing is changed. It
is meant for reviews and audits, where "please don't edit anything" in the prompt is not enough. Next to
the run mode in the proposed plan a **Look only** switch ("Agents can read but not change anything")
turns it on for that start. It is offered for team plans (also with one task) and only when the server
reports API level 3 or newer (`LOOK_ONLY_API_LEVEL` in `utils/serverCapabilities.js`, `API_LEVEL` in
`rust/crates/core/src/lib.rs`). `REQUIRED_API_LEVEL` stays 2, so the screen still works against a level 2
server and simply does not show the switch. It never turns itself on from the request's wording.

What the server enforces (it is not only words in the prompt):

- **No Git work.** No worktree is created, nothing is committed or merged, and a run has no merge
  state, `leftovers` or merge needs-attention items. Workers run in the lead's folder (also for a
  folder that is not a Git project, which gets no `sharedReason`).
- **Still parallel.** Nobody writes, so a wave's tasks run together in the shared folder (`Run::waves`);
  the plan's own `parallel` flags decide the waves, as with worktrees.
- **Read-only turns.** Each worker prompt starts with the plan marker (`[Plan] `, `PLAN_MARKER`), which
  is how the Plan mode of the composer works: the provider runs that turn in its own read-only plan mode
  (Claude `--permission-mode plan`, Codex sandbox `read-only` with approval `never`, V4's read-only
  tools, and the plan modes of Gemini, Antigravity, OpenCode and Grok). Plan mode never asks for reads,
  so there are no approval cards, and the coordinator does not change the worker's access mode. A turn in plan mode ends like any other turn, so a task still counts as
  done on its explicit end with an assistant reply.
- **A provider without a look-only mode is refused**, never run with write access: the task fails with
  "Could not start: <member> has no look-only mode." and the usual failure rules apply (`has_look_only_mode`
  in `orchestra.rs`: only the providers listed above, default deny).
- **The prompt** (`text::Workspace::LookOnly`) says the run is look only, that this is not a planning
  request, and asks for a short report of findings. It leaves out the editing, commit and browser-check lines.
- **The lead** is not put in plan mode. Its results message ends with "This was a look-only run: the
  agents only read the project and nobody changed any files. There is nothing to merge or check in
  changed files, so summarise what they found and do not change anything unless the user asks." and has
  no Needs attention section. The lead's standing instructions block follows it unchanged (it still
  describes merging and checking changed files), which is why the sentence says what to do instead.

How it travels: no new endpoint. The switch is a `"lookOnly":true` key in the JSON of the
`<orchestra-plan-edits>` block of the start message, after `tasks`:

```
Start the plan. V4 is giving each task to its agent.

<orchestra-plan-edits>
The user edited the plan. Use exactly these tasks:
{"tasks":[{"title":"Look","parallel":false,"agent":"builder-1","brief":"Read it."}],"lookOnly":true}
</orchestra-plan-edits>
```

With the switch on the block is always sent, with the full task list, even when nothing else was edited.
With it off, an unchanged plan still sends the bare `TEAM_START_TEXT`. The server reads the flag in
`split_plan_edits` (`plan.rs`); only a JSON `true` counts. It is saved on the run as `look_only`
(`#[serde(default)]`, so runs saved earlier load as `false`) and shown as `lookOnly` in the run response.
After Start the status line above the tasks carries a muted "Look only" tag, read from `lookOnly`, so it is
visible on every device. The choice before Start is kept in the plan proposal's state only.

Two things to know. A message the user sends to a look-only worker's own thread carries no plan marker,
so it runs with that thread's normal access mode. And the worker's thread shows the composer's
"Plan ready" bar under its report, because the thread started with a plan message.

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

Runs saved before the run controls load as they were: every new field (`startedAt`,
`skippedBecause`, `mergeNote`, `leftovers`, `lookOnly`) is optional with a default
(`orchestra/fixtures/old_run.json` is a saved run in the old format that a test loads). Such a run has no
deadline for the task that was already working, and its already-skipped tasks are not re-queued
automatically.
- A run that was between steps (starting a task, merging, or waiting to report) carries on.

`shutdown_services` stops the coordinator first, so it never reads the sessions shutting
down as failed work.

## Tests

- `rust/crates/api/src/orchestra/tests.rs` covers the plan protocol, wave ordering, worker
  outcomes, the results format, shared-folder runs, worktree merges, merge conflicts,
  restart recovery, start failures, a busy lead, owner scoping and the routes, and the run controls:
  stopping a task and a run, both deadlines with an injected clock, the approval wait, skipping later
  waves and re-queueing them on retry, merge again, a partial-wave merge, worktree clean-up on retry,
  the step-failure limit with resume and loading a run saved in the old format, and look-only runs: the
  exact start message, no worktree, branch or merge, a wave running together in the lead's folder,
  plan-marker prompts, the refusal of a provider with no look-only mode, and the results message.
- `frontend/src/hooks/useOrchestraTeam.test.jsx` covers the viewer: starting a run once, a refused or
  unreachable start with Try again, mapping states, retries, stop, merge again and resume, refusals
  shown to the user, and visibility-aware refreshes. `OrchestraView.test.jsx` ("run controls") covers
  Stop, Stop all, Retry, Merge again, Resume, the Start error, the approval notice and the server-sourced
  model labels; `OrchestraView.browser.test.jsx` checks their layout at 360 to 1300px and 44px targets.
- `frontend/src/utils/orchestraTeam.test.js` covers moving tasks when the team changes
  (`reassignAgents`) and adding a model (`addBuilderFor`); `orchestraThreadTeam.test.js` and
  `useOrchestraThreadTeam.test.jsx` cover the per-thread edit; `OrchestraView.test.jsx` covers the Models
  row, the header model menu and the "···" menu; `TerminalPane.test.jsx` checks that Start sends the edited team.
- `frontend/src/utils/orchestraBoard.test.js` covers the run-mode flags, the summary counts and
  the grid and dock choices. `OrchestraView.test.jsx` covers the board, run modes and detail in
  jsdom; `OrchestraView.browser.test.jsx` checks real Chromium layout (grid columns, nothing past
  the canvas from 360 to 1300px with ten tasks, the docked pane staying put, 44px touch targets), including a sweep with the Models row or a task
  menu open.
- The results wall: `utils/orchestraResults.test.js` covers merging turns and their range, the small-change
  rule, the treemap sizing, diff-line picking, finding extraction, elapsed time, the tile view-models and the
  merged totals; `hooks/useOrchestraResults.test.jsx` the fetch-once-per-state rule and the diff lookup;
  `OrchestraResultsWall.test.jsx` every tile kind, the running to done and running to failed transitions,
  Retry, Merge again, Open thread and diff, selection and the summary bar; `OrchestraView.browser.test.jsx`
  ("results wall") the layout at 1100, 880, 640, 390 and 360px, a sweep from 360 to 1300px with and without an
  open detail, 44px targets and the flat style.
- Look only: `orchestraGraph.test.js` pins the exact start text, `serverCapabilities.test.js` the level,
  `OrchestraView.test.jsx` the switch (hidden below level 3, exact start message, single-task plans) and the tag,
  `useOrchestraTeam.test.jsx` the `lookOnly` field, and `OrchestraView.browser.test.jsx` the layout from 360 to 1300px.

## UI test batches and worker history

Choose Orchestra on the start screen, enter a local test URL and scope, then open **Test my application**. Select 5, 10, 25 or 100 journeys. Each draft covers at most ten journeys and leaves room for a final reviewer. Prepare and approve each batch separately. With no builders selected, preparing the draft adds the selected model as a builder. The lead proposes tasks. Check their count, assignments, scope and access before starting. Planning and worker execution can incur provider charges.

The planner requests separate browser sessions and screenshots where available. Actual browser access depends on each worker. The Look only switch defaults on for a team proposal directly following the generated test request on a supported server. Check it again after clarifications. It constrains workers, not the lead. Never use a live account for a test batch.

The results wall groups matching short symptoms within a look-only batch. A worker must begin its reply with QA PASS, QA ISSUE or QA BLOCKED followed by a space, a vertical bar, another space and a short summary. Other replies remain unclassified. These are self-reports, not independent proof of execution. Check the task conversation for evidence.

Project map shows the model, role and attempt of each worker. Open a model label to inspect its conversation or a previous worker link for revision history. Needs attention only filters failed, skipped and unmerged tasks and includes interrupted or failed plans. Completion describes task execution, not a passing test verdict.
