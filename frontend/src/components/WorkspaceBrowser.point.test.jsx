import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import WorkspaceBrowser from './WorkspaceBrowser';
import { browserPickPictures, publishBrowserThread, takeBrowserPickImage } from '../utils/browserPick';
import { getComposerDraftStore } from '../utils/composerDraftStore';
import { splitContext } from './composer-context/composerContext';

const apiFetch = vi.hoisted(() => vi.fn());
const uploadScreenshot = vi.hoisted(() => vi.fn());
vi.mock('../utils/api', () => ({ apiFetch, uploadScreenshot }));
const ID = '11111111-1111-4111-8111-111111111111';
const TAB = '22222222-2222-4222-8222-222222222222';
const BASE = `/api/workspace-browser/sessions/${ID}`;
const response = (value, status = 200) => ({ ok: status < 400, status, json: async () => value });
const pick = {
  tabId: TAB, documentId: 'doc-1', url: 'http://localhost:5173/', label: 'button · Hero.jsx:42', tag: 'button', role: 'button',
  name: 'Order now', text: 'Order now', selector: '#order', rect: { x: 20, y: 20, width: 120, height: 40 }, component: 'Hero',
  source: { file: '/repo/src/Hero.jsx', line: 42, column: 7 }, image: { data: btoa('png'), mimeType: 'image/png', width: 136, height: 56 },
};
let current;
const bodies = () => apiFetch.mock.calls.filter(([, options]) => options?.body).map(([, options]) => options.body);

beforeEach(() => {
  current = { activeTabId: TAB, tabs: [{ id: TAB, documentId: 'doc-1', title: 'Fixture', url: 'http://localhost:5173/', consoleErrors: 0, logSequence: 0 }], dialog: null, view: { name: 'fit', rotated: false } };
  apiFetch.mockReset().mockImplementation(async (path, options = {}) => {
    if (path.endsWith('/sessions')) return response({ id: ID, state: current });
    if (path.endsWith('/frame')) return response({ ...current, width: 1280, height: 800, image: 'frame' });
    if (options.body?.type === 'pick') return response(pick);
    if (options.body?.type === 'device') { current = { ...current, view: { name: options.body.name, rotated: options.body.rotated } }; return response(current); }
    return response(current);
  });
});
afterEach(() => { vi.unstubAllGlobals(); vi.restoreAllMocks(); publishBrowserThread(null); });

async function openSurface() {
  vi.stubGlobal('PointerEvent', MouseEvent);
  render(<WorkspaceBrowser onClose={() => {}} />);
  await screen.findByAltText('Live browser page');
  const surface = screen.getByRole('application', { name: 'Interactive browser page' });
  vi.spyOn(surface, 'getBoundingClientRect').mockReturnValue({ left: 0, top: 0, width: 1280, height: 800 });
  const tap = (x, y, pointerType = 'touch') => {
    for (const type of ['pointerdown', 'pointerup']) {
      const event = new MouseEvent(type, { bubbles: true, cancelable: true, clientX: x, clientY: y });
      Object.defineProperty(event, 'pointerType', { value: pointerType });
      fireEvent(surface, event);
    }
  };
  return { surface, tap };
}

describe('WorkspaceBrowser Point mode', () => {
  it('reads the tapped element instead of clicking it, and adds it to the thread draft with its picture', async () => {
    const thread = `browser-point-${Date.now()}`;
    const saved = ['0d6f3f2e-5c1a-4b7e-9f0a-1234567890ab', '1d6f3f2e-5c1a-4b7e-9f0a-1234567890ab'].map(id => `~/screenshots/screenshot-${id}.png`);
    uploadScreenshot.mockReset();
    uploadScreenshot.mockResolvedValueOnce(saved[0]).mockResolvedValueOnce(saved[1]);
    publishBrowserThread({ id: thread, title: 'Menu polish' });
    const { tap } = await openSurface();
    fireEvent.click(screen.getByRole('button', { name: 'Point' }));
    expect(screen.getByRole('button', { name: 'Point' })).toHaveAttribute('aria-pressed', 'true');
    tap(60, 40);
    const sheet = await screen.findByRole('form', { name: 'Pointed element' });
    expect(bodies()).toContainEqual({ type: 'pick', x: 60, y: 40, frame: { tabId: TAB, documentId: 'doc-1', width: 1280, height: 800 } });
    expect(bodies().some(body => body.type === 'pointer')).toBe(false);
    expect(within(sheet).getByText('"Order now" button')).toBeInTheDocument();
    expect(within(sheet).getByText('/repo/src/Hero.jsx:42')).toBeInTheDocument();
    fireEvent.change(within(sheet).getByLabelText('Note for the agent'), { target: { value: 'Make it bigger' } });
    fireEvent.click(within(sheet).getByRole('button', { name: 'Add to message' }));
    await screen.findByText('Added 1 to your message in Menu polish. Tap another, or Done.');
    tap(60, 40);
    fireEvent.click(within(await screen.findByRole('form', { name: 'Pointed element' })).getByRole('button', { name: 'Add to message' }));
    await screen.findByText('Added 2 to your message in Menu polish. Tap another, or Done.');
    const { chips, text } = splitContext(getComposerDraftStore(thread).getSnapshot().text);
    expect(chips.map(chip => chip.kind)).toEqual(['browser', 'browser']);
    expect(text).toBe('button · Hero.jsx:42: Make it bigger');
    expect(uploadScreenshot.mock.calls.map(([file]) => [file.name, file.type])).toEqual([['button-Hero.jsx-42.png', 'image/png'], ['button-Hero.jsx-42.png', 'image/png']]);
    const pictures = browserPickPictures(getComposerDraftStore(thread).getSnapshot().text);
    expect(pictures).toEqual(chips.map((chip, index) => ({ chipId: chip.id, path: saved[index] })));
    expect(pictures.map(({ chipId }) => takeBrowserPickImage(chipId)?.name)).toEqual(['button-Hero.jsx-42.png', 'button-Hero.jsx-42.png']);
  });

  it('still adds the pick when its picture can\'t be saved, and says so', async () => {
    const thread = `browser-point-unsaved-${Date.now()}`;
    uploadScreenshot.mockReset();
    uploadScreenshot.mockRejectedValue(new Error('disk full'));
    publishBrowserThread({ id: thread, title: 'Menu polish' });
    const { tap } = await openSurface();
    fireEvent.click(screen.getByRole('button', { name: 'Point' }));
    tap(60, 40);
    fireEvent.click(within(await screen.findByRole('form', { name: 'Pointed element' })).getByRole('button', { name: 'Add to message' }));
    await screen.findByText('Added without the picture: it couldn’t be saved.');
    const text = getComposerDraftStore(thread).getSnapshot().text;
    expect([splitContext(text).chips.length, browserPickPictures(text)]).toEqual([1, []]);
  });

  it('explains that a thread is needed, and sends no page input after Done', async () => {
    const { tap } = await openSurface();
    fireEvent.click(screen.getByRole('button', { name: 'Point' }));
    tap(60, 40, 'mouse');
    const sheet = await screen.findByRole('form', { name: 'Pointed element' });
    expect(within(sheet).getByText('Open a thread to add this to a message.')).toBeInTheDocument();
    expect(within(sheet).getByRole('button', { name: 'Add to message' })).toBeDisabled();
    fireEvent.click(screen.getByRole('button', { name: 'Done' }));
    expect(screen.queryByRole('form', { name: 'Pointed element' })).toBeNull();
    tap(60, 40, 'mouse');
    await waitFor(() => expect(bodies().filter(body => body.type === 'pointer').map(body => body.action)).toEqual(['down', 'up']));
  });
});

