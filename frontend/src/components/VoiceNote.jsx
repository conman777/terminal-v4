import { useCallback, useEffect, useRef, useState } from 'react';

const sampleRate = 16_000;
const maxSeconds = 120;

export function encodeVoiceNote(samples) {
  const wav = new ArrayBuffer(44 + samples.length * 2);
  const view = new DataView(wav);
  const tag = (offset, text) => new Uint8Array(wav, offset, text.length).set(new TextEncoder().encode(text));
  tag(0, 'RIFF');
  view.setUint32(4, wav.byteLength - 8, true);
  tag(8, 'WAVEfmt ');
  view.setUint32(16, 16, true);
  view.setUint16(20, 1, true);
  view.setUint16(22, 1, true);
  view.setUint32(24, sampleRate, true);
  view.setUint32(28, sampleRate * 2, true);
  view.setUint16(32, 2, true);
  view.setUint16(34, 16, true);
  tag(36, 'data');
  view.setUint32(40, wav.byteLength - 44, true);
  samples.forEach((sample, index) => {
    const value = Math.min(1, Math.max(-1, sample));
    view.setInt16(44 + index * 2, value * (value < 0 ? 32768 : 32767), true);
  });
  return wav;
}

async function recordingFile(chunks) {
  const decoder = new OfflineAudioContext(1, 1, sampleRate);
  const decoded = await decoder.decodeAudioData(await new Blob(chunks).arrayBuffer());
  if (!decoded.length) throw new Error('Empty recording');
  const mono = new Float32Array(Math.min(decoded.length, maxSeconds * sampleRate));
  for (let i = 0; i < decoded.numberOfChannels; i++) {
    const channel = decoded.getChannelData(i);
    for (let n = 0; n < mono.length; n++) mono[n] += channel[n] / decoded.numberOfChannels;
  }
  return new File([encodeVoiceNote(mono)], 'voice-note.wav', { type: 'audio/wav' });
}

function release(operation) {
  if (!operation) return;
  clearTimeout(operation.timer);
  const recorder = operation.recorder;
  if (recorder) {
    recorder.onstop = recorder.ondataavailable = recorder.onerror = null;
    if (recorder.state === 'recording') recorder.stop();
  }
  operation.stream?.getTracks().forEach(track => track.stop());
  operation.stream = null;
  if (operation.url) URL.revokeObjectURL(operation.url);
}

export function VoiceNote({ onAttach, onBusy, disabled }) {
  const current = useRef(null);
  const [phase, setPhase] = useState('idle');
  useEffect(() => () => {
    release(current.current);
    current.current = null;
    onBusy(false);
  }, [onBusy]);

  const reset = useCallback((next = 'idle') => {
    release(current.current);
    current.current = null;
    onBusy(false);
    setPhase(next);
  }, [onBusy]);

  useEffect(() => {
    if (phase !== 'recording' && phase !== 'requesting') return;
    function cancelIfHidden() {
      if (disabled || document.hidden) reset();
    }
    cancelIfHidden();
    document.addEventListener('visibilitychange', cancelIfHidden);
    return () => document.removeEventListener('visibilitychange', cancelIfHidden);
  }, [phase, disabled, reset]);

  async function start() {
    if (disabled || current.current) return;
    const operation = {};
    current.current = operation;
    setPhase('requesting');
    onBusy(true);
    const active = () => current.current === operation;
    try {
      operation.stream = await navigator.mediaDevices.getUserMedia({ audio: true });
      if (!active()) { release(operation); return; }
      const recorder = new MediaRecorder(operation.stream);
      operation.recorder = recorder;
      const chunks = [];
      recorder.ondataavailable = event => { if (active()) chunks.push(event.data); };
      recorder.onerror = () => { if (active()) reset('error'); };
      recorder.onstop = async () => {
        if (!active()) return;
        release(operation);
        setPhase('encoding');
        try {
          const file = await recordingFile(chunks);
          if (!active()) return;
          operation.file = file;
          operation.url = URL.createObjectURL(file);
          setPhase('review');
        } catch { if (active()) reset('error'); }
      };
      recorder.start();
      operation.timer = setTimeout(() => { if (active() && recorder.state === 'recording') recorder.stop(); }, maxSeconds * 1000);
      setPhase('recording');
    } catch { if (active()) reset('error'); }
  }

  if (!navigator.mediaDevices?.getUserMedia || typeof MediaRecorder === 'undefined' || typeof OfflineAudioContext === 'undefined') return null;
  return <div className="voice-note user-image-draft-actions">
    {phase === 'error' && <span role="alert">Could not record audio. Check microphone access and try again.</span>}
    {phase === 'idle' || phase === 'error'
      ? <button type="button" disabled={disabled} onClick={start}>Record voice note</button>
      : <>
        {phase === 'requesting' && <span role="status">Requesting microphone access…</span>}
        {phase === 'recording' && <><span role="status">Recording audio · 2 minute limit</span>
          <button type="button" onClick={() => { if (current.current?.recorder.state === 'recording') current.current.recorder.stop(); }}>Stop recording</button></>}
        {phase === 'encoding' && <span role="status">Preparing audio…</span>}
        {phase === 'review' && <>
          <audio aria-label="Review voice note" controls src={current.current.url} />
          <span>Attach to save on this device and upload to your V4 server. Send shares the audio with OpenRouter.</span>
          <button type="button" disabled={disabled} onClick={() => {
            const note = current.current?.file;
            if (!note) return;
            reset();
            onAttach(note);
          }}>Attach voice note</button>
        </>}
        <button type="button" onClick={() => reset()}>Discard voice note</button>
      </>}
  </div>;
}
