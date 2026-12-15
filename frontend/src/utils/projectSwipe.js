import { SWIPE_BUTTON_WIDTH, SWIPE_SINGLE_WIDTH, threadSwipeEnd } from './threadSwipe';

const noArchive = () => {};

// Swiping a project card applies a thread swipe to all of its threads: `settle` lists the threads Wrap up would move to
// Done and `later` the ones Later would snooze. Threads that could not be swiped that way on their own are left alone.
export function projectSwipePlan(sessions, onUpdateThreadMetadata) {
  const settle = [];
  const later = [];
  if (onUpdateThreadMetadata) {
    for (const session of sessions) {
      // A stand-in Archive keeps threadSwipeEnd reporting Later for threads that cannot be wrapped up yet.
      const end = threadSwipeEnd(session, { onArchive: noArchive, onUpdateThreadMetadata });
      if (end.kind === 'settle') settle.push(session.id);
      if (end.canLater) later.push(session.id);
    }
  }
  return { settle, later, width: later.length > 0 ? SWIPE_BUTTON_WIDTH * 2 : SWIPE_SINGLE_WIDTH };
}
