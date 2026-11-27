// The desktop app hides its window on close but keeps the page loaded. It calls
// window.__v4DesktopVisibility(visible) so the page drops into the same quiet mode it uses for a
// hidden tab: document.hidden / visibilityState flip and a `visibilitychange` event fires.
export function installDesktopVisibility(doc = document, win = window) {
  let hidden = false;

  const setVisible = (visible) => {
    const nextHidden = visible === false;
    if (nextHidden === hidden) return;
    hidden = nextHidden;
    if (hidden) {
      Object.defineProperty(doc, 'hidden', { configurable: true, get: () => true });
      Object.defineProperty(doc, 'visibilityState', { configurable: true, get: () => 'hidden' });
    } else {
      delete doc.hidden;
      delete doc.visibilityState;
    }
    doc.dispatchEvent(new Event('visibilitychange'));
  };

  win.__v4DesktopVisibility = setVisible;

  return () => {
    if (hidden) {
      delete doc.hidden;
      delete doc.visibilityState;
    }
    if (win.__v4DesktopVisibility === setVisible) delete win.__v4DesktopVisibility;
  };
}
