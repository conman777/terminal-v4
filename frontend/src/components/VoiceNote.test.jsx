import { afterEach, expect, it, vi } from 'vitest';
import { fireEvent, render, screen } from '@testing-library/react';
import { VoiceNote, encodeVoiceNote } from './VoiceNote';

afterEach(() => { vi.unstubAllGlobals(); vi.restoreAllMocks(); });

it('encodes only 16 kHz mono PCM wrapped as WAV', () => {
  const bytes = encodeVoiceNote(new Float32Array([-1, 0, 1]));
  const view = new DataView(bytes);
  expect([new TextDecoder().decode(bytes.slice(0, 4)), view.getUint32(24, true), view.getUint32(40, true), view.getInt16(44, true), view.getInt16(48, true)]).toEqual(['RIFF', 16000, 6, -32768, 32767]);
});

it('does not open a mic until clicked and stops a late stream on unmount', async () => {
  const stop = vi.fn();
  let resolve;
  const getUserMedia = vi.fn(() => new Promise(done => { resolve = done; }));
  vi.stubGlobal('navigator', { mediaDevices: { getUserMedia } });
  vi.stubGlobal('MediaRecorder', class {});
  vi.stubGlobal('OfflineAudioContext', class {});
  const onAttach = vi.fn();
  const view = render(<VoiceNote onAttach={onAttach} onBusy={vi.fn()} />);
  expect(getUserMedia).not.toHaveBeenCalled();
  fireEvent.click(screen.getByRole('button', { name: 'Record voice note' }));
  expect(getUserMedia).toHaveBeenCalledWith({ audio: true });
  view.unmount();
  resolve({ getTracks: () => [{ stop }] });
  await Promise.resolve();
  expect(stop).toHaveBeenCalledTimes(1);
  expect(onAttach).not.toHaveBeenCalled();
});

it('releases the microphone and waits for explicit confirmation before uploading WAV audio', async () => {
  const stop = vi.fn(), onAttach = vi.fn();
  vi.stubGlobal('Blob', class extends Blob { async arrayBuffer() { return new ArrayBuffer(4); } });
  vi.stubGlobal('navigator', { mediaDevices: { getUserMedia: async () => ({ getTracks: () => [{ stop }] }) } });
  vi.stubGlobal('MediaRecorder', class {
    start() { this.state = 'recording'; }
    stop() { this.state = 'inactive'; this.ondataavailable({ data: new Blob(['audio']) }); this.onstop(); }
  });
  vi.stubGlobal('OfflineAudioContext', class {
    async decodeAudioData() { return { getChannelData: () => new Float32Array([0.02]), numberOfChannels: 1, length: 1 }; }
  });
  vi.stubGlobal('URL', { createObjectURL: () => 'blob:voice', revokeObjectURL: vi.fn() });
  const view = render(<VoiceNote onBusy={vi.fn()} onAttach={onAttach} />);
  fireEvent.click(screen.getByRole('button', { name: 'Record voice note' }));
  fireEvent.click(await screen.findByRole('button', { name: 'Stop recording' }));
  const confirm = await screen.findByRole('button', { name: 'Attach voice note' });
  expect(stop).toHaveBeenCalledTimes(1);
  expect(onAttach).not.toHaveBeenCalled();
  fireEvent.click(confirm);
  expect(onAttach).toHaveBeenCalledWith(expect.objectContaining({ type: 'audio/wav', size: 46 }));
  view.unmount();
  expect(URL.revokeObjectURL).toHaveBeenCalledWith('blob:voice');
});

it('stops the stream when recording permission in the composer is withdrawn', async () => {
  const stop = vi.fn();
  vi.stubGlobal('navigator', { mediaDevices: { getUserMedia: async () => ({ getTracks: () => [{ stop }] }) } });
  vi.stubGlobal('MediaRecorder', class {
    start() { this.state = 'recording'; }
    stop() { this.state = 'inactive'; }
  });
  vi.stubGlobal('OfflineAudioContext', class {});
  const props = { onBusy: vi.fn(), onAttach: vi.fn() };
  const view = render(<VoiceNote {...props} />);
  fireEvent.click(screen.getByRole('button', { name: 'Record voice note' }));
  await screen.findByRole('button', { name: 'Stop recording' });
  view.rerender(<VoiceNote {...props} disabled />);
  expect(stop).toHaveBeenCalledOnce();
  expect(props.onAttach).not.toHaveBeenCalled();
});
