// Hands a local app address to the Browser panel. The panel may not be mounted
// yet, so the latest request waits here until the panel takes it.
import { getActiveEnvironment } from './remoteEnvironments';

const LOOPBACK_HOSTS = new Set(['localhost', '127.0.0.1', '[::1]', '0.0.0.0']);
// Terminal V4's own servers; agents are refused these too.
export const RESERVED_LOCAL_PORTS = Object.freeze(['3020', '3030', '3040', '8080']);

let pendingOpen = null;
const openListeners = new Set();
const simplePreviewListeners = new Set();

function parseLocal(value) {
  if (typeof value !== 'string' || !value.trim() || value.length > 8192) return null;
  const text = value.trim();
  let url;
  try { url = new URL(/^[a-z][a-z0-9+.-]*:\/\//i.test(text) ? text : `http://${text}`); } catch { return null; }
  if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password || !url.port) return null;
  return LOOPBACK_HOSTS.has(url.hostname.toLowerCase()) || url.hostname.toLowerCase().endsWith('.localhost') ? url : null;
}

/** An http(s) address for an app running on this computer, such as localhost:5173. */
export function localAppAddress(value) {
  const url = parseLocal(value);
  if (!url) return null;
  if (url.hostname === '0.0.0.0') url.hostname = 'localhost';
  return url.href;
}

/** The origin agents would be allowed for this page, or null when it is not a local app. */
export function localAppOrigin(value) {
  const url = parseLocal(value);
  return url && !RESERVED_LOCAL_PORTS.includes(url.port) ? url.origin : null;
}

/** The Browser runs on the home server, so a remote environment's apps stay in Simple preview. */
export function browserCanOpenLocalApps() {
  try { return !getActiveEnvironment(); } catch { return true; }
}

/** Local apps open in the Browser. With no app yet, files or remote apps, Simple preview stays. */
export function opensInBrowser(url) {
  return browserCanOpenLocalApps() && Boolean(localAppAddress(url));
}

export function requestBrowserOpen(url = null) {
  pendingOpen = { url: url ? localAppAddress(url) || url : null };
  for (const listener of openListeners) listener(pendingOpen);
}

export function takeBrowserOpenRequest() {
  const request = pendingOpen;
  pendingOpen = null;
  return request;
}

export function subscribeBrowserOpenRequests(listener) {
  openListeners.add(listener);
  return () => openListeners.delete(listener);
}

export function requestSimplePreview(url = null) {
  for (const listener of simplePreviewListeners) listener(url);
}

export function subscribeSimplePreviewRequests(listener) {
  simplePreviewListeners.add(listener);
  return () => simplePreviewListeners.delete(listener);
}
