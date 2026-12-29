// UNAPPLIED preview. Real production StatusBar, injected presentation controller.
// No upload, native clipboard, IndexedDB, Blob durability, or parent integration proof.
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { DesktopStatusBar } from './DesktopStatusBar';
import { browserPickImageName, buildBrowserPickContext, rememberBrowserPickImage } from '../utils/browserPick';
import { joinContext } from './composer-context/composerContext';

vi.mock('../contexts/AutocorrectContext', () => ({ useAutocorrect: () => ({ autocorrectEnabled: false, toggleAutocorrect: vi.fn() }) }));
vi.mock('../utils/api', () => ({ uploadScreenshot: vi.fn(), apiFetch: vi.fn(), apiGet: vi.fn(), apiPost: vi.fn(), apiPut: vi.fn(), apiDelete: vi.fn() }));
vi.mock('../utils/clipboardImage', () => ({ getImageFileFromDataTransfer: vi.fn() }));
import { uploadScreenshot, apiFetch } from '../utils/api';
import { getImageFileFromDataTransfer } from '../utils/clipboardImage';

const A = { localId: '11111111-1111-4111-8111-111111111111', name: 'same.png', mimeType: 'image/png', bytes: 67, status: 'ready', error: '', previewUrl: '' };
const B = { ...A, localId: '22222222-2222-4222-8222-222222222222', name: 'second.webp', mimeType: 'image/webp', bytes: 68 };
function controller(overrides = {}) {
  return {
    scopeKey: JSON.stringify(['gui-fixture-owner', window.location.origin + '/', 'home', 'ss-gui-fixture']), generation: 1,
    items: [A],
    admission: { state: 'allowed', reason: '' }, canAdd: true, canSend: true, error: '', isHydrating: false, isSaving: false,
    pendingPreviousSend: null, addFiles: vi.fn(async () => {}), removeImage: vi.fn(async () => {}), retryUpload: vi.fn(async () => {}),
    checkPreviousSend: vi.fn(async () => {}), retryPreviousSend: vi.fn(async () => {}), ...overrides,
  };
}
function props(overrides = {}) {
  return {
    sessionId: 'ss-gui-fixture', composerValue: '', composerAttachments: [], attachmentsEnabled: false,
    onComposerChange: vi.fn(), onComposerSubmit: vi.fn(), onComposerAttachmentAdd: vi.fn(), onComposerAttachmentRemove: vi.fn(),
    showTopRow: false, showComposerFooter: false, showAiSelector: false, showMicButtons: false, showAutocorrectToggle: false,
    userImages: controller(), ...overrides,
  };
}
const send = () => screen.getByRole('button', { name: 'Send to terminal' });
const textbox = () => screen.getByRole('textbox', { name: 'Command composer' });
const transfer = files => ({ types: ['Files'], files, items: files.map(file => ({ kind: 'file', type: file.type, getAsFile: () => file })), getData: () => '' });
beforeEach(() => { Object.keys(localStorage).filter(key => key.startsWith('tv4:file-transfer-review:v1:')).forEach(key => localStorage.removeItem(key)); vi.clearAllMocks(); getImageFileFromDataTransfer.mockResolvedValue(null); });
afterEach(() => vi.restoreAllMocks());

