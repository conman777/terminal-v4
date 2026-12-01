# Thread links

Every structured thread has a stable link: `<origin>/?thread=<sessionId>`, where `<sessionId>` is the
thread's real session id (`ss-…`), unmodified. It is the id of the saved file
(`structured-sessions/<user>/<sessionId>.json`), so a person or an outside coding assistant on the
same machine can go from the link straight to the thread's saved state. Frontend only; no server change.

## Behaviour

- **The address bar follows the active thread.** `useThreadLocation` (called once from `App.jsx`)
  calls `history.replaceState` when the active thread changes: no new history entries, no reload,
  other query parameters and the hash kept. With no thread (start screen, a plain terminal session, a
  thread that is not in the list) the `thread` parameter is removed. It writes only when the active id
  changes, never per render, and it adds no timers.
- **Opening a link opens the thread.** At launch the hook reads `?thread=` (`readLaunchThread`; the
  parameter now stays in the address), waits for the session list, then opens the thread the same way a
  push notification does. While that open is in flight the address is left alone. If the id is unknown
  or deleted, the open fails, the app starts in its normal state and the address drops the parameter.
  Push notifications still use the same `?thread=` launch address.
- **Copy link.** The desktop thread list "⋯" menu has "Copy link" (structured threads only), and on a
  phone the header's More actions menu has "Copy link" for the open thread. The Orchestra canvas has a
  small "Copy link to this thread" icon button at the top right. Each confirms with a short "Link copied" status
  (about 2 seconds, one timeout, no polling) and reports a failure in the same place as the thread's
  other actions ("Could not copy link. Clipboard access was unavailable." with Retry or Dismiss).
- `copyText` (`utils/copyText.js`) uses the async clipboard and falls back to a selection copy when it
  is missing, as on plain `http://` LAN or phone-gateway addresses.

## Files

- `frontend/src/utils/threadLink.js`: `threadLink`, `readLaunchThread`, `syncThreadLocation` (pure, tested in `threadLink.test.js`).
- `frontend/src/hooks/useThreadLocation.js` and `useThreadLinkCopy.js`.
- Tests: `useThreadLocation.test.jsx`, `App.notification-thread.test.jsx` (launch with a valid and an
  unknown id, switching threads), `ThreadsSessionItem.test.jsx`, `MobileHeader.test.jsx`, `OrchestraView.test.jsx`, and `ThreadLink.browser.test.jsx` (real Chromium: the menu row and the Orchestra button
  at 1100px and 390px, nothing shifted or clipped).

`#share=` and `#invite=` hash links are a separate guest feature and are untouched.
