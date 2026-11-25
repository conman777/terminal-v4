import { describe, expect, it } from 'vitest';
import { orchestraAnswerText, orchestraCardsToMarkdown, parseOrchestraCards } from './orchestraCards';

const fence = value => `\`\`\`orchestra\n${typeof value === 'string' ? value : JSON.stringify(value)}\n\`\`\``;
const questions = { type: 'questions', questions: [{ question: 'Which part?', options: ['Home', 'Sidebar'] }] };
const plan = { type: 'plan', tasks: [{ title: 'Check home', parallel: true }, { title: 'Fix it' }] };
const done = { type: 'done', summary: 'Fixed 2 issues.', tryIt: 'Open a thread.', next: ['Review the diff'] };

describe('parseOrchestraCards', () => {
  it.each([
    ['questions', questions, { type: 'questions', questions: [{ question: 'Which part?', options: ['Home', 'Sidebar'] }] }],
    ['plan', plan, { type: 'plan', tasks: [{ title: 'Check home', parallel: true }, { title: 'Fix it', parallel: false }] }],
    ['done', done, { type: 'done', summary: 'Fixed 2 issues.', tryIt: 'Open a thread.', next: ['Review the diff'] }],
    ['team plan', { type: 'plan', tasks: [{ title: 'Add filters', agent: ' builder-2 ', brief: ' Use buttons. ', parallel: true }, { title: 'Review', agent: 7 }] },
      { type: 'plan', tasks: [{ title: 'Add filters', parallel: true, agent: 'builder-2', brief: 'Use buttons.' }, { title: 'Review', parallel: false }] }],
  ])('reads a %s card and removes it from the text', (_, card, expected) => {
    expect(parseOrchestraCards(`A short intro.\n\n${fence(card)}`)).toEqual({ text: 'A short intro.', cards: [expected], card: expected, pending: false });
  });

  it('keeps invalid cards as text so nothing is lost', () => {
    const text = `Intro\n${fence('{not json')}`;
    expect(parseOrchestraCards(text)).toEqual({ text, cards: [], card: null, pending: false });
  });

  it('rejects cards with no usable content', () => {
    expect(parseOrchestraCards(fence({ type: 'plan', tasks: [{ title: ' ' }] })).card).toBe(null);
  });

  it('hides a card that is still streaming', () => {
    expect(parseOrchestraCards('Intro\n```orchestra\n{"type":"pla')).toEqual({ text: 'Intro', cards: [], card: null, pending: true });
  });

  it('leaves ordinary replies untouched', () => {
    expect(parseOrchestraCards('Just text')).toEqual({ text: 'Just text', cards: [], card: null, pending: false });
  });
});

describe('progress and needs cards', () => {
  it('collects them in order without making them the main card', () => {
    const progress = { type: 'progress', task: 2, status: 'done', note: 'Found 3 issues' };
    const needs = { type: 'needs', note: 'Turn on the agent browser' };
    expect(parseOrchestraCards(`${fence(progress)}\n${fence(needs)}`)).toEqual({ text: '', cards: [progress, needs], card: null, pending: false });
  });

  it.each([
    [{ type: 'progress', task: 0, status: 'done' }],
    [{ type: 'progress', task: 1, status: 'finished' }],
    [{ type: 'needs', note: '' }],
  ])('rejects malformed %j', (card) => {
    expect(parseOrchestraCards(fence(card)).cards).toEqual([]);
  });

  it('reads as plain text in the chat view', () => {
    expect(orchestraCardsToMarkdown(fence({ type: 'progress', task: 3, status: 'working', note: 'Adding checks' }))).toBe('_Task 3 started: Adding checks_');
    expect(orchestraCardsToMarkdown(fence({ type: 'needs', note: 'Turn on the agent browser' }))).toBe('**Needs you:** Turn on the agent browser');
  });
});

describe('orchestraCardsToMarkdown', () => {
  it('turns cards into readable Markdown for the chat view', () => {
    expect(orchestraCardsToMarkdown(`Intro\n\n${fence(questions)}`)).toBe('Intro\n\n**Which part?**\n- Home\n- Sidebar');
    expect(orchestraCardsToMarkdown(fence(plan))).toBe('**Plan**\n1. Check home (can run in parallel)\n2. Fix it');
    expect(orchestraCardsToMarkdown(fence(done))).toBe('Fixed 2 issues.\n\n**Try it:** Open a thread.\n\n**Next**\n- Review the diff');
  });
});

describe('orchestraAnswerText', () => {
  it('pairs each question with its answer', () => {
    expect(orchestraAnswerText([{ question: 'Which part?' }, { question: 'How?' }], ['Home', 'Code first']))
      .toBe('Which part? → Home\nHow? → Code first');
  });
});
