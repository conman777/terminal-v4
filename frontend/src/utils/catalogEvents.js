export const CATALOG_UPDATED_EVENT = 'terminal-v4:catalog-updated';

export function notifyCatalogUpdated() {
  if (typeof window !== 'undefined') window.dispatchEvent(new CustomEvent(CATALOG_UPDATED_EVENT));
}

export function subscribeCatalogUpdated(listener) {
  if (typeof window === 'undefined') return () => {};
  window.addEventListener(CATALOG_UPDATED_EVENT, listener);
  return () => window.removeEventListener(CATALOG_UPDATED_EVENT, listener);
}
