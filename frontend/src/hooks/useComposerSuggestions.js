import { useEffect, useRef, useState } from 'react';

export function useComposerSuggestions(inputRef, draft, suggestions) {
  const menuRef = useRef(null);
  const [dismissed, setDismissed] = useState(false);
  const visible = !dismissed && suggestions.length > 0;

  useEffect(() => { setDismissed(false); }, [draft]);

  useEffect(() => {
    if (!visible) return undefined;
    const inside = target => inputRef.current?.contains(target) || menuRef.current?.contains(target);
    const outside = event => {
      if (!inside(event.target)) setDismissed(true);
    };
    const escape = event => {
      if (event.key !== 'Escape' || event.isComposing || !inside(event.target)) return;
      event.preventDefault();
      event.stopPropagation();
      inputRef.current?.focus();
      setDismissed(true);
    };
    document.addEventListener('pointerdown', outside, true);
    document.addEventListener('keydown', escape, true);
    return () => {
      document.removeEventListener('pointerdown', outside, true);
      document.removeEventListener('keydown', escape, true);
    };
  }, [inputRef, visible]);

  return { menuRef, slashSuggestions: visible ? suggestions : [] };
}
