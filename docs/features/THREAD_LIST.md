# Thread list: the Shelf and swipe gestures

Rows in the desktop thread list (`ThreadsSidebar` / `ThreadsSessionItem`) and in the phone drawer
(`MobileDrawer`, 768 px and below) can be swiped, and threads that are not part of today's work live on the **Shelf**.
Every action is also available without a gesture (the row's "⋯" menu on desktop; the header menu and the Shelf's buttons on phones).

## Words

The code, the API and the stored data keep `snoozed`, `settled` and `archived`. The labels people read are:

| In code | On screen | Swipe button |
| --- | --- | --- |
| the place | **Shelf** | |
| snoozed | **Back later** | **Later** |
| settled | **Wrapped up** | **Wrap up** |
| archived | **Archived** | **Archive** |

Bringing a thread back is **Bring back** (Back later and Wrapped up) or **Restore** (Archived).

## The Shelf

- **Off the list.** Back later, Wrapped up and Archived threads no longer have sections at the bottom of the list.
  **Working** stays where it was, because it is live.
- **One quiet line.** At the bottom of the sidebar (above the footer icons), and at the end of the phone drawer's
  Threads section (before Projects): a small icon, "Shelf", and a count (Back later + Wrapped up + Archived). It is hidden when the
  count is zero. A small dot appears when a Back later thread is due back within the next hour.
- **Desktop panel.** Clicking the line opens a panel that covers the toolbar and thread list (the header stays). "← Shelf" at the top or
  Esc closes it and puts focus back on the line. The list underneath is `inert` while the panel is open.
- **Phone sheet.** A bottom sheet over the drawer. Drag its header down (90 px, or a fast 30 px flick), tap outside, press Esc or "Close" to close it.
  Touches on the sheet do not reach the drawer's own swipe-to-close. Tap targets are 40 px or more.
- **Three folding sections.** **Back later** is open by default, soonest first, with a time badge ("in 42m" under an hour, "18:00" later today,
  "Mon" within the week, "Dec 14" after that). **Wrapped up** and **Archived** are folded, newest activity first.
- **Light rows.** A title with a quiet project and age. Clicking a row opens the thread (and closes the panel). Each row has one small button:
  Back later and Wrapped up → **Bring back** (wake the snooze / un-settle), Archived → **Restore**. A failure shows "Could not bring back thread. …" above the sections.
