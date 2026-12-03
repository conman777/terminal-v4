// Finds an agent's own UI check in a finished turn: browser screenshots (kept once on the
// server, referenced by id) and its last console read. Names differ per runtime:
// mcp__terminal_v4_browser__browser_screenshot (Claude), terminal_v4_browser.browser_screenshot
// (Codex) and browser_screenshot (V4).
const TOOL = /^(?:mcp__terminal_v4_browser__|terminal_v4_browser\.)?(browser_screenshot|browser_console)$/;
const ID = /^[a-f0-9]{64}$/;

export function browserTool(name) {
  return TOOL.exec(String(name || ''))?.[1] || null;
}

function parse(text) {
  if (typeof text !== 'string' || text.length > 200000) return null;
  try { return JSON.parse(text); } catch { return null; }
}

// Tool output is JSON text, possibly wrapped in MCP text blocks; returns the first object found.
function resultObject(message) {
  const texts = [];
  const blocks = Array.isArray(message.content) ? message.content : [];
  for (const block of blocks) if (block?.type === 'text') texts.push(block.text);
  texts.push(message.result);
  for (const text of texts) {
    const value = parse(text);
    if (Array.isArray(value)) {
      for (const block of value) {
        const inner = block?.type === 'text' ? parse(block.text) : null;
        if (inner && typeof inner === 'object' && !Array.isArray(inner)) return inner;
      }
    } else if (value && typeof value === 'object') return value;
  }
  return null;
}

function pageKey(url) {
  try { const value = new URL(url); return `${value.origin}${value.pathname}${value.search}`; } catch { return ''; }
}

export function browserCheckFor(messages) {
  const shots = [];
  let console = null;
  for (const message of messages) {
    const tool = browserTool(message?.toolName);
    if (!tool || message.isError) continue;
    const result = resultObject(message);
    if (tool === 'browser_screenshot') {
      const image = (Array.isArray(message.content) ? message.content : []).find(block => block?.type === 'v4_image' && ID.test(block.artifactId || '') && block.mimeType === 'image/png');
      if (image) shots.push({ id: image.artifactId, url: typeof result?.url === 'string' ? result.url : '' });
    } else if (result && Array.isArray(result.entries)) {
      const errors = result.entries.filter(entry => entry?.level === 'error').map(entry => String(entry.text || '').slice(0, 500));
      console = { errors: Number.isSafeInteger(result.errors) ? result.errors : errors.length, details: errors.slice(-5) };
    }
  }
  if (!shots.length && !console) return null;
  // Two pictures of the same page in one turn are its before and after.
  const groups = new Map();
  shots.forEach(shot => { const key = pageKey(shot.url); if (key) groups.set(key, [...(groups.get(key) || []), shot]); });
  const pair = [...groups.values()].find(group => group.length >= 2);
  const shown = pair ? [{ ...pair[0], label: 'Before' }, { ...pair.at(-1), label: 'After' }] : shots.slice(-4).map(shot => ({ ...shot, label: '' }));
  return { shots: shown, console };
}

function toolMessages(items) {
  return items.flatMap(item => item.role === 'activity' ? item.messages || [] : item.role === 'work' ? toolMessages(item.items || []) : []);
}

/** Adds a { role: 'browser-check' } item after each finished turn's work that checked a page. */
export function attachBrowserChecks(items) {
  const result = [];
  for (const item of items) {
    result.push(item);
    if (item.role !== 'work') continue;
    const check = browserCheckFor(toolMessages(item.items || []));
    if (check) result.push({ role: 'browser-check', key: check.shots.map(shot => shot.id).join('-') || `console-${result.length}`, ...check });
  }
  return result;
}
