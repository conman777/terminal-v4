import { useCallback, useSyncExternalStore } from 'react';
import { readOrchestraChoice, subscribeOrchestraViews, threadUsesOrchestra, writeOrchestraView } from '../utils/orchestraMode';

export function useOrchestraView(sessionId, messages) {
  const choice = useSyncExternalStore(subscribeOrchestraViews, () => readOrchestraChoice(sessionId));
  const enabled = choice ?? threadUsesOrchestra(messages);
  const setEnabled = useCallback(next => writeOrchestraView(sessionId, next), [sessionId]);
  return [enabled, setEnabled];
}
