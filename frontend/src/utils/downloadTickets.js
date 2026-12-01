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

/**
 * Starts a browser download for a URL that answers with a file attachment. A hidden frame keeps
 * the app on screen if the server answers with an error instead of a file.
 */
export function startDownload(url) {
  const frame = document.createElement('iframe');
  frame.hidden = true;
  frame.setAttribute('aria-hidden', 'true');
  frame.src = url;
  document.body.appendChild(frame);
  setTimeout(() => frame.remove(), 60_000);
}
