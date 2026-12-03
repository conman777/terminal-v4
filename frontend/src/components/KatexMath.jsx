import { useEffect, useSyncExternalStore } from 'react';
import { loadKatex, loadedKatex, subscribeKatex } from '../utils/katexLoader';

const MAX_LENGTH = 4096;

function render(katex, content, displayMode) {
  try {
    return katex.renderToString(content, { displayMode, throwOnError: true, trust: false, maxSize: 10, maxExpand: 100 });
  } catch { return null; }
}

// A formula: shown as the text it was written as until KaTeX has loaded (and for good when it cannot be drawn).
export function KatexMath({ content, displayMode = false, fallback = null }) {
  const katex = useSyncExternalStore(subscribeKatex, loadedKatex);
  const drawable = Boolean(content) && content.length <= MAX_LENGTH;
  useEffect(() => { if (drawable) void loadKatex(); }, [drawable]);
  const markup = drawable && katex ? render(katex, content, displayMode) : null;
  if (!markup) return fallback;
  return displayMode
    ? <div className="md-math-block" role="region" aria-label="Math expression" tabIndex={0} data-conversation-scroll-region dangerouslySetInnerHTML={{ __html: markup }} />
    : <span className="md-math-inline" dangerouslySetInnerHTML={{ __html: markup }} />;
}
