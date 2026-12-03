import { apiFetch } from './api';
import { sharedRead } from './sharedReads';

const URL = '/api/workspace-browser/approvals';

// Two hooks watch the same list of browser approvals (the app's, and the open thread's). Each keeps its own
// pace, but a read that is fresh enough for the one is fresh enough for the other, so together they ask
// the server about as often as the faster of them wants to. `maxAgeMs` is how stale an answer may be; a watcher
// that has just started passes 0, so it never begins from an old answer (it still joins a read already in flight).
export const readBrowserApprovals = ({ signal, maxAgeMs }) => sharedRead(URL, maxAgeMs, requestSignal => apiFetch(URL, { home: true, cache: 'no-store', signal: requestSignal }), signal);
