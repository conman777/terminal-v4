import { useCallback, useEffect, useRef, useState } from 'react';
import { copyText } from '../utils/copyText';
import { threadLink } from '../utils/threadLink';

const COPIED_MS = 2000;

// Copies a thread's link. `state` is 'idle', 'copied' (briefly) or 'failed' (with `error`); `copy` resolves { ok, error } like the
// thread menu's other actions, so a failure shows through their usual error row.
export function useThreadLinkCopy() {
  const [{ state, error }, setResult] = useState({ state: 'idle', error: null });
  const timer = useRef(null);
  useEffect(() => () => clearTimeout(timer.current), []);
  const copy = useCallback(async sessionId => {
    clearTimeout(timer.current);
    try {
      await copyText(threadLink(sessionId));
      setResult({ state: 'copied', error: null });
      timer.current = setTimeout(() => setResult({ state: 'idle', error: null }), COPIED_MS);
      return { ok: true };
    } catch (error) {
      setResult({ state: 'failed', error });
      return { ok: false, error };
    }
  }, []);
  const reset = useCallback(() => { clearTimeout(timer.current); setResult({ state: 'idle', error: null }); }, []);
  return { state, error, copy, reset };
}
