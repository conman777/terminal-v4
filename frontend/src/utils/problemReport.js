import { apiFetch, uploadAttachment } from './api';
import { recentProblemSignals } from './problemCapture';
import { getServerInfo } from './serverCapabilities';

export const REPORT_UI_ATTRIBUTE = 'data-problem-report-ui';
const CAPTURE_TIMEOUT_MS = 8000;

function withTimeout(promise, ms) {
  let timer;
  return Promise.race([
    promise,
    new Promise((_, reject) => { timer = setTimeout(() => reject(new Error('Screenshot timed out')), ms); }),
  ]).finally(() => clearTimeout(timer));
}

// Pictures the app as it is now, leaving out the report UI. The library loads only when used.
// Embedded pages (preview, agent browser) and terminal canvases may come out blank.
export async function captureScreen(root = document.getElementById('root')) {
  if (!root) return null;
  const { domToBlob } = await import('modern-screenshot');
  const blob = await withTimeout(domToBlob(root, {
    type: 'image/jpeg',
    quality: 0.8,
    scale: Math.min(window.devicePixelRatio || 1, 2),
    width: window.innerWidth,
    height: window.innerHeight,
    backgroundColor: getComputedStyle(document.body).backgroundColor || '#000',
    timeout: 4000,
    features: { restoreScrollPosition: true },
    filter: node => !(node instanceof Element && node.hasAttribute(REPORT_UI_ATTRIBUTE)),
  }), CAPTURE_TIMEOUT_MS);
  return blob?.size ? blob : null;
}

function deviceSummary() {
  const nav = typeof navigator === 'undefined' ? {} : navigator;
  return {
    userAgent: nav.userAgent || '',
    viewport: `${window.innerWidth}×${window.innerHeight} @${window.devicePixelRatio || 1}x`,
    standalone: Boolean(window.matchMedia?.('(display-mode: standalone)').matches || nav.standalone),
    online: nav.onLine !== false,
  };
}

function clientBuild() {
  const script = document.querySelector('script[type="module"][src*="/assets/"]');
  return script ? new URL(script.src, window.location.origin).pathname : null;
}

export function buildProblemContext({ screen, thread } = {}) {
  const server = getServerInfo?.() || null;
  return {
    screen: screen || window.location.pathname,
    thread: thread || null,
    ...recentProblemSignals(),
    device: deviceSummary(),
    build: { client: clientBuild(), server: server?.gitSha || null, serverBuiltAt: server?.builtAt || null },
  };
}

async function readJson(response, fallback) {
  const data = await response.json().catch(() => null);
  if (!response.ok) throw new Error(data?.error || fallback);
  return data;
}

export async function submitProblem({ note, context, screenshot }) {
  const form = new FormData();
  form.append('note', note || '');
  form.append('context', JSON.stringify(context || {}));
  if (screenshot) form.append('screenshot', screenshot, 'screenshot.jpg');
  const data = await readJson(await apiFetch('/api/problems', { method: 'POST', body: form }), 'The report could not be saved.');
  return data.problem;
}

export async function listProblems() {
  const data = await readJson(await apiFetch('/api/problems', { cache: 'no-store' }), 'Problems could not be loaded.');
  return { problems: Array.isArray(data?.problems) ? data.problems : [], sourceDir: data?.sourceDir || null };
}

export async function updateProblem(id, changes) {
  const data = await readJson(await apiFetch(`/api/problems/${encodeURIComponent(id)}`, { method: 'PATCH', body: changes }), 'The problem could not be updated.');
  return data.problem;
}

export async function deleteProblem(id) {
  const response = await apiFetch(`/api/problems/${encodeURIComponent(id)}`, { method: 'DELETE' });
  if (!response.ok && response.status !== 404) await readJson(response, 'The problem could not be deleted.');
}

export function problemTitle(problem) {
  const first = String(problem?.note || '').split('\n')[0].trim();
  return first || 'Problem with screenshot';
}

// Copies the screenshot into the normal uploads folder so the agent never reads V4's data folder.
export async function screenshotForAgent(problem) {
  if (!problem?.screenshot) return null;
  const response = await apiFetch(`/api/problems/${encodeURIComponent(problem.id)}/screenshot`);
  if (!response.ok) return null;
  const blob = await response.blob();
  const extension = (problem.screenshot.split('.').pop() || 'jpg').toLowerCase();
  return uploadAttachment(new File([blob], `problem-${problem.id.slice(0, 8)}.${extension}`, { type: blob.type }));
}

// The task handed to an agent. The screenshot is a file on this Mac the agent can open.
export function problemPrompt(problem) {
  const context = problem.context || {};
  const lines = [
    'Fix this problem the user reported while using Terminal V4.',
    '',
    `What they said: ${problem.note || '(no note, see the screenshot)'}`,
    `Reported: ${problem.createdAt}`,
  ];
  if (problem.screenshotPath) lines.push(`Screenshot of their screen: ${problem.screenshotPath}`);
  if (context.screen) lines.push(`Screen: ${context.screen}`);
  if (context.thread) lines.push(`Thread: ${typeof context.thread === 'string' ? context.thread : JSON.stringify(context.thread)}`);
  if (context.device) lines.push(`Device: ${context.device.userAgent} (${context.device.viewport}${context.device.standalone ? ', home-screen app' : ''})`);
  if (context.build) lines.push(`Build: client ${context.build.client || 'unknown'}, server ${context.build.server || 'unknown'}`);
  if (context.errors?.length) {
    lines.push('', 'Recent errors:');
    for (const error of context.errors.slice(-10)) lines.push(`- [${error.source}] ${error.message}`);
  }
  if (context.requests?.length) {
    lines.push('', 'Recent failed requests:');
    for (const request of context.requests.slice(-10)) lines.push(`- ${request.method} ${request.path} → ${request.status}`);
  }
  lines.push('', 'Reproduce it first, find the root cause, fix it with a test, and verify the fix. Do not restart the live server or touch its data folder; tell me what to deploy.');
  return lines.join('\n');
}
