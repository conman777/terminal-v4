import { apiFetch } from './api';

/**
 * Opens a local app on this device over Tailscale. iOS only opens a new tab during the tap
 * itself, so a blank tab opens first and is pointed at the share link once it exists.
 */
export async function openPortOnPhone(port, path = '/') {
  const tab = window.open('about:blank', '_blank');
  try {
    const response = await apiFetch('/api/tailnet-shares', { method: 'POST', body: { port }, home: true, cache: 'no-store' });
    const created = await response.json().catch(() => ({}));
    if (!response.ok) throw new Error(created.error || 'Something went wrong. Try again.');
    const target = new URL(created.url);
    if (path && path !== '/') { const next = new URL(path, target); target.pathname = next.pathname; target.search = next.search; target.hash = next.hash; }
    if (tab) { tab.opener = null; tab.location.href = target.href; } else window.open(target.href, '_blank', 'noopener');
    return created;
  } catch (error) {
    tab?.close();
    throw error;
  }
}
