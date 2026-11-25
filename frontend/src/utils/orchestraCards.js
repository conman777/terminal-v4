// Orchestra replies can carry fenced ```orchestra JSON cards: questions, plan and done cards the
// canvas turns into buttons, and progress and needs cards that update the plan while it runs.
// Anything that does not parse stays as ordinary text.
const CARD_PATTERN = /```orchestra[ \t]*\n([\s\S]*?)\n?```/g;
const FENCE = '```orchestra';
const PROGRESS_STATUSES = new Set(['working', 'done', 'blocked']);
// Cards that wait for the user; progress and needs cards only update the running plan.
export const MAIN_CARD_TYPES = new Set(['questions', 'plan', 'done']);

const strings = (value, max) => (Array.isArray(value) ? value : [])
  .filter(item => typeof item === 'string' && item.trim()).map(item => item.trim()).slice(0, max);

function validCard(value) {
  if (value?.type === 'questions') {
    const questions = (Array.isArray(value.questions) ? value.questions : [])
      .filter(item => typeof item?.question === 'string' && item.question.trim())
      .map(item => ({ question: item.question.trim(), options: strings(item.options, 6) }))
      .slice(0, 3);
    return questions.length ? { type: 'questions', questions } : null;
  }
  if (value?.type === 'plan') {
    const tasks = (Array.isArray(value.tasks) ? value.tasks : [])
      .filter(item => typeof item?.title === 'string' && item.title.trim())
      .map(item => {
        const agent = typeof item.agent === 'string' ? item.agent.trim().slice(0, 40) : '';
        const brief = typeof item.brief === 'string' ? item.brief.trim().slice(0, 2000) : '';
        return { title: item.title.trim(), parallel: item.parallel === true, ...(agent ? { agent } : {}), ...(brief ? { brief } : {}) };
      })
      .slice(0, 12);
    return tasks.length ? { type: 'plan', tasks } : null;
  }
  if (value?.type === 'progress' && Number.isInteger(value.task) && value.task > 0 && PROGRESS_STATUSES.has(value.status)) {
    return { type: 'progress', task: value.task, status: value.status, note: typeof value.note === 'string' ? value.note.trim() : '' };
  }
  if (value?.type === 'needs' && typeof value.note === 'string' && value.note.trim()) {
    return { type: 'needs', note: value.note.trim() };
  }
  if (value?.type === 'done' && typeof value.summary === 'string' && value.summary.trim()) {
    return { type: 'done', summary: value.summary.trim(), tryIt: typeof value.tryIt === 'string' ? value.tryIt.trim() : '', next: strings(value.next, 3) };
  }
  if (value?.type === 'ideas') {
    const tasks = (Array.isArray(value.tasks) ? value.tasks : [])
      .filter(item => typeof item?.title === 'string' && item.title.trim())
      .map(item => ({ title: item.title.trim(), brief: typeof item.brief === 'string' ? item.brief.trim() : '' }))
      .slice(0, 40);
    return tasks.length ? { type: 'ideas', tasks } : null;
  }
  return null;
}

function parseCard(body) {
  try { return validCard(JSON.parse(body)); } catch { return null; }
}

// Returns the reply text without its cards, every valid card in order, the last main card, and
// whether a card is still streaming.
export function parseOrchestraCards(text) {
  if (typeof text !== 'string' || !text.includes(FENCE)) return { text: typeof text === 'string' ? text : '', cards: [], card: null, pending: false };
  const cards = [];
  let rest = text.replace(CARD_PATTERN, (block, body) => {
    const parsed = parseCard(body);
    if (!parsed) return block;
    cards.push(parsed);
    return '';
  });
  const card = cards.filter(item => MAIN_CARD_TYPES.has(item.type)).at(-1) ?? null;
  const open = rest.lastIndexOf(FENCE);
  const pending = open >= 0 && !rest.slice(open + FENCE.length).includes('```');
  if (pending) rest = rest.slice(0, open);
  return { text: rest.trim(), cards, card, pending };
}

export function orchestraCardToMarkdown(card) {
  if (card?.type === 'questions') {
    return card.questions.map(item => [`**${item.question}**`, ...item.options.map(option => `- ${option}`)].join('\n')).join('\n\n');
  }
  if (card?.type === 'plan') {
    return ['**Plan**', ...card.tasks.map((task, index) => `${index + 1}. ${task.title}${task.parallel ? ' (can run in parallel)' : ''}`)].join('\n');
  }
  if (card?.type === 'progress') {
    return `_Task ${card.task} ${{ working: 'started', done: 'done', blocked: 'blocked' }[card.status]}${card.note ? `: ${card.note}` : ''}_`;
  }
  if (card?.type === 'needs') return `**Needs you:** ${card.note}`;
  if (card?.type === 'done') {
    return [card.summary, card.tryIt && `**Try it:** ${card.tryIt}`, card.next.length && ['**Next**', ...card.next.map(item => `- ${item}`)].join('\n')]
      .filter(Boolean).join('\n\n');
  }
  if (card?.type === 'ideas') {
    return ['**Potential tasks**', ...card.tasks.map((task, index) => `${index + 1}. **${task.title}**${task.brief ? ` — ${task.brief}` : ''}`)].join('\n');
  }
  return '';
}

// The chat view shows cards as readable Markdown instead of raw JSON.
export function orchestraCardsToMarkdown(text) {
  if (typeof text !== 'string' || !text.includes(FENCE)) return text;
  return text.replace(CARD_PATTERN, (block, body) => {
    const card = parseCard(body);
    return card ? orchestraCardToMarkdown(card) : block;
  });
}

export function orchestraAnswerText(questions, answers) {
  return questions.map((item, index) => `${item.question} → ${answers[index]}`).join('\n');
}
