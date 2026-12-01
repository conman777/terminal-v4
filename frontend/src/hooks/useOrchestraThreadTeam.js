import { useCallback, useMemo, useSyncExternalStore } from 'react';
import { normalizeTeam } from '../utils/orchestraTeam';
import { readThreadTeam, subscribeThreadTeams, threadTeamsSnapshot, writeThreadTeam } from '../utils/orchestraThreadTeam';

// The team a thread will use for its next message: what the user set up on the canvas before Start, or
// else the team its history already carries. `members` is what the team picker edits.
export function useOrchestraThreadTeam(sessionId, historyTeam) {
  const stored = useSyncExternalStore(subscribeThreadTeams, threadTeamsSnapshot);
  const override = useMemo(() => readThreadTeam(sessionId, historyTeam), [sessionId, historyTeam, stored]); // eslint-disable-line react-hooks/exhaustive-deps
  const team = useMemo(() => (override ? normalizeTeam(override) : historyTeam), [override, historyTeam]);
  const setMembers = useCallback(members => writeThreadTeam(sessionId, members, historyTeam), [sessionId, historyTeam]);
  return { team, members: override ? override.members : historyTeam?.members ?? [], edited: Boolean(override), setMembers };
}
