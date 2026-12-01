import { apiFetch } from './api';
import { resolveApiUrl } from './apiBase';
import { routeEnvironmentPath } from './remoteEnvironments';

/**
 * Asks the home server for a one-minute, single-use ticket for one exact GET request, so a link
 * the browser opens without headers never carries the account's access token.
 * Resolves to the full URL with the ticket appended; each URL can be opened once.
 */
export async function createTicketedUrl(path) {
  const target = routeEnvironmentPath(path);
  const response = await apiFetch('/api/download-tickets', {
    method: 'POST',
    home: true,
    body: { path: target },
  });
  const data = await response.json().catch(() => ({}));
  if (!response.ok || !data.ticket) {
    throw new Error(data.error || 'Could not start the download');
  }
  const url = resolveApiUrl(path);
  return `${url}${url.includes('?') ? '&' : '?'}ticket=${encodeURIComponent(data.ticket)}`;
}

/** Starts a browser download for a URL that answers with a file attachment. */
export function startDownload(url) {
  const link = document.createElement('a');
  link.href = url;
  link.rel = 'noopener';
  link.style.display = 'none';
  document.body.appendChild(link);
  link.click();
  link.remove();
}
