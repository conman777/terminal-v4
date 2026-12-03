// Hands a local app address to the Browser panel. The panel may not be mounted
// yet, so the latest request waits here until the panel takes it.
import { getActiveEnvironment } from './remoteEnvironments';

const LOOPBACK_HOSTS = new Set(['localhost', '127.0.0.1', '[::1]', '0.0.0.0']);
// Terminal V4's own servers; agents are refused these too.
export const RESERVED_LOCAL_PORTS = Object.freeze(['3020', '3030', '3040', '8080']);

// Asks the Browser panel to show a page. Contract: window CustomEvent, detail { url }.
export const OPEN_BROWSER_URL_EVENT = 'v4:open-browser-url';
// Asks the app to show a terminal. Contract: cancelable window CustomEvent, detail { sessionId };
// a handler that shows it calls preventDefault(), otherwise the bar shows the output inline.
export const OPEN_TERMINAL_EVENT = 'v4:open-terminal-session';

let pendingOpen = null;
const openListeners = new Set();
const simplePreviewListeners = new Set();

// Simple preview stores proxied forms (preview-PORT.host or /preview/PORT/); map them back.
function fromPreviewForm(url) {
  const subdomain = url.hostname.match(/^preview-(\d{1,5})\./i);
  const path = url.pathname.match(/^\/preview\/(\d{1,5})(\/.*)?$/);
  const port = subdomain?.[1] || path?.[1];
  if (!port || Number(port) < 1 || Number(port) > 65535) return url;
  const local = new URL(`http://localhost:${port}`);
  local.pathname = subdomain ? url.pathname : path[2] || '/';
  local.search = url.search;
  local.searchParams.delete('previewToken');
  local.searchParams.delete('_cb');
  local.hash = url.hash;
  return local;
}

function parseLocal(value) {
  if (typeof value !== 'string' || !value.trim() || value.length > 8192) return null;
  const text = value.trim();
  let url;
  try { url = fromPreviewForm(new URL(/^[a-z][a-z0-9+.-]*:\/\//i.test(text) ? text : `http://${text}`)); } catch { return null; }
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

/** On the phone the Preview tab is the only way in, so with no app yet it opens the Browser, which can start one. */
export function phonePreviewOpensBrowser(url) {
  return browserCanOpenLocalApps() && (!url || Boolean(localAppAddress(url)));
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
