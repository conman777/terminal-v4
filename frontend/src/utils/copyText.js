function copyWithSelection(text) {
  if (typeof document === 'undefined' || typeof document.execCommand !== 'function') return false;
  const previous = document.activeElement;
  const field = document.createElement('textarea');
  field.value = text;
  field.readOnly = true;
  field.setAttribute('aria-hidden', 'true');
  Object.assign(field.style, { position: 'fixed', left: '-10000px', top: '0' });
  document.body.appendChild(field);
  try { field.focus(); field.select(); return document.execCommand('copy'); }
  catch { return false; }
  finally { field.remove(); if (previous?.isConnected) previous.focus?.({ preventScroll: true }); }
}

// Copies text, falling back to a selection copy where the async clipboard is missing (plain http on the LAN).
// Rejects when neither works, so callers can show their usual failure.
export async function copyText(text) {
  try {
    if (navigator.clipboard?.writeText) {
      await navigator.clipboard.writeText(text);
      return;
    }
  } catch { /* try the selection copy */ }
  if (!copyWithSelection(text)) throw new Error('Clipboard access was unavailable.');
}