describe('owned image controller presentation in the real shared StatusBar', () => {
  it.each([false, true])('announces a shared and caught upload error once in compact mode %s', async compactConversation => {
    const message = 'The upload receipt is invalid or expired.';
    const userImages = controller({ items: [{ ...A, status: 'error', error: 'upload_unconfirmed' }], canSend: false,
      retryUpload: vi.fn().mockRejectedValue(new Error(message)) });
    const view = render(<DesktopStatusBar {...props({ userImages, compactConversation, composerValue: 'Keep this draft' })} />);
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Retry image upload same.png' })); });
    view.rerender(<DesktopStatusBar {...props({ userImages: { ...userImages, error: message }, compactConversation, composerValue: 'Keep this draft' })} />);
    expect(screen.getAllByText(message, { exact: true })).toHaveLength(1);
    expect(send()).toBeDisabled();
    expect(textbox()).toHaveValue('Keep this draft');
  });

  it('retains distinct shared and caught failures', async () => {
    const sharedError = 'The upload receipt is invalid or expired.';
    const actionError = 'Image removal could not be confirmed. Retry removal.';
    const userImages = controller({ items: [{ ...A, status: 'error' }], error: sharedError, canSend: false,
      removeImage: vi.fn().mockRejectedValue(new Error(actionError)) });
    render(<DesktopStatusBar {...props({ userImages })} />);
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Remove image same.png' })); });
    expect(screen.getAllByRole('alert').map(node => node.textContent)).toEqual([sharedError, actionError]);
  });

  it('enables a ready image-only draft and submits the unchanged empty text once', () => {
    const onComposerSubmit = vi.fn(); render(<DesktopStatusBar {...props({ onComposerSubmit })} />);
    expect(send()).toBeEnabled(); fireEvent.click(send());
    expect(onComposerSubmit).toHaveBeenCalledExactlyOnceWith('');
    expect(uploadScreenshot).not.toHaveBeenCalled(); expect(apiFetch).not.toHaveBeenCalled();
  });

  describe('pictures from the Browser\'s Add to message', () => {
    const picture = '~/screenshots/screenshot-0d6f3f2e-5c1a-4b7e-9f0a-1234567890ab.png';
    const PNG = new Uint8Array([137, 80, 78, 71, 13, 10, 26, 10, 1, 2, 3]);
    const chip = () => buildBrowserPickContext({ label: 'button · Hero.jsx:42', tag: 'button', url: 'http://localhost:5173/' }, picture);
    const draft = (...chips) => joinContext(chips, 'Make it bigger');

    it('attaches a chip\'s picture from its saved copy on the start screen and in a thread opened later (reload, id change)', async () => {
      const added = chip();
      apiFetch.mockResolvedValue({ ok: true, arrayBuffer: async () => PNG.slice().buffer });
      const scopeKey = JSON.stringify(['gui-fixture-owner', window.location.origin + '/', 'home', 'workspace-start']);
      const blocked = controller({ scopeKey, items: [], canAdd: false });
      const view = render(<DesktopStatusBar {...props({ sessionId: 'workspace-start', userImages: blocked, composerValue: draft(added) })} />);
      expect(apiFetch).not.toHaveBeenCalled();
      const ready = controller({ scopeKey, items: [] });
      view.rerender(<DesktopStatusBar {...props({ sessionId: 'workspace-start', userImages: ready, composerValue: draft(added) })} />);
      await waitFor(() => expect(ready.addFiles).toHaveBeenCalledTimes(1));
      expect(apiFetch).toHaveBeenCalledExactlyOnceWith(`/api/files/download?path=${encodeURIComponent(picture)}`);
      const [[files, options]] = ready.addFiles.mock.calls;
      expect([files.map(file => [file.name, file.type, file.size]), options]).toEqual([[[browserPickImageName(added.id), 'image/png', PNG.length]], { source: 'browser' }]);
      view.rerender(<DesktopStatusBar {...props({ sessionId: 'workspace-start', userImages: controller({ scopeKey, items: [] }), composerValue: draft(added) })} />);
      await act(async () => {});
      expect(apiFetch).toHaveBeenCalledTimes(1);
    });

    it('uses the picture it just added without reading it back, and ignores a saved file that is not a PNG', async () => {
      const fresh = chip(), other = chip();
      const file = new File([PNG], 'button-Hero.jsx-42.png', { type: 'image/png' });
      rememberBrowserPickImage(fresh.id, file);
      apiFetch.mockResolvedValue({ ok: true, arrayBuffer: async () => new TextEncoder().encode('<html>').buffer });
      const userImages = controller({ items: [] });
      render(<DesktopStatusBar {...props({ userImages, composerValue: draft(fresh, other) })} />);
      await waitFor(() => expect(userImages.addFiles).toHaveBeenCalledTimes(1));
      expect(userImages.addFiles.mock.calls[0][0].map(item => item.name)).toEqual([browserPickImageName(fresh.id)]);
      expect(apiFetch).toHaveBeenCalledExactlyOnceWith(`/api/files/download?path=${encodeURIComponent(picture)}`);
    });

    it('removes the picture with its chip and leaves other images alone', async () => {
      const kept = chip(), removed = chip();
      const keptImage = { ...A, localId: '33333333-3333-4333-8333-333333333333', name: browserPickImageName(kept.id) };
      const removedImage = { ...A, localId: '44444444-4444-4444-8444-444444444444', name: browserPickImageName(removed.id) };
      const userImages = controller({ items: [A, keptImage, removedImage] });
      const view = render(<DesktopStatusBar {...props({ userImages, composerValue: draft(kept, removed) })} />);
      await act(async () => {});
      expect(userImages.removeImage).not.toHaveBeenCalled();
      view.rerender(<DesktopStatusBar {...props({ userImages, composerValue: draft(kept) })} />);
      await waitFor(() => expect(userImages.removeImage).toHaveBeenCalledExactlyOnceWith(removedImage.localId));
      expect(userImages.addFiles).not.toHaveBeenCalled(); expect(apiFetch).not.toHaveBeenCalled();
    });

    it('never strips a picture while the draft is still loading or a send is pending', async () => {
      const sent = chip();
      const image = { ...A, localId: '55555555-5555-4555-8555-555555555555', name: browserPickImageName(sent.id) };
      const loading = controller({ items: [image] });
      const first = render(<DesktopStatusBar {...props({ userImages: loading, composerValue: '' })} />);
      await act(async () => {});
      expect(loading.removeImage).not.toHaveBeenCalled();
      first.unmount();
      const sending = controller({ items: [image] });
      const view = render(<DesktopStatusBar {...props({ userImages: sending, composerValue: draft(sent) })} />);
      await act(async () => {});
      view.rerender(<DesktopStatusBar {...props({ userImages: { ...sending, pendingPreviousSend: { requestId: '66666666-6666-4666-8666-666666666666', status: 'sending' } }, composerValue: '' })} />);
      await act(async () => {});
      expect(sending.removeImage).not.toHaveBeenCalled();
    });
  });

  it('passes the ordered multiple picker files to the controller instead of the legacy path uploader', async () => {
    const userImages = controller({ items: [] }); render(<DesktopStatusBar {...props({ userImages })} />);
    const input = screen.getByLabelText('Choose images');
    expect(input).toHaveAttribute('type', 'file'); expect(input).toHaveAttribute('multiple');
    expect(input.getAttribute('accept')).toBe('image/png,image/jpeg,image/gif,image/webp,.png,.jpg,.jpeg,.gif,.webp');
    const files = [new File(['a'], 'first.png', { type: 'image/png' }), new File(['b'], 'second.webp', { type: 'image/webp' })];
    fireEvent.click(screen.getByRole('button', { name: 'Add image' }));
    await act(async () => { fireEvent.change(input, { target: { files } }); });
    expect(userImages.addFiles).toHaveBeenCalledExactlyOnceWith(files, { source: 'picker' });
    expect(uploadScreenshot).not.toHaveBeenCalled(); expect(apiFetch).not.toHaveBeenCalled();
  });

  it('pastes actual image items and exact raw plaintext at the selection without inserting a path', async () => {
    const userImages = controller({ items: [] }), raw = '\ufeff A\u0085B\r\n ', onComposerChange = vi.fn();
    render(<DesktopStatusBar {...props({ userImages, composerValue: 'left RIGHT tail', onComposerChange })} />);
    textbox().setSelectionRange(5, 10);
    const files = [new File(['a'], 'paste.png', { type: 'image/png' })];
    const clipboardData = { ...transfer(files), getData: type => type === 'text/plain' ? raw : '' };
    await act(async () => { fireEvent.paste(textbox(), { clipboardData }); });
    expect(userImages.addFiles).toHaveBeenCalledExactlyOnceWith(files, { source: 'paste' });
    // The callback retains supplied CRLF bytes; HTML textarea .value itself
    // normalizes line endings, so it is not the raw persistence assertion.
    expect(onComposerChange).toHaveBeenCalledExactlyOnceWith('left ' + raw + ' tail');
    expect(uploadScreenshot).not.toHaveBeenCalled();
  });

  it('drops the complete ordered actual file batch through the same controller', async () => {
    const userImages = controller({ items: [] }); render(<DesktopStatusBar {...props({ userImages })} />);
    const files = [new File(['a'], 'one.png', { type: 'image/png' }), new File(['b'], 'two.gif', { type: 'image/gif' })];
    await act(async () => { fireEvent.drop(textbox().closest('form'), { dataTransfer: transfer(files) }); });
    expect(userImages.addFiles).toHaveBeenCalledExactlyOnceWith(files, { source: 'drop' });
    expect(uploadScreenshot).not.toHaveBeenCalled(); expect(apiFetch).not.toHaveBeenCalled();
  });

  it('does not submit folder entries to the image controller', async () => {
    const userImages = controller({ items: [] });
    render(<DesktopStatusBar {...props({ userImages, composerValue: 'Keep this draft' })} />);
    const file = new File(['a'], 'one.png', { type: 'image/png' });
    await act(async () => { fireEvent.drop(textbox().closest('form'), { dataTransfer: { types: ['Files'], files: [file], items: [{ kind: 'file', webkitGetAsEntry: () => ({ isDirectory: true }) }] } }); });
    expect(userImages.addFiles).not.toHaveBeenCalled();
    expect(screen.getByRole('alert')).toHaveTextContent(/folders.*cannot.*attached/i);
    expect(textbox()).toHaveValue('Keep this draft');
    expect(send()).toBeDisabled();
    fireEvent.click(screen.getByRole('button', { name: 'Continue with current files' }));
    expect(send()).toBeEnabled();
  });

  it('rejects folder entries on paste without changing the draft', async () => {
    const userImages = controller({ items: [] }), onComposerChange = vi.fn();
    render(<DesktopStatusBar {...props({ userImages, composerValue: 'Keep this draft', onComposerChange })} />);
    const file = new File(['a'], 'one.png', { type: 'image/png' });
    await act(async () => { fireEvent.paste(textbox(), { clipboardData: { files: [file], items: [{ kind: 'file', webkitGetAsEntry: () => ({ isDirectory: true }) }], getData: () => 'replace text' } }); });
    expect(userImages.addFiles).not.toHaveBeenCalled();
    expect(screen.getByRole('alert')).toHaveTextContent(/folders.*cannot.*attached/i);
    expect(onComposerChange).not.toHaveBeenCalled();
  });

  it('holds sending when an image batch is rejected until the user reviews it', async () => {
    const userImages = controller({ items: [], addFiles: vi.fn(async () => { throw new Error('Unsupported image'); }) });
    const onComposerSubmit = vi.fn();
    render(<DesktopStatusBar {...props({ userImages, composerValue: 'Keep this draft', onComposerSubmit })} />);
    const file = new File(['a'], 'bad.svg', { type: 'image/svg+xml' });
    await act(async () => { fireEvent.drop(textbox().closest('form'), { dataTransfer: transfer([file]) }); });
    expect(screen.getByRole('alert')).toHaveTextContent('Unsupported image');
    expect(send()).toBeDisabled();
    fireEvent.submit(textbox().closest('form'));
    expect(onComposerSubmit).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole('button', { name: 'Continue with current files' }));
    expect(send()).toBeEnabled();
  });

  it('restores the review hold for a rejected image batch after remount', async () => {
    const userImages = controller({ items: [], addFiles: vi.fn(async () => { throw new Error('Unsupported image'); }) });
    const view = render(<DesktopStatusBar {...props({ userImages, composerValue: 'Keep this draft' })} />);
    await act(async () => { fireEvent.drop(textbox().closest('form'), { dataTransfer: transfer([new File(['a'], 'bad.svg', { type: 'image/svg+xml' })]) }); });
    expect(send()).toBeDisabled();
    view.unmount();
    render(<DesktopStatusBar {...props({ userImages, composerValue: 'Keep this draft' })} />);
    expect(screen.getByRole('alert')).toHaveTextContent(/previous file selection.*check/i);
    expect(send()).toBeDisabled();
    fireEvent.click(screen.getByRole('button', { name: 'Continue with current files' }));
    expect(send()).toBeEnabled();
  });

  it('blocks same-tick submission while an image batch is still being admitted', async () => {
    let finish;
    const userImages = controller({ items: [], addFiles: vi.fn(() => new Promise(resolve => { finish = resolve; })) });
    const onComposerSubmit = vi.fn();
    render(<DesktopStatusBar {...props({ userImages, composerValue: 'Keep this draft', onComposerSubmit })} />);
    const file = new File(['a'], 'one.png', { type: 'image/png' });
    act(() => {
      fireEvent.drop(textbox().closest('form'), { dataTransfer: transfer([file]) });
      textbox().closest('form').dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }));
      fireEvent.keyDown(textbox(), { key: 'Enter' });
    });
    expect(onComposerSubmit).not.toHaveBeenCalled();
    expect(send()).toBeDisabled();
    await act(async () => finish());
    expect(send()).toBeEnabled();
  });

  it('keeps a review record if an image selection is still pending when the composer unmounts', async () => {
    let finish;
    const userImages = controller({ items: [], addFiles: vi.fn(() => new Promise(resolve => { finish = resolve; })) });
    const view = render(<DesktopStatusBar {...props({ userImages, composerValue: 'Keep this draft' })} />);
    fireEvent.drop(textbox().closest('form'), { dataTransfer: transfer([new File(['a'], 'one.png', { type: 'image/png' })]) });
    expect(send()).toBeDisabled();
    view.unmount();
    render(<DesktopStatusBar {...props({ userImages, composerValue: 'Keep this draft' })} />);
    expect(screen.getByRole('alert')).toHaveTextContent(/previous file selection.*check/i);
    expect(send()).toBeDisabled();
    await act(async () => finish());
    expect(send()).toBeDisabled();
  });

  it('does not submit between a rejected image batch and its review state rendering', async () => {
    let reject;
    const userImages = controller({ items: [], addFiles: vi.fn(() => new Promise((_, fail) => { reject = fail; })) });
    const onComposerSubmit = vi.fn();
    render(<DesktopStatusBar {...props({ userImages, composerValue: 'Keep this draft', onComposerSubmit })} />);
    const file = new File(['a'], 'one.png', { type: 'image/png' });
    fireEvent.drop(textbox().closest('form'), { dataTransfer: transfer([file]) });
    await act(async () => {
      reject(new Error('Synthetic rejection'));
      for (let index = 0; index < 10; index += 1) await Promise.resolve();
      textbox().closest('form').dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }));
    });
    expect(onComposerSubmit).not.toHaveBeenCalled();
    expect(send()).toBeDisabled();
    expect(screen.getByRole('button', { name: 'Continue with current files' })).toBeVisible();
  });

  it('keeps false, unknown, and paired admission blocked without silently sending the text alone', async () => {
    for (const reason of ['This model does not accept images.', 'Image support is not confirmed for this model.', 'Images are available on your home server. Switch from the paired environment to attach images.']) {
      const userImages = controller({ admission: { state: 'blocked', reason }, canAdd: false, canSend: false });
      const onComposerSubmit = vi.fn(), view = render(<DesktopStatusBar {...props({ userImages, composerValue: 'Keep raw text', onComposerSubmit })} />);
      expect(screen.getByRole('button', { name: 'Add image' })).toBeDisabled(); expect(screen.getByText(reason)).toBeVisible(); expect(send()).toBeDisabled();
      const files = [new File(['a'], 'blocked.png', { type: 'image/png' })];
      await act(async () => {
        fireEvent.paste(textbox(), { clipboardData: transfer(files) });
        fireEvent.drop(textbox().closest('form'), { dataTransfer: transfer(files) }); fireEvent.click(send());
      });
      expect(userImages.addFiles).not.toHaveBeenCalled(); expect(onComposerSubmit).not.toHaveBeenCalled(); expect(textbox()).toHaveValue('Keep raw text');
      expect(uploadScreenshot).not.toHaveBeenCalled(); expect(apiFetch).not.toHaveBeenCalled(); view.unmount();
    }
  });

  it('shows distinct saving, saved, uploading, failure and missing-byte states while disabling partial Send', () => {
    const states = [['saving', 'Saving image…'], ['saved', 'Saved on device'], ['uploading', 'Uploading…'], ['error', 'Image upload failed'], ['missing_bytes', 'Original image bytes unavailable']];
    for (const [status, label] of states) {
      const userImages = controller({ items: [{ ...A, status }], canSend: false });
      const view = render(<DesktopStatusBar {...props({ userImages, composerValue: 'Do not omit this image' })} />);
      expect(within(screen.getByRole('region', { name: 'Image attachments' })).getByText(label)).toBeVisible();
      expect(send()).toBeDisabled(); expect(textbox()).toBeEnabled(); view.unmount();
    }
  });

  it('removes and retries by local identity with duplicate names without submitting the ordinary draft', async () => {
    const failed = { ...B, name: A.name, status: 'error', error: 'Synthetic upload failure' };
    const userImages = controller({ items: [A, failed], canSend: false }), onComposerSubmit = vi.fn();
    render(<DesktopStatusBar {...props({ userImages, onComposerSubmit, composerValue: 'Keep my text' })} />);
    const region = screen.getByRole('region', { name: 'Image attachments' });
    await act(async () => {
      fireEvent.click(within(region).getAllByRole('button', { name: 'Remove image same.png' })[0]);
      fireEvent.click(within(region).getByRole('button', { name: 'Retry image upload same.png' }));
    });
    expect(userImages.removeImage).toHaveBeenCalledExactlyOnceWith(A.localId); expect(userImages.retryUpload).toHaveBeenCalledExactlyOnceWith(B.localId);
    expect(onComposerSubmit).not.toHaveBeenCalled(); expect(textbox()).toHaveValue('Keep my text'); expect(uploadScreenshot).not.toHaveBeenCalled();
  });

  it('offers explicit previous-send Check and Retry without replacing or submitting a newer draft', async () => {
    const userImages = controller({ canSend: false, pendingPreviousSend: { requestId: '44444444-4444-4444-8444-444444444444', status: 'unknown', body: { text: 'Frozen previous' } } });
    const onComposerSubmit = vi.fn(); render(<DesktopStatusBar {...props({ userImages, onComposerSubmit, composerValue: 'Newer raw draft\ufeff' })} />);
    expect(screen.getByText('Previous send outcome unknown')).toBeVisible(); expect(screen.getByText('Frozen previous')).toBeVisible();
    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: 'Check previous send' })); fireEvent.click(screen.getByRole('button', { name: 'Retry previous send' }));
    });
    expect(userImages.checkPreviousSend).toHaveBeenCalledExactlyOnceWith(); expect(userImages.retryPreviousSend).toHaveBeenCalledExactlyOnceWith();
    expect(onComposerSubmit).not.toHaveBeenCalled(); expect(textbox()).toHaveValue('Newer raw draft\ufeff'); expect(send()).toBeDisabled();
  });

  it('preserves healthy text-only Send with unknown image support and the existing disabled Add image guard', () => {
    const userImages = controller({ items: [], admission: { state: 'blocked', reason: 'Image support is not confirmed for this model.' }, canAdd: false, canSend: true });
    const onComposerSubmit = vi.fn(), raw = ' \ufeffText-only draft\u0085 ';
    render(<DesktopStatusBar {...props({ userImages, composerValue: raw, onComposerSubmit })} />);
    expect(screen.getByRole('button', { name: 'Add image' })).toBeDisabled(); expect(send()).toBeEnabled(); fireEvent.click(send());
    expect(onComposerSubmit).toHaveBeenCalledExactlyOnceWith(raw);
  });

  it.each(['paste', 'drop'])('requires review when an image %s cannot be admitted to a text-only draft', async source => {
    const userImages = controller({ items: [], admission: { state: 'blocked', reason: 'Image support is not confirmed for this model.' }, canAdd: false, canSend: true });
    const onComposerSubmit = vi.fn();
    render(<DesktopStatusBar {...props({ userImages, composerValue: 'Keep this draft', onComposerSubmit })} />);
    const files = [new File(['a'], 'blocked.png', { type: 'image/png' })];
    await act(async () => {
      if (source === 'paste') fireEvent.paste(textbox(), { clipboardData: transfer(files) });
      else fireEvent.drop(textbox().closest('form'), { dataTransfer: transfer(files) });
    });
    expect(userImages.addFiles).not.toHaveBeenCalled();
    expect(send()).toBeDisabled();
    expect(screen.getByRole('button', { name: 'Continue with current files' })).toBeVisible();
    expect(onComposerSubmit).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole('button', { name: 'Continue with current files' }));
    expect(send()).toBeEnabled();
  });

  it('preserves the legacy filesystem screenshot path when no owned controller is supplied', async () => {
    const file = new File(['a'], 'legacy.png', { type: 'image/png' }), onComposerAttachmentAdd = vi.fn();
    getImageFileFromDataTransfer.mockResolvedValue(file); uploadScreenshot.mockResolvedValue('/synthetic/legacy.png');
    render(<DesktopStatusBar {...props({ userImages: undefined, attachmentsEnabled: true, onComposerAttachmentAdd })} />);
    await act(async () => { fireEvent.paste(textbox(), { clipboardData: transfer([file]) }); });
    await waitFor(() => expect(onComposerAttachmentAdd).toHaveBeenCalledExactlyOnceWith({ name: 'legacy.png', path: '/synthetic/legacy.png' }));
    expect(uploadScreenshot).toHaveBeenCalledExactlyOnceWith(file);
  });
});

