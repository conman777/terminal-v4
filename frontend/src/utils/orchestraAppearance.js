// How an Orchestra task looks: one flat colour per model, and the segment row that shows how far
// a task is without claiming to know a total.
export const SEGMENT_COUNT = 6;

// Anthropic orange, OpenAI green, then four spare colours for every other model. Mid tones read on
// both the dark and the light theme.
export const MODEL_PALETTE = ['#d97757', '#3fb97a', '#4f8ff7', '#9b7be8', '#d9a23b', '#e0607e'];
const PROVIDER_COLOR = { anthropic: MODEL_PALETTE[0], openai: MODEL_PALETTE[1] };
const SPARE = MODEL_PALETTE.slice(2);

const ANTHROPIC_MODEL = /^(claude|sonnet|opus|haiku|fable)/i;
const OPENAI_MODEL = /^(gpt|chatgpt|codex|o\d)/i;

function providerOf({ agentId = '', model = '' }) {
  const agent = String(agentId).toLowerCase();
  if (agent === 'claude' || agent === 'anthropic') return 'anthropic';
  if (agent === 'codex' || agent === 'openai') return 'openai';
  const name = String(model).trim();
  if (ANTHROPIC_MODEL.test(name)) return 'anthropic';
  if (OPENAI_MODEL.test(name)) return 'openai';
  return '';
}

function hash(text) {
  let value = 5381;
  for (const char of text) value = (Math.imul(value, 33) + char.codePointAt(0)) >>> 0;
  return value;
}

function initialOf(model) {
  const name = String(model || '').trim().replace(/^claude-(?=.)/i, '');
  return (name.match(/[\p{L}\p{N}]/u)?.[0] || 'O').toUpperCase();
}

export function modelAppearance({ agentId = '', model = '' } = {}) {
  const name = String(model || '').trim();
  const provider = providerOf({ agentId, model: name });
  if (provider) return { color: PROVIDER_COLOR[provider], initial: initialOf(name) };
  if (!name && !agentId) return { color: 'var(--accent-primary)', initial: 'O' };
  return { color: SPARE[hash(`${agentId}:${name}`) % SPARE.length], initial: initialOf(name) };
}

// One entry per segment: 'on' (filled), 'now' (the blinking one) or '' (empty). Agents report no
// total, so a segment stands for one finished step, up to five, and only a finished task fills all six.
export function taskSegments({ status, completed = 0, live = false }) {
  if (status === 'done') return Array(SEGMENT_COUNT).fill('on');
  if (status === 'waiting') return Array(SEGMENT_COUNT).fill('');
  const filled = Math.min(Math.max(Number(completed) || 0, 0), SEGMENT_COUNT - 1);
  const blinking = status === 'working' && live;
  return Array.from({ length: SEGMENT_COUNT }, (_, index) => (index < filled ? 'on' : index === filled && blinking ? 'now' : ''));
}
