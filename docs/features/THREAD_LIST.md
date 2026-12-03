# Thread list gestures

Rows in the desktop thread list (`ThreadsSidebar` / `ThreadsSessionItem`) and in the phone drawer (`MobileDrawer`, 768 px and below) can be swiped. Frontend only.
Every swipe action is also available without the gesture (the row's "⋯" menu on desktop; the header menu and the archived list's Restore button on phones), so no action depends on it.

## Swipe

- **Swipe left** reveals **Archive** on the right edge (**Settle** where the menu would offer
  "Settle thread"; **Unarchive** on an archived row). A short swipe leaves the row open with a tappable
  button; tapping elsewhere, swiping back, or Escape closes it. Past about half the row width (or a fast
  flick past the button) the action runs: the row slides out, the gap closes (about 180 ms), and a toast at the
  bottom of the sidebar says "Thread archived" / "Thread settled" with **Undo** for 5 seconds.
- **Swipe right** reveals **Pin** (**Unpin** when pinned). Past the threshold it toggles the pin; no toast.
- A **running** thread can be swiped open, but Archive/Settle springs back with a short shake and the toast
  "Stop the thread first". Pin still works. The open thread can be archived like any other.
- Only one row is open at a time. If the action fails the row slides back and the row shows its usual
  "Could not …" message.

## Inputs

- **Touch**: pointer events with `touch-action: pan-y`, so vertical scrolling stays native. A gesture becomes
  a swipe only when it is clearly sideways (over 10 px and more than 1.5x the vertical movement).
- **Mac trackpad**: a two-finger sideways swipe (`wheel` events, accumulated until 120 ms without events).
  Horizontal wheel events over a row are `preventDefault`ed and the list scroller has
  `overscroll-behavior-x: contain`, so the browser's back/forward swipe does not trigger.
- **Mouse** (desktop sidebar only; the phone drawer ignores it): a sideways click-and-drag swipes the row
  exactly like touch, with the same commit point, Undo toast and spring-back. A vertical drag still starts
  drag-to-reorder. A short or medium drag behaves as a touch swipe does: under about 35 px it springs back,
  past that it leaves the action open, and a click on the row then only closes it. The click that follows any
  mouse swipe is swallowed, so the thread does not open, and text selection is suppressed while the row moves.
  Presses on the rename box and on the open action button are left alone.

## Swipe and drag-to-reorder

Native drag (`draggable`) and a swipe cannot both be active. A row is not draggable while it is offset, a
`dragstart` during a swipe is cancelled, and starting a swipe clears any stale reorder drag state.

A mouse press on a draggable row gets a native `dragstart` a few pixels in, before the 10 px axis lock could
decide, and a cancelled `dragstart` cannot be restarted (nor can a drag be started later by re-adding
`draggable`; checked in Chromium and WebKit). So the decision is made inside the capture-phase `dragstart`
from the last tracked `pointermove` (the event's own coordinates are the press point): a start that is more
than 1.5x wider than it is tall cancels the native drag and begins the swipe, and anything else (vertical,
diagonal, no movement) is left alone so reorder is exactly as before. Rows that are not draggable never get a
`dragstart` and lock through the normal `pointermove` path. A mouse gesture is dropped when `pointermove`
reports no pressed button, so releasing outside the row cannot leave a stale gesture.

The row offset is cleared on `pointercancel`, window blur, lost pointer capture, and when the row is re-rendered as a
different thread or its archived, pinned or settled state changes.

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

## Code

`hooks/useSwipeRow.js` (gesture logic and pure helpers `lockAxis`, `rubberBand`, `resolveRelease`,
`wheelStep`), `components/ThreadSwipeActions.jsx`, `components/ThreadNotice.jsx` (the shared toast),
`utils/threadSwipe.js` (which end action a row offers: Archive, Settle or Unarchive).
Motion is `transform: translateX` only, with `will-change` set only while swiping, and nothing slides under
`prefers-reduced-motion`.

## Phone drawer

`MobileDrawer` rows (`MobileSwipeRow.jsx`) reuse `useSwipeRow`, `ThreadSwipeActions` and `ThreadNotice`, so the
actions, thresholds, motion and toast text are the same as on desktop. `MobileHeader` passes the pin, archive and
metadata handlers down; rows without a handler for a side simply do not swipe that way. Differences:

- **Archived rows** (the "Archived threads" list) swipe left to **Unarchive** (same call as the Restore button). No pin.
- **Toast** sits inside the drawer, above the footer and `env(safe-area-inset-bottom)`, with a 44 px Undo button.
  It is cleared when the drawer closes. A failed action shows "Could not archive thread. ..." in the same toast and the row slides back.
- **Haptics**: crossing the commit threshold calls `navigator.vibrate(10)` once where it exists. iOS Safari has no
  `vibrate`, so it is silent there.
- Touch is the only input; the rows are `touch-action: pan-y`.

### Long press, swipe and the drawer's close gesture

- The long-press reorder (`useTouchReorder`, 450 ms hold) is unchanged. Both it and the swipe use a 10 px tolerance,
  so whichever gets there first decides: a hold that has not moved arms reorder; a clear sideways move first
  (over 10 px and 1.5x the vertical movement) cancels the pending hold and becomes a swipe (`onSwipeStart` also
  disarms any open reorder bar); a mostly vertical move cancels the hold and scrolls natively.
- Once a row is armed (long press or its "Thread options" button) it is `enabled: false`, and `useSwipeRow` re-checks
  `enabled` when the axis locks, so a finger that held still and then moved sideways never starts a swipe.
- The drawer closes on a quick left swipe (56 px or more within 700 ms). A touch that starts on a row that can swipe
  (`.threads-swipe[data-swipeable]`) belongs to the row and no longer closes the drawer; anywhere else the close
  gesture works as before, including over a row that has no swipe actions.
- Tests: `MobileDrawer.swipe.test.jsx` (jsdom, pointer and touch events together) and
  `MobileDrawerSwipe.browser.test.jsx` (Chromium, 360 and 390 px, CDP touch).
- Shared styles live in `ThreadSwipe.css`, imported by `ThreadSwipeActions` and `ThreadNotice`.
