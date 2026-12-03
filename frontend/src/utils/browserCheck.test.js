import { describe, expect, it } from 'vitest';
import { attachBrowserChecks, browserCheckFor, browserTool } from './browserCheck';

const id = n => String(n).repeat(64).slice(0, 64);
const shot = (toolName, n, url) => ({ role: 'tool', toolName, isError: false, result: JSON.stringify({ url }), content: [{ type: 'v4_image', artifactId: id(n), mimeType: 'image/png' }] });
const consoleRead = (toolName, result) => ({ role: 'tool', toolName, isError: false, result });

describe('browserTool', () => {
  it('recognises the browser tools from each runtime and nothing else', () => {
    expect(['mcp__terminal_v4_browser__browser_screenshot', 'terminal_v4_browser.browser_console', 'browser_screenshot', 'mcp__other__browser_screenshot', 'Read'].map(browserTool))
      .toEqual(['browser_screenshot', 'browser_console', 'browser_screenshot', null, null]);
  });
});

describe('browserCheckFor', () => {
  it('labels two pictures of the same page Before and After and counts console errors', () => {
    const page = 'http://localhost:5173/menu';
    const check = browserCheckFor([
      shot('mcp__terminal_v4_browser__browser_screenshot', 1, page),
      shot('mcp__terminal_v4_browser__browser_screenshot', 2, 'http://localhost:5173/other'),
      shot('mcp__terminal_v4_browser__browser_screenshot', 3, `${page}#top`),
      consoleRead('mcp__terminal_v4_browser__browser_console', JSON.stringify([{ type: 'text', text: JSON.stringify({ entries: [{ level: 'error', text: 'boom' }, { level: 'info', text: 'ok' }, { level: 'error', text: 'again' }], errors: 2 }) }])),
    ]);
    expect(check).toEqual({
      shots: [{ id: id(1), url: page, label: 'Before' }, { id: id(3), url: `${page}#top`, label: 'After' }],
      console: { errors: 2, details: ['boom', 'again'] },
    });
  });

  it('shows single pictures unlabeled, ignores failed calls and reports a clean console', () => {
    expect(browserCheckFor([
      shot('browser_screenshot', 4, 'http://localhost:5173/'),
      { ...shot('browser_screenshot', 5, 'http://localhost:5173/'), isError: true },
      consoleRead('terminal_v4_browser.browser_console', JSON.stringify({ entries: [], errors: 0 })),
    ])).toEqual({ shots: [{ id: id(4), url: 'http://localhost:5173/', label: '' }], console: { errors: 0, details: [] } });
    expect(browserCheckFor([{ toolName: 'Read', result: '{}' }])).toBeNull();
  });
});

describe('attachBrowserChecks', () => {
  it('adds the check right after the finished turn that took it', () => {
    const work = { role: 'work', durationMs: 1000, items: [{ role: 'activity', messages: [shot('browser_screenshot', 6, 'http://localhost:5173/')] }] };
    const reply = { role: 'assistant', content: 'Done' };
    expect(attachBrowserChecks([{ role: 'user' }, work, reply]).map(item => item.role)).toEqual(['user', 'work', 'browser-check', 'assistant']);
    expect(attachBrowserChecks([{ role: 'user' }, { role: 'activity', messages: work.items[0].messages }])).toHaveLength(2);
  });
});
