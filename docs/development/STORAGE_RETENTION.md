# Storage and retention

Terminal V4 keeps its saved data in `TERMINAL_DATA_DIR`, plus screenshots and recordings in
`~/.terminal-v4-screenshots` and `~/.terminal-v4-recordings` (`SCREENSHOT_DIR` and `RECORDING_DIR`
override them). Settings → Diagnostics → Storage shows the size of each kind of data, a cleanup
estimate and a **Clean up now** button.

## Reading the report

- Totals and cleanup cover all accounts on this server. The report counts logical file sizes.
  Shared blocks, compression, permissions and files changing during a scan can affect actual savings.
- `disk` describes the drive containing the server's data directory when the OS reports it.
  The panel warns below 5 GB or 5% available. macOS can include purgeable space in availability.
- `teamWorktrees` shows up to ten of the signed-in account's largest current Orchestra task
  checkouts, already included in the Git total. The server matches managed checkout IDs to saved
  tasks. The rows contain a project folder name, task number, title and byte count.
- `cleanupPreview` runs the file rules without deleting anything and counts each eligible path
  once. Cleanup reruns the rules against current files. Old task history and merged worktrees
  require separate checks at cleanup time and are excluded from this estimate.

## How it runs

- `GET /api/system/storage` measures sizes on demand. Cached reports expire after a minute,
  after cleanup or when another account requests a report for the same server.
- `POST /api/system/storage/cleanup` applies every retention rule once and returns what was freed.
- The server also applies the rules two minutes after startup and then every six hours. Nothing
  runs in between. Leftover browser profiles are removed at startup, before any browser session
  starts.
- Both routes need a signed-in account. Rules live in `rust/crates/api/src/storage/retention.rs`
  (files), `workspace_tasks/retention.rs` (task history) and `orchestra/cleanup.rs` (team worktrees).

## Rules

| Data | Where | Rule |
| --- | --- | --- |
| Finished task runs | `workspace-tasks/<account>.json` | Keep the newest 25 finished runs per schedule and 100 one-off runs per account; thin the oldest finished ones once an account passes 150 of its 200 task slots. Never remove running or queued tasks, parents of other tasks or schedules, a schedule's last run, delegated tasks or undelivered results. |
| Screenshots | `~/.terminal-v4-screenshots/owners/<account>/*.png` | Keep the newest 50 per account; older ones go after 30 days. |
| Recordings | `~/.terminal-v4-recordings/owners/<account>/<recording>/` | Keep the newest 5 per account; older ones go after 30 days (only when every file in the folder is that old). |
| Unreadable Ideas files set aside | `workspace-ideas/<account>/*.corrupt-*`, `stats-history.corrupt.json` | Removed after 30 days. |
| Half-written files from a crash | `.tmp*` and `.<name>.tmp` beside saved data | Removed after one day, only inside the known saved-data folders. |
| Abandoned file transfers | `file-transfers/<account>/*` | Removed after 7 days without activity. |
| Turn changes | `structured-turn-changes/<account>/<conversation>.json` | Removed when the conversation is deleted. Records of conversations that no longer exist (deleted before this rule) are removed after 30 days, and only when the account's conversation folder can be listed. |
| Merged team worktrees | `workspace-git/.../checkouts/<id>` | A worktree recorded as merged in a finished team run is removed if it is still there. Unmerged, conflicted and failed work is never touched. |
| Browser profiles | `v4-browser/<account>/profiles/*/isolated-*` | Leftovers older than an hour are removed at startup. |

## Not removed automatically

Conversations, terminal history journals, accounts and settings, V4 image artifacts, git
checkpoints, unmerged worktrees, and anything the owner keeps by hand (`backups/`, `backup-*`) are
never removed by the server. They are counted in the Storage view.

Conversation files that cannot be loaded are moved to `structured-sessions/<account>/quarantine/`
(never deleted; restore one by moving it back and removing the timestamp suffix). Only the 2000
most recently modified conversation files per account are loaded; older ones stay on disk
untouched and are reported as archived.
