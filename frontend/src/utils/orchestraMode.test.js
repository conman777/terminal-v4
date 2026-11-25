import { beforeEach, describe, expect, it, vi } from 'vitest';
import {
  ORCHESTRA_INSTRUCTIONS,
  isOrchestraMessage,
  parseStepReference,
  readOrchestraChoice,
  subscribeOrchestraViews,
  threadUsesOrchestra,
  stripOrchestraInstructions,
  withOrchestraInstructions,
  writeOrchestraView,
} from './orchestraMode';

describe('withOrchestraInstructions', () => {
  it('appends the tagged instructions after the user text', () => {
    const sent = withOrchestraInstructions('Improve the composer');
    expect(sent).toBe(`Improve the composer\n\n<orchestra-mode>\n${ORCHESTRA_INSTRUCTIONS}\n</orchestra-mode>`);
  });

  it('prefixes a step reference when replying to a step', () => {
    const sent = withOrchestraInstructions('Keep it to one row', { step: 'Task 1 · Attachment tray' });
    expect(stripOrchestraInstructions(sent)).toBe('[Re: Task 1 · Attachment tray] Keep it to one row');
  });
});

describe('plan mode messages', () => {
  it('keeps the plan marker first so the server still runs the turn read-only', () => {
    const sent = withOrchestraInstructions('[Plan] Add search', { step: 'Task 2' });
    expect(stripOrchestraInstructions(sent)).toBe('[Plan] [Re: Task 2] Add search');
    expect(parseStepReference(stripOrchestraInstructions(sent))).toEqual({ ref: 'Task 2', body: 'Add search' });
  });
});

describe('stripOrchestraInstructions', () => {
  it('round-trips the user text', () => {
    const text = 'Line one\n\nLine two';
    expect(stripOrchestraInstructions(withOrchestraInstructions(text))).toBe(text);
  });

  it('leaves ordinary messages untouched', () => {
    expect(stripOrchestraInstructions('Plain message <orchestra-mode> mid text')).toBe('Plain message <orchestra-mode> mid text');
  });

  it.each([[undefined], [null], [42]])('passes non-string %s through', (value) => {
    expect(stripOrchestraInstructions(value)).toBe(value);
  });
});

describe('isOrchestraMessage', () => {
  it('detects only messages ending with the instruction block', () => {
    expect([isOrchestraMessage(withOrchestraInstructions('Hi')), isOrchestraMessage('Hi'), isOrchestraMessage(null)]).toEqual([true, false, false]);
  });
});

describe('parseStepReference', () => {
  it('splits a step reference from the message body', () => {
    expect(parseStepReference('[Re: Task 2 · Grow the input] Cap it at 6 lines')).toEqual({ ref: 'Task 2 · Grow the input', body: 'Cap it at 6 lines' });
  });

  it('returns the whole text as the body without a reference', () => {
    expect(parseStepReference('Cap it at 6 lines')).toEqual({ ref: null, body: 'Cap it at 6 lines' });
  });
});

describe('orchestra view preference', () => {
  beforeEach(() => localStorage.clear());

  it('remembers an explicit on or off choice per thread', () => {
    writeOrchestraView('ss-a', true);
    writeOrchestraView('ss-b', false);
    expect([readOrchestraChoice('ss-a'), readOrchestraChoice('ss-b'), readOrchestraChoice('ss-c')]).toEqual([true, false, null]);
  });

  it('ignores corrupt storage', () => {
    localStorage.setItem('terminalV4OrchestraView', '{not json');
    expect(readOrchestraChoice('ss-a')).toBe(null);
  });

  it('notifies subscribers when a choice is written', () => {
    const listener = vi.fn();
    const unsubscribe = subscribeOrchestraViews(listener);
    writeOrchestraView('ss-a', true);
    unsubscribe();
    writeOrchestraView('ss-a', false);
    expect(listener).toHaveBeenCalledTimes(1);
  });
});

describe('threadUsesOrchestra', () => {
  it.each([
    [[{ role: 'user', content: withOrchestraInstructions('Fix the UI') }], true],
    [[{ role: 'user', content: 'Fix the UI' }, { role: 'assistant', content: withOrchestraInstructions('echo') }], false],
    [[], false],
    [undefined, false],
  ])('detects Orchestra user messages in %j', (messages, expected) => {
    expect(threadUsesOrchestra(messages)).toBe(expected);
  });
});

describe('ORCHESTRA_INSTRUCTIONS', () => {
  it('asks for cards at the end of the turn and skips questions for clear requests', () => {
    expect([
      ORCHESTRA_INSTRUCTIONS.includes('Questions, plan and done cards go at the very end of your message, then end your turn'),
      ORCHESTRA_INSTRUCTIONS.includes('If the request is clear, skip the questions'),
      ['questions', 'plan', 'progress', 'needs', 'done'].every(type => ORCHESTRA_INSTRUCTIONS.includes(`"type":"${type}"`)),
    ]).toEqual([true, true, true]);
  });
});