it('reserves voice notes for confirmed audio models and cancels on changing the active session', async () => {
  const stop = vi.fn();
  const getUserMedia = vi.fn(async () => ({ getTracks: () => [{ stop }] }));
  const original = Object.getOwnPropertyDescriptor(navigator, 'mediaDevices');
  Object.defineProperty(navigator, 'mediaDevices', { configurable: true, value: { getUserMedia } });
  vi.stubGlobal('MediaRecorder', class {
    start() { this.state = 'recording'; }
    stop() { this.state = 'inactive'; }
  });
  vi.stubGlobal('OfflineAudioContext', class {});
  try {
    const options = props({ showMicButtons: true, compactConversation: true, composerValue: 'Draft' });
    const view = render(<DesktopStatusBar {...options} />);
    expect(screen.queryByRole('button', { name: 'Record voice note' })).toBeNull();
    const userImages = controller({ admission: { state: 'allowed', audioInput: true } });
    view.rerender(<DesktopStatusBar {...options} userImages={userImages} />);
    expect(getUserMedia).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole('button', { name: 'Record voice note' }));
    await screen.findByRole('button', { name: 'Stop recording' });
    expect(send()).toBeDisabled();
    view.rerender(<DesktopStatusBar {...options} sessionId="different" userImages={userImages} />);
    expect(stop).toHaveBeenCalledOnce();
    expect(userImages.addFiles).not.toHaveBeenCalled();
    expect(options.onComposerChange).not.toHaveBeenCalled();
  } finally {
    if (original) Object.defineProperty(navigator, 'mediaDevices', original);
    else delete navigator.mediaDevices;
    vi.unstubAllGlobals();
  }
});