- **The open thread never vanishes.** If the thread you are looking at is on the Shelf it stays in the main list with a small muted
  "Shelf" tag until you switch away. (On the desktop it appears after the project cards, because it is no longer part of its project's list.)
- **Search still finds shelved threads by name.** They appear under "On the Shelf" (desktop) or in the list (phone), each with the "Shelf" tag.
  Archived matches keep their Restore behaviour on the phone.
- **No new polling.** `hooks/useThreadShelf.js` sets one timeout, only while a Back later thread exists: it wakes when the soonest return
  enters the one-hour window (for the dot), and again when it returns. The panel and sheet refresh their "in 42m" badges every 30 seconds
  while they are open and a Back later thread exists (a small interval, only while one of them is open).

## Swipe

- **Swipe left** holds the row open with two buttons, each 80 px wide (the pair is held at most 62% of a narrow row wide, so on a 172 px row they are about 53 px each and the icons drop out): **Later** and a second one. The second is **Wrap up** only when the server allows it
  (`threadLifecycle.settlementSupported === true` and `canSettle === true`, or the thread is already wrapped up, and it needs no attention).
  Otherwise it is an honest **Archive**; the row never offers Wrap up when it would archive or fail. Claude, Codex and V4 threads are treated alike; the
  frontend no longer looks at `runtime`.
  A thread that needs attention, a plain terminal session, and an archived row get a single button (Archive / Unarchive).
  A shelved thread that is showing in the list gets a single **Bring back**.
- **A full swipe commits the second button.** With one button the commit point is half the row; with two it is the larger of half the row and 28 px past the held-open buttons, so a swipe that only
  reaches the buttons stays open. A fast flick commits only when it goes at least 40 px past the buttons.
  The row slides out, the gap closes (about 180 ms), and a toast says "Thread wrapped up" / "Thread archived" with **Undo** for 5 seconds.
- **Tapping elsewhere, swiping back, or Escape closes** a held-open row. Only one row is open at a time.
- **Later** opens a small menu (`LaterMenu`): In 1 hour, In 3 hours, This evening (18:00, hidden from 17:00), Tomorrow morning (09:00),
  Next week (Monday 09:00; hidden when tomorrow already is Monday), and **Pick a time…**, a date-and-time picker inside the menu. Times are local; the
  seconds sent to the server are measured when you click. The server limit of 1 minute to 30 days stays; the picker says so inline.
  "In 1 hour" and "In 3 hours" always send exactly 3600 / 10800 seconds from the click. Choosing a time slides the row out and shows "Back later · 18:00" with **Undo** (5 seconds). The "⋯" menu has the same "Later…" item, and "Bring back"
  for a thread that is Back later; the phone header's "More actions" menu has "Later…" too.
- **Swipe right** reveals **Pin** (**Unpin** when pinned), as before.
- A **running** thread can be swiped open and sent Later, but Wrap up / Archive spring back with a short shake and "Stop the thread first".
- If an action fails the row slides back and shows its usual "Could not …" message.
- Archive is no longer the default swipe. It stays in the "⋯" menu (and as the honest second button above).

## Inputs

- **Touch**: pointer events with `touch-action: pan-y`, so vertical scrolling stays native. A gesture becomes a swipe only when it is clearly
  sideways (over 10 px and more than 1.5x the vertical movement). Travel is counted from where the axis locked.
- **Mac trackpad**: a two-finger sideways swipe (`wheel` events, accumulated until 120 ms without events). Horizontal wheel events over a row are
  `preventDefault`ed and the list scroller has `overscroll-behavior-x: contain`, so the browser's back/forward swipe does not trigger.
- **Mouse** (desktop sidebar only): a sideways click-and-drag swipes the row exactly like touch. A vertical drag still starts drag-to-reorder.
  The click that follows any swipe is swallowed, so the thread does not open, and text selection is suppressed while the row moves.

## Swipe and drag-to-reorder

Native drag (`draggable`) and a swipe cannot both be active. A row is not draggable while it is offset, a `dragstart` during a swipe is cancelled, and
starting a swipe clears any stale reorder drag state. A mouse press on a draggable row gets a native `dragstart` a few pixels in, before the 10 px axis lock
could decide, and a cancelled `dragstart` cannot be restarted, so the decision is made inside the capture-phase `dragstart` from the last tracked
`pointermove`: a start more than 1.5x wider than it is tall begins the swipe; anything else is left to reorder.

The row offset is cleared on `pointercancel`, window blur, lost pointer capture, and when the row becomes a different thread or its archived, pinned,
Back later, wrapped-up or button set changes (`resetKey`).

## Is Later available on Claude and Codex threads?

Yes (checked by reading the code, not by running a Claude or Codex thread). `GET /api/structured/sessions?view=inventory` (what `loadSessions` loads for the sidebar, and what every snooze or settle refreshes from) returns `threadLifecycle`;
the plain `/api/structured/sessions` list does not. `thread_lifecycle::project` sets `supported: true` for every `ss-` thread whatever its provider,
and the `PATCH /api/structured/sessions/:id/thread` snooze path has no provider check (the server's snooze test uses a Claude session). Plain terminal sessions have no lifecycle,
so they never get Later.

## Settling (server rules)

The server decides whether a thread can be settled ("Wrapped up") and reports it as `threadLifecycle.settlementSupported`,
`canSettle` and `settled`; the UI trusts those fields.

- V4 threads settle when no turn is running, no approval or question is pending, nothing is queued, no delegated
  or background work is outstanding, and the thread is idle, not archived and not snoozed.
- Claude and Codex threads follow the same rules, minus the V4-only delegation and background checks: no provider
  process (the turn signal; each turn runs its own process), status idle, completed or cancelled, no pending
  approval, question or browser request, no waiting queued follow-up, not archived, not snoozed.
- A settled thread comes back when a new user message, approval or question, error or failed turn arrives.
  Unsettling always works.
- Automatic settling (`TERMINAL_AUTO_SETTLE_IDLE_SECONDS`) applies to V4 threads only; Claude and Codex threads are
  only settled by the user.

## Project names

A thread is listed under `thread.projectPath`, else its folder. Orchestra workers run in private
worktrees (`.../workspace-git/<a>/<b>/checkouts/<id>`), so the server lists them under the lead's
project (see Worker isolation in `ORCHESTRA.md`). If a thread still points into such a folder,
`projectNameFromPath` (`utils/projectBadge.js`) names it "Orchestra worktree", and
`sessionDisplay.js` never shows a raw id folder as a project or a secondary label.

## Code

- `utils/threadShelf.js` (grouping, sorting, time badge, due-soon, next wake), `hooks/useThreadShelf.js`, `components/ThreadsShelf.jsx` (+ `.css`):
  the line, desktop panel, phone sheet and the shared sections.
- `utils/snoozeChoices.js` (`laterChoices`, `parsePickedTime`), `components/LaterMenu.jsx`.
- `hooks/useSwipeRow.js` (gesture logic and pure helpers `lockAxis`, `commitThreshold`, `rubberBand`, `resolveRelease`, `wheelStep`; `endWidth` sets how far
  the end side holds open), `components/ThreadSwipeActions.jsx`, `utils/threadSwipe.js` (which buttons a row offers), `components/ThreadNotice.jsx` (the toast).
- `ThreadsSessionItem.jsx` / `MobileSwipeRow.jsx` wire the buttons; `ThreadsSidebar.jsx` / `MobileDrawer.jsx` keep shelved threads off the list.
- Tests: `threadShelf.test.js`, `snoozeChoices.test.js`, `threadSwipe.test.js`, `useSwipeRow.test.js`, `ThreadsShelf.test.jsx`, the swipe tests in
  `ThreadsSessionItem.swipe.test.jsx` and `MobileDrawer.swipe.test.jsx` (jsdom), and `ThreadShelf.browser.test.jsx` (Chromium; set
  `V4_BROWSER_ENGINE=webkit V4_WEBKIT_EXECUTABLE=<pw_run.sh>` to run the mouse and trackpad cases in WebKit).
  `ThreadSwipe.browser.test.jsx` and `MobileDrawerSwipe.browser.test.jsx` still cover plain rows.

Motion is `transform: translateX` only, with `will-change` set only while swiping, and nothing slides under `prefers-reduced-motion`.
Shared swipe and menu styles live in `ThreadSwipe.css`; the Shelf's are in `ThreadsShelf.css`.

## Not built yet

A "back" tag on threads returning from Later.
