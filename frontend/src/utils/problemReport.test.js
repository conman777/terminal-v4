import { describe, expect, it } from 'vitest';
import { problemPrompt, problemTitle } from './problemReport';

const problem = {
  id: '00000000-0000-4000-8000-000000000001',
  createdAt: '2026-12-08T12:00:00Z',
  note: 'Send button stays grey\nafter pasting text',
  screenshotPath: '/data/users/u/problems/00000000-0000-4000-8000-000000000001.jpg',
  context: {
    screen: '/',
    thread: { id: 'ss-1', title: 'Fix login bug' },
    errors: [{ source: 'error', message: 'Cannot read x' }],
    requests: [{ method: 'POST', path: '/api/structured/sessions/ss-1/message', status: 500 }],
    device: { userAgent: 'iPhone Safari', viewport: '390×844 @3x', standalone: true },
    build: { client: '/assets/index-abc.js', server: '2e8dc99' },
  },
};

describe('problemTitle', () => {
  it('uses the first line of the note, or a fallback when there is none', () => {
    expect([problemTitle(problem), problemTitle({ note: '' })]).toEqual(['Send button stays grey', 'Problem with screenshot']);
  });
});

describe('problemPrompt', () => {
  it('gives the agent the note, screenshot file, errors and failed requests', () => {
    const prompt = problemPrompt(problem);
    for (const part of [
      'What they said: Send button stays grey\nafter pasting text',
      `Screenshot of their screen: ${problem.screenshotPath}`,
      '- [error] Cannot read x',
      '- POST /api/structured/sessions/ss-1/message → 500',
      'Device: iPhone Safari (390×844 @3x, home-screen app)',
      'Build: client /assets/index-abc.js, server 2e8dc99',
    ]) expect(prompt).toContain(part);
  });
});
