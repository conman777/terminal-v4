// KaTeX is 262 KB of script plus a stylesheet, and most threads never show a formula, so it is fetched
// the first time a message contains math and not with the app.
let katex = null;
let requested = null;
const listeners = new Set();

export const loadedKatex = () => katex;
export const katexRequested = () => requested !== null;

export function subscribeKatex(listener) {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

export function loadKatex() {
  if (!requested) {
    requested = Promise.all([import('katex'), import('katex/dist/katex.min.css')]).then(([module]) => {
      katex = module.default;
      listeners.forEach(listener => listener());
    }).catch(() => { requested = null; });
  }
  return requested;
}
