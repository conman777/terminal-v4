import { createTicketedUrl, startDownload } from './downloadTickets';

/** Downloads a project folder as a zip. Resolves to false when there is nothing to download or the download could not start. */
export async function downloadProjectArchive(projectPath) {
  const normalizedPath = typeof projectPath === 'string' ? projectPath.trim() : '';
  if (!normalizedPath) return false;

  const params = new URLSearchParams({ path: normalizedPath });
  try {
    startDownload(await createTicketedUrl(`/api/fs/download?${params.toString()}`));
    return true;
  } catch (error) {
    console.warn('[Download] Project download could not start:', error?.message || error);
    return false;
  }
}
