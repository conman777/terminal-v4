import { act, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { DesktopStatusBar } from './DesktopStatusBar';

vi.mock('../hooks/useMobileDetect', () => ({ useMobileDetect: () => false }));
vi.mock('../contexts/AutocorrectContext', () => ({ useAutocorrect: () => ({ autocorrectEnabled: true, toggleAutocorrect: vi.fn() }) }));
const mic = vi.hoisted(() => ({ states: new Map(), cancel: vi.fn() }));
vi.mock('./TerminalMicButton', async () => {
  const { useLayoutEffect } = await import('react');
  return {
    TerminalMicButton: ({ provider, onStateChange, sessionId }) => {
      useLayoutEffect(() => {
        const recording = mic.states.get(provider) === 'recording';
        onStateChange?.({ sessionId, isRecording: recording, isChecking: false, isRequesting: false, isTranscribing: false, error: null, cancelRecording: mic.cancel });
      }, [provider, onStateChange, sessionId]);
      return <button type="button" aria-label={`mic ${provider}`} />;
    },
  };
});

const props = overrides => ({ sessionId: 'pill', compactConversation: true, composerValue: 'Hello', onComposerChange: vi.fn(), onComposerSubmit: vi.fn(), showTopRow: false, showAiSelector: false,
  composerPrimaryAction: <button type="button">Model fixture</button>, ...overrides });

beforeEach(() => { mic.states.clear(); mic.cancel.mockReset(); });
afterEach(() => vi.useRealTimers());

describe('pill and dock composer', () => {
  it('puts the message, mic and send inside the pill, the model under it, and the former toolbar controls in the plus menu', () => {
    const { container } = render(<DesktopStatusBar {...props({ composerSecondaryAction: <button type="button">Queue fixture</button> })} />);
    const pill = container.querySelector('.status-composer-pill');
    const menu = container.querySelector('.composer-dock .composer-input-options-menu');
    expect({
      pill: [...pill.querySelectorAll('textarea, [aria-label="mic undefined"], button[type="submit"]')].map(node => node.tagName),
      underLine: container.querySelector('.composer-under-line').textContent,
      menu: [...menu.querySelectorAll('button')].map(button => button.getAttribute('aria-label') || button.textContent),
    }).toEqual({
      pill: ['TEXTAREA', 'BUTTON', 'BUTTON'],
      underLine: 'Model fixture',
      menu: ['Add image', 'Queue fixture', 'Disable autocorrect', 'mic local', 'mic groq'],
    });
  });

  it('marks the working state on the line under the pill and swaps send for stop', () => {
    const { container } = render(<DesktopStatusBar {...props({ composerValue: '', isStreaming: true, onInterrupt: vi.fn() })} />);
    expect([container.querySelector('.composer-under-line').dataset.working, screen.getByRole('button', { name: 'Stop response' }).closest('.status-composer-pill') !== null,
      screen.queryByRole('button', { name: 'Send to terminal' })]).toEqual(['true', true, null]);
  });

  it('shows a timer and the listening line while recording, and Escape cancels the recording', () => {
    vi.useFakeTimers();
    mic.states.set(undefined, 'recording');
    const { container } = render(<DesktopStatusBar {...props()} />);
    act(() => { vi.advanceTimersByTime(7000); });
    fireEvent.keyDown(document, { key: 'Escape' });
    expect([container.querySelector('.composer-recording-timer').textContent, screen.getByRole('status').textContent, container.querySelector('.status-composer-pill').dataset.voice, mic.cancel.mock.calls.length])
      .toEqual(['0:07', 'Listening — words appear when you stop', 'recording', 1]);
  });

  it('badges the plus when the menu holds something active', () => {
    const view = render(<DesktopStatusBar {...props()} />);
    const before = view.container.querySelector('.composer-dock-badge');
    view.rerender(<DesktopStatusBar {...props({ composerMenuBadge: true })} />);
    expect([before, view.container.querySelector('.composer-dock-badge') !== null]).toEqual([null, true]);
  });
});