describe('pressing Enter while V4\'s own agent is working', () => {
  const busy = (overrides = {}, images = {}) => props({ isStreaming: true, composerValue: 'Do this next', userImages: controller({ items: [], canSend: false, ...images }), ...overrides });
  const enter = () => fireEvent.keyDown(textbox(), { key: 'Enter' });

  it('hands text to the queue when there is one', () => {
    const current = busy({ canQueueText: true });
    render(<DesktopStatusBar {...current} />);
    enter();
    expect([current.onComposerSubmit.mock.calls, screen.queryByRole('alert')]).toEqual([[['Do this next']], null]);
  });

  it('says why nothing was sent without a queue, until the agent finishes', () => {
    const current = busy();
    const view = render(<DesktopStatusBar {...current} />);
    enter();
    expect(screen.getByRole('alert')).toHaveTextContent('The agent is still working. Your message is kept here');
    expect(current.onComposerSubmit).not.toHaveBeenCalled();
    view.rerender(<DesktopStatusBar {...current} isStreaming={false} />);
    expect(screen.queryByRole('alert')).toBeNull();
  });

  it('says that pictures cannot wait in the queue', () => {
    const current = busy({ canQueueText: true }, { items: [A] });
    render(<DesktopStatusBar {...current} />);
    enter();
    expect(screen.getByRole('alert')).toHaveTextContent('Pictures cannot wait in the queue.');
    expect(current.onComposerSubmit).not.toHaveBeenCalled();
  });
});
