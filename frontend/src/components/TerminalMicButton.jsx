import { getActiveEnvironment } from '../utils/remoteEnvironments';
import { useCallback, useEffect, useLayoutEffect } from 'react';
import { useVoiceInput } from '../hooks/useVoiceInput';
import { apiFetch } from '../utils/api';
import { AudioWaveform } from './AudioWaveform';

export function TerminalMicButton({ sessionId, disabled, available = true, inline = false, fluidWaveform = false, showLabel = false, onRecordingChange, onStateChange, onTranscript, provider, disclosureOpen }) {
  const handleTranscript = useCallback(async (text) => {
    if (!text) return;

    if (typeof onTranscript === 'function') {
      await onTranscript(text);
      return;
    }

    if (!sessionId) return;

    try {
      await apiFetch(`/api/terminal/${sessionId}/input`, {
        method: 'POST',
        body: { command: text }
      });
    } catch (error) {
      console.error('Failed to send voice input to terminal:', error);
    }
  }, [onTranscript, sessionId]);

  const { isRecording, isChecking, isRequesting, isTranscribing, error, audioStream, toggleRecording, stopRecording, cancelRecording } = useVoiceInput(handleTranscript, { provider, scopeKey: sessionId, available });

  useEffect(() => {
    if (disclosureOpen === false) stopRecording();
  }, [disclosureOpen, stopRecording]);

  useEffect(() => {
    onRecordingChange?.(isRecording && !!audioStream);
  }, [isRecording, audioStream, onRecordingChange]);

  useLayoutEffect(() => {
    onStateChange?.({
      sessionId,
      isRecording,
      isChecking,
      isRequesting,
      isTranscribing,
      error: error || null,
      hasAudioStream: Boolean(audioStream),
      cancelRecording
    });
  }, [sessionId, isRecording, isChecking, isRequesting, isTranscribing, error, audioStream, cancelRecording, onStateChange]);

  // Icon size based on inline mode
  const iconSize = inline ? 16 : 20;

  // Determine tooltip/aria label based on provider and state
  const providerLabel = provider === 'local' ? 'Voice input (local Whisper)' : provider === 'groq' ? 'Voice input (Groq cloud)' : 'Start voice input';
  const ariaLabel = isTranscribing
    ? 'Transcribing voice input'
    : isChecking
    ? 'Checking API...'
    : isRequesting
      ? 'Requesting microphone access'
      : isRecording
        ? 'Stop recording'
        : providerLabel;

  // Show waveform when recording with active stream
  if (isRecording && audioStream) {
    return (
      <div className={inline ? "terminal-mic-inline-container recording-active" : "terminal-mic-container recording-active"}>
        {error && <div className="terminal-mic-error" role={disclosureOpen === false ? undefined : 'alert'}>{error}</div>}
        <div className="audio-waveform-container">
          <AudioWaveform
            audioStream={audioStream}
            width={inline ? 100 : 140}
            height={inline ? 28 : 36}
            barCount={inline ? 20 : 28}
            fluid={fluidWaveform}
          />
          <button
            type="button"
            onClick={toggleRecording}
            className={inline ? "terminal-mic-stop-inline" : "terminal-mic-stop"}
            aria-label="Stop recording"
            title="Stop recording"
          >
            <svg width={iconSize} height={iconSize} viewBox="0 0 24 24" fill="currentColor">
              <rect x="6" y="6" width="12" height="12" rx="2" />
            </svg>
          </button>
        </div>
      </div>
    );
  }

  // Determine button state classes
  const buttonClasses = [
    inline ? 'terminal-mic-button-inline' : 'terminal-mic-button',
    isRecording ? 'recording' : '',
    isChecking ? 'checking' : '',
    isRequesting ? 'requesting' : ''
  ].filter(Boolean).join(' ');

  const buttonElement = (
    <button
      type="button"
      onClick={toggleRecording}
      disabled={Boolean(getActiveEnvironment()) || !available || disabled || isTranscribing || isRequesting || isChecking}
      className={buttonClasses}
      aria-label={ariaLabel}
      title={getActiveEnvironment() ? 'Voice transcription is available on the owning server directly' : ariaLabel}
    >
      {isTranscribing ? (
        <span className="mic-loading">...</span>
      ) : isChecking ? (
        <svg width={iconSize} height={iconSize} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
          <path d="M12 1a3 3 0 0 0-3 3v8a3 3 0 0 0 6 0V4a3 3 0 0 0-3-3z"/>
          <path d="M19 10v2a7 7 0 0 1-14 0v-2"/>
          <line x1="12" y1="19" x2="12" y2="23"/>
          <line x1="8" y1="23" x2="16" y2="23"/>
        </svg>
      ) : isRequesting ? (
        <svg width={iconSize} height={iconSize} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
          <path d="M12 1a3 3 0 0 0-3 3v8a3 3 0 0 0 6 0V4a3 3 0 0 0-3-3z"/>
          <path d="M19 10v2a7 7 0 0 1-14 0v-2"/>
          <line x1="12" y1="19" x2="12" y2="23"/>
          <line x1="8" y1="23" x2="16" y2="23"/>
        </svg>
      ) : isRecording ? (
        <svg width={iconSize} height={iconSize} viewBox="0 0 24 24" fill="currentColor">
          <circle cx="12" cy="12" r="8" />
        </svg>
      ) : provider === 'local' ? (
        // Microphone icon for local Whisper
        <svg width={iconSize} height={iconSize} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
          <path d="M12 2a3 3 0 0 0-3 3v7a3 3 0 0 0 6 0V5a3 3 0 0 0-3-3z" />
          <path d="M19 10v2a7 7 0 0 1-14 0v-2" />
          <line x1="12" y1="19" x2="12" y2="22" />
          <line x1="8" y1="22" x2="16" y2="22" />
        </svg>
      ) : provider === 'groq' ? (
        // Microphone + cloud wave icon for Groq cloud voice input
        <svg width={iconSize} height={iconSize} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
          <path d="M10 3a2.5 2.5 0 0 0-2.5 2.5v6a2.5 2.5 0 0 0 5 0v-6A2.5 2.5 0 0 0 10 3z" />
          <path d="M15.5 10v1.5a5.5 5.5 0 0 1-11 0V10" />
          <line x1="10" y1="17" x2="10" y2="21" />
          <line x1="7" y1="21" x2="13" y2="21" />
          <path d="M18.5 7.5a2.5 2.5 0 0 1 0 5" />
          <path d="M21 5.5a5 5 0 0 1 0 9" />
        </svg>
      ) : (
        // Default mic icon (no provider specified)
        <svg width={iconSize} height={iconSize} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
          <path d="M12 1a3 3 0 0 0-3 3v8a3 3 0 0 0 6 0V4a3 3 0 0 0-3-3z"/>
          <path d="M19 10v2a7 7 0 0 1-14 0v-2"/>
          <line x1="12" y1="19" x2="12" y2="23"/>
          <line x1="8" y1="23" x2="16" y2="23"/>
        </svg>
      )}
      {showLabel && <span>{isTranscribing ? 'Transcribing…' : ariaLabel}</span>}
    </button>
  );

  // Always show error tooltip, even in inline mode
  return (
    <div className={inline ? "terminal-mic-inline-container" : "terminal-mic-container"}>
      {error && <div className="terminal-mic-error" role={disclosureOpen === false ? undefined : 'alert'}>{error}</div>}
      {buttonElement}
    </div>
  );
}
