# Thread list gestures

Rows in the desktop thread list (`ThreadsSidebar` / `ThreadsSessionItem`) can be swiped. Frontend only.
Every swipe action is also in the row's "⋯" menu, so no action depends on the gesture.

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
- **Mouse**: a click-and-drag never swipes. It stays selection and drag-to-reorder.

## Swipe and drag-to-reorder

Native drag (`draggable`) and a swipe cannot both be active. A row is not draggable while it is offset, a
`dragstart` during a swipe is cancelled, and starting a swipe clears any stale reorder drag state. The row
offset is cleared on `pointercancel`, window blur, lost pointer capture, and when the row is re-rendered as a
different thread or its archived, pinned or settled state changes.

## Code

`hooks/useSwipeRow.js` (gesture logic and pure helpers `lockAxis`, `rubberBand`, `resolveRelease`,
`wheelStep`), `components/ThreadSwipeActions.jsx`, `components/ThreadNotice.jsx` (the shared sidebar toast).
Motion is `transform: translateX` only, with `will-change` set only while swiping, and nothing slides under
`prefers-reduced-motion`.

The phone drawer (`MobileDrawer`, used at 768 px and below) has its own rows and does not have this gesture yet.
