import { useEffect, useState } from 'react';
import { isMacPlatform } from '../utils/keybindings';

const SHOW_DELAY_MS = 180;

// True while ⌘ (Ctrl elsewhere) is held on its own for a moment, so quick shortcuts such as
// ⌘C don't flash hints. Cleared on blur and tab switches, where keyup never arrives.
export function useModifierHeld(enabled = true) {
  const [held, setHeld] = useState(false);
  useEffect(() => {
    if (!enabled) { setHeld(false); return undefined; }
    const modifier = isMacPlatform() ? 'Meta' : 'Control';
    let timer = null;
    const release = () => { clearTimeout(timer); timer = null; setHeld(false); };
    const onKeyDown = event => {
      if (event.key === modifier && !event.repeat) {
        clearTimeout(timer);
        timer = setTimeout(() => setHeld(true), SHOW_DELAY_MS);
      } else if (event.key !== modifier && !/^[1-9]$/.test(event.key)) release();
    };
    const onKeyUp = event => { if (event.key === modifier) release(); };
    const onVisibility = () => { if (document.hidden) release(); };
    window.addEventListener('keydown', onKeyDown, true);
    window.addEventListener('keyup', onKeyUp, true);
    window.addEventListener('blur', release);
    document.addEventListener('visibilitychange', onVisibility);
    return () => {
      clearTimeout(timer);
      window.removeEventListener('keydown', onKeyDown, true);
      window.removeEventListener('keyup', onKeyUp, true);
      window.removeEventListener('blur', release);
      document.removeEventListener('visibilitychange', onVisibility);
    };
  }, [enabled]);
  return enabled && held;
}
