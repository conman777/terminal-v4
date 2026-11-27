import { render } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { TerminalMicButton } from './TerminalMicButton';

const { voice } = vi.hoisted(() => ({ voice: vi.fn() }));
vi.mock('../hooks/useVoiceInput', () => ({ useVoiceInput: voice }));

describe('voice caller session scopes', () => {
  beforeEach(() => voice.mockReset().mockReturnValue({ toggleRecording: vi.fn() }));

  it('forwards the session identity while retaining the same microphone provider', () => {
    const view = render(<TerminalMicButton provider="local" sessionId="session-a" onTranscript={() => {}} />);
    expect(voice.mock.lastCall[1]).toEqual({ provider: 'local', scopeKey: 'session-a', available: true });
    view.rerender(<TerminalMicButton provider="local" sessionId="session-b" available={false} onTranscript={() => {}} />);
    expect(voice.mock.lastCall[1]).toEqual({ provider: 'local', scopeKey: 'session-b', available: false });
  });
});
