import { lazy } from 'react';

function isDynamicImportFetchError(error) {
  const message = error instanceof Error ? error.message : String(error || '');
  return (
    message.includes('Failed to fetch dynamically imported module') ||
    message.includes('Importing a module script failed') ||
    message.includes('ChunkLoadError') ||
    /Loading chunk [\w-]+ failed/i.test(message)
  );
}

function triggerOneTimeChunkRecovery(chunkName) {
  if (typeof window === 'undefined') return false;
  try {
    const key = `chunk-reload:${chunkName}`;
    const lastAttemptRaw = sessionStorage.getItem(key);
    const lastAttempt = lastAttemptRaw ? Number.parseInt(lastAttemptRaw, 10) : 0;
    const now = Date.now();
    if (Number.isFinite(lastAttempt) && now - lastAttempt < 30000) {
      return false;
    }
    sessionStorage.setItem(key, String(now));
    const nextUrl = new URL(window.location.href);
    nextUrl.searchParams.set('__chunk_reload', String(now));
    window.location.replace(nextUrl.toString());
    return true;
  } catch {
    return false;
  }
}

export function lazyWithChunkRecovery(importer, chunkName, pickDefault = (module) => module.default ?? module) {
  return lazy(async () => {
    try {
      const module = await importer();
      try {
        sessionStorage.removeItem(`chunk-reload:${chunkName}`);
      } catch {
        // Ignore sessionStorage failures
      }
      return { default: pickDefault(module) };
    } catch (error) {
      if (isDynamicImportFetchError(error) && triggerOneTimeChunkRecovery(chunkName)) {
        // Keep suspense fallback while navigation happens.
        return new Promise(() => {});
      }
      throw error;
    }
  });
}