describe('WorkspaceBrowser View as', () => {
  it('switches to a phone, rotates it and goes back to fitting the panel', async () => {
    await openSurface();
    fireEvent.click(screen.getByRole('button', { name: 'iPhone SE, 375 wide' }));
    await waitFor(() => expect(bodies()).toContainEqual({ type: 'device', name: 'iphone-se', rotated: false }));
    await waitFor(() => expect(screen.getByRole('button', { name: 'iPhone SE, 375 wide' })).toHaveAttribute('aria-pressed', 'true'));
    fireEvent.click(screen.getByRole('button', { name: 'Rotate' }));
    await waitFor(() => expect(bodies()).toContainEqual({ type: 'device', name: 'iphone-se', rotated: true }));
    fireEvent.click(screen.getByRole('button', { name: 'Fit to panel' }));
    await waitFor(() => expect(bodies()).toContainEqual({ type: 'device', name: 'fit', rotated: false }));
  });

  it('shows why the device cannot change while an agent controls the browser', async () => {
    current = { ...current, control: { owner: 'agent', label: 'Fixture agent' } };
    await openSurface();
    expect(screen.getByText('An agent is using the browser. Choose Take control to change the device.')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'iPad, 820 wide' })).toBeDisabled();
  });

  it('offers Open in Safari for a local app', async () => {
    await openSurface();
    expect(screen.getByRole('button', { name: 'Open in Safari on your phone' })).toBeInTheDocument();
  });
});

describe('WorkspaceBrowser Console', () => {
  it('shows the error count from the frame and reads logs only while open and only when they change', async () => {
    current.tabs[0] = { ...current.tabs[0], consoleErrors: 2, logSequence: 3 };
    const entries = [
      { seq: 1, kind: 'console', level: 'info', text: 'hello', location: { url: 'http://localhost:5173/src/main.jsx', line: 4, column: 1 } },
      { seq: 2, kind: 'error', level: 'error', text: 'Error: boom' },
      { seq: 3, kind: 'network', level: 'error', text: 'GET http://localhost:5173/api 500', network: { method: 'GET', url: 'http://localhost:5173/api', status: 500 } },
    ];
    const base = apiFetch.getMockImplementation();
    apiFetch.mockImplementation(async (path, options) => path.includes('/logs') ? response({ tabId: TAB, entries: entries.filter(entry => entry.seq > Number(new URL(path, 'http://x').searchParams.get('since'))), next: 3, dropped: 0, errors: 2 }) : base(path, options));
    await openSurface();
    const button = await screen.findByRole('button', { name: 'Console, 2 errors' });
    await act(async () => { await new Promise(resolve => setTimeout(resolve, 400)); });
    expect(apiFetch.mock.calls.some(([path]) => path.includes('/logs'))).toBe(false);
    fireEvent.click(button);
    const panel = await screen.findByRole('region', { name: 'Console' });
    await within(panel).findByText('Error: boom');
    expect(within(panel).getByText('main.jsx:4')).toBeInTheDocument();
    expect(within(panel).getByText('GET · 500')).toBeInTheDocument();
    await act(async () => { await new Promise(resolve => setTimeout(resolve, 400)); });
    expect(apiFetch.mock.calls.filter(([path]) => path.includes('/logs')).map(([path]) => path)).toEqual([`${BASE}/logs?tabId=${TAB}&since=0`]);
    fireEvent.click(within(panel).getByRole('button', { name: 'Network' }));
    expect(within(panel).queryByText('hello')).toBeNull();
    expect(within(panel).getByText('GET http://localhost:5173/api 500')).toBeInTheDocument();
  });
});
