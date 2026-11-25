// Pure helpers for the Orchestra Ideas pad: rough thoughts, AI breakdown prompt/parsing,
// model option resolution, and handoff prompt formatting for the Orchestra lead.
const SIZE_LABELS = { s: 'Small', m: 'Medium', l: 'Large' };
const FENCED_ORCHESTRA_RE = /```(?:orchestra|json)?[ \t]*\n([\s\S]*?)\n?```/g;

function cleanLine(value, max) {
  if (typeof value !== 'string') return '';
  return value.replace(/[\x00-\x1f\x7f]/g, ' ').replace(/\s+/g, ' ').trim().slice(0, max);
}

function cleanMultiline(value, max) {
  if (typeof value !== 'string') return '';
  return value.replace(/\0/g, '').trim().slice(0, max);
}

function makeId(prefix) {
  const random = typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function'
    ? crypto.randomUUID().slice(0, 12)
    : `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`;
  return `${prefix}-${random}`;
}

export function ideaSizeLabel(size) {
  return SIZE_LABELS[size] || SIZE_LABELS.m;
}

export function createIdeaThought(text, now = new Date()) {
  const cleaned = cleanMultiline(text, 4000);
  if (!cleaned) return null;
  return {
    id: makeId('t'),
    text: cleaned,
    createdAt: now instanceof Date ? now.toISOString() : String(now),
    used: false,
  };
}

export function formatIdeaTime(value, nowMs = Date.now()) {
  if (!value || typeof value !== 'string') return '';
  const parsed = Date.parse(value);
  if (!Number.isFinite(parsed)) return value;
  const diffSec = Math.floor((nowMs - parsed) / 1000);
  if (diffSec < 60) return 'now';
  const diffMin = Math.floor(diffSec / 60);
  if (diffMin < 60) return `${diffMin}m`;
  const diffHr = Math.floor(diffMin / 60);
  if (diffHr < 24) return `${diffHr}h`;
  const diffDay = Math.floor(diffHr / 24);
  if (diffDay === 1) return 'yesterday';
  if (diffDay < 14) return `${diffDay}d`;
  return `${Math.floor(diffDay / 7)}w`;
}

export function countActiveIdeas(thoughts = [], tasks = []) {
  const unused = (Array.isArray(thoughts) ? thoughts : []).filter(item => !item?.used).length;
  const liveTasks = Array.isArray(tasks) ? tasks.length : 0;
  return unused + liveTasks;
}

export function buildIdeasBreakdownPrompt(thoughts) {
  const numbered = thoughts
    .map((thought, index) => `${index + 1}. ${thought.text}`)
    .join('\n');
  return [
    'Turn these rough project thoughts into concrete, well-scoped potential tasks.',
    'Do NOT modify any files or run shell commands. You may briefly inspect project files read-only if helpful to ground the task briefs, or break the thoughts down directly.',
    'Split multi-part thoughts into separate tasks and merge overlapping thoughts. Keep titles concise (3-9 words) and briefs to one clear sentence.',
    'Only include an "ask" object when a task genuinely needs a quick user decision before planning; include "Skip it" as the final option when skipping makes sense.',
    'Return ONE fenced ```orchestra JSON block at the end of your reply in this exact schema:',
    '```orchestra',
    '{"type":"ideas","tasks":[{"title":"Short action title","brief":"One sentence describing what changes.","size":"s","from":[1]},{"title":"Optional idea needing a choice","brief":"","size":"m","from":[2],"ask":{"question":"Short question?","options":["Option A","Option B","Skip it"]}}]}',
    '```',
    'Allowed sizes: "s" (small), "m" (medium), "l" (large). Use 1-based thought numbers in "from".',
    '',
    'Thoughts:',
    numbered,
  ].join('\n');
}

function tryParseJson(candidate) {
  try {
    return JSON.parse(candidate);
  } catch {
    return null;
  }
}

function extractIdeasPayload(text) {
  if (typeof text !== 'string' || !text.trim()) return null;
  const candidates = [];
  FENCED_ORCHESTRA_RE.lastIndex = 0;
  let match;
  while ((match = FENCED_ORCHESTRA_RE.exec(text)) !== null) {
    candidates.push(match[1]);
  }
  for (let index = candidates.length - 1; index >= 0; index -= 1) {
    const parsed = tryParseJson(candidates[index]);
    if (Array.isArray(parsed?.tasks)) return parsed;
    if (Array.isArray(parsed)) return { tasks: parsed };
  }
  const firstBrace = text.indexOf('{');
  const lastBrace = text.lastIndexOf('}');
  if (firstBrace >= 0 && lastBrace > firstBrace) {
    const parsed = tryParseJson(text.slice(firstBrace, lastBrace + 1));
    if (Array.isArray(parsed?.tasks)) return parsed;
  }
  return null;
}

function resolveFromIds(rawFrom, sourceThoughts) {
  const list = Array.isArray(rawFrom) ? rawFrom : typeof rawFrom === 'number' ? [rawFrom] : [];
  const validIds = new Set(sourceThoughts.map(thought => thought.id));
  const resolved = [];
  for (const item of list) {
    let thoughtId = null;
    if (typeof item === 'number' && Number.isInteger(item)) {
      if (item >= 1 && item <= sourceThoughts.length) thoughtId = sourceThoughts[item - 1].id;
      else if (item >= 0 && item < sourceThoughts.length) thoughtId = sourceThoughts[item].id;
    } else if (typeof item === 'string') {
      const trimmed = item.trim();
      if (validIds.has(trimmed)) thoughtId = trimmed;
      else if (/^\d+$/.test(trimmed)) {
        const number = Number(trimmed);
        if (number >= 1 && number <= sourceThoughts.length) thoughtId = sourceThoughts[number - 1].id;
      }
    }
    if (thoughtId && !resolved.includes(thoughtId)) resolved.push(thoughtId);
    if (resolved.length >= 16) break;
  }
  if (!resolved.length && sourceThoughts.length === 1) resolved.push(sourceThoughts[0].id);
  return resolved;
}

export function parseIdeasBreakdownReply(text, sourceThoughts = []) {
  const payload = extractIdeasPayload(text);
  if (!payload || !Array.isArray(payload.tasks)) return [];
  const normalized = [];
  for (const item of payload.tasks.slice(0, 40)) {
    const title = cleanLine(item?.title, 200);
    if (!title) continue;
    const brief = cleanMultiline(item?.brief || '', 2000);
    const rawSize = typeof item?.size === 'string' ? item.size.trim().toLowerCase() : 'm';
    const size = rawSize === 's' || rawSize === 'small' ? 's'
      : rawSize === 'l' || rawSize === 'large' ? 'l'
      : 'm';
    const from = resolveFromIds(item?.from, sourceThoughts);
    const rawAsk = item?.ask && typeof item.ask === 'object' ? item.ask : null;
    const question = cleanLine(rawAsk?.question ?? rawAsk?.q, 300);
    const rawOptions = Array.isArray(rawAsk?.options) ? rawAsk.options
      : Array.isArray(rawAsk?.opts) ? rawAsk.opts
      : [];
    const options = rawOptions
      .map(option => cleanLine(option, 120))
      .filter(Boolean)
      .filter((option, idx, arr) => arr.indexOf(option) === idx)
      .slice(0, 6);
    const ask = question && options.length > 0 ? { question, options } : null;
    normalized.push({
      id: makeId('k'),
      title,
      brief,
      size,
      from,
      selected: !ask,
      ...(ask ? { ask } : {}),
    });
  }
  return normalized;
}

export function buildPlanIdeasPrompt(selectedTasks) {
  const tasks = Array.isArray(selectedTasks) ? selectedTasks.filter(task => task?.title) : [];
  if (!tasks.length) return '';
  const heading = tasks.length === 1 ? 'Plan this idea:' : `Plan these ${tasks.length} ideas:`;
  const lines = tasks.map(task => {
    const parts = [`• ${task.title}`];
    if (task.brief) parts.push(`— ${task.brief}`);
    if (task.answer) parts.push(`(Decision: ${task.answer})`);
    return parts.join(' ');
  });
  return `${heading}\n${lines.join('\n')}`;
}

const isAssistantRole = role => role === undefined || role === null || role === 'assistant';

/** Completed assistant replies, newest first (plan steps, reasoning and tool output are skipped). */
export function extractAssistantReplyTexts(snapshot) {
  if (!snapshot || typeof snapshot !== 'object') return [];
  const replies = [];
  const collect = (items, isReply) => {
    if (!Array.isArray(items)) return;
    for (let index = items.length - 1; index >= 0; index -= 1) {
      const item = items[index];
      if (isReply(item) && typeof item.content === 'string' && item.content.trim()) replies.push(item.content);
    }
  };
  collect(snapshot.events, event => event?.type === 'message_completed' && isAssistantRole(event.role));
  if (!replies.length) collect(snapshot.messages, message => message?.role === 'assistant');
  return replies;
}

export function extractAssistantReplyText(snapshot) {
  return extractAssistantReplyTexts(snapshot)[0] || '';
}

/** Tasks from the newest assistant reply that contains a parseable ideas block. */
export function parseIdeasFromSnapshot(snapshot, sourceThoughts = []) {
  for (const reply of extractAssistantReplyTexts(snapshot)) {
    const tasks = parseIdeasBreakdownReply(reply, sourceThoughts);
    if (tasks.length) return tasks;
  }
  return [];
}

export function buildBreakdownModelOptions(catalogAgents = [], currentSession = null) {
  const options = [];
  const seen = new Set();
  const pushOption = (entry) => {
    if (!entry?.provider) return;
    const key = `${entry.provider}::${entry.model || ''}`;
    if (seen.has(key)) return;
    seen.add(key);
    options.push(entry);
  };

  const agents = Array.isArray(catalogAgents) ? catalogAgents : [];
  const findAgent = (id) => agents.find(agent => agent?.id === id) || null;
  const labelForModel = (agent, modelId) => {
    const found = agent?.models?.find(model => model?.id === modelId);
    return found?.label || modelId || agent?.label || '';
  };

  if (currentSession?.aiType || currentSession?.provider) {
    const provider = currentSession.aiType || currentSession.provider;
    const agent = findAgent(provider);
    const model = currentSession.model || agent?.models?.find(item => item.default)?.id || agent?.models?.[0]?.id || '';
    const label = labelForModel(agent, model) || provider;
    pushOption({
      key: `${provider}::${model}`,
      provider,
      model,
      reasoning: currentSession.reasoning || '',
      label,
      badge: 'This thread',
    });
  }

  for (const agent of agents) {
    if (!agent?.id || agent.available !== true || agent.enabled === false) continue;
    if (agent.capabilities?.structured !== true || agent.runtime === 'unavailable') continue;
    const defaultModel = agent.models?.find(model => model.default) || agent.models?.[0];
    const modelId = defaultModel?.id || '';
    pushOption({
      key: `${agent.id}::${modelId}`,
      provider: agent.id,
      model: modelId,
      reasoning: '',
      label: defaultModel?.label || agent.label || agent.id,
      badge: agent.label || agent.id,
    });
    // Include one secondary/faster model for providers with multiple curated choices.
    const alternate = (agent.models || []).find(model => model.id !== modelId);
    if (alternate) {
      pushOption({
        key: `${agent.id}::${alternate.id}`,
        provider: agent.id,
        model: alternate.id,
        reasoning: '',
        label: alternate.label || alternate.id,
        badge: agent.label || agent.id,
      });
    }
  }

  return options.slice(0, 12);
}

// Keep in step with MAX_THOUGHTS / MAX_TASKS in rust/crates/api/src/workspace_ideas.rs.
export const IDEAS_LIMITS = Object.freeze({ thoughts: 500, tasks: 300 });
// Revision the server reports when no ideas file exists (never saved, or moved aside as unreadable).
export const MISSING_IDEAS_REVISION = 'none';

function sameValue(left, right) {
  if (left === right) return true;
  if (Array.isArray(left) || Array.isArray(right)) {
    return Array.isArray(left) && Array.isArray(right)
      && left.length === right.length
      && left.every((item, index) => sameValue(item, right[index]));
  }
  if (!left || !right || typeof left !== 'object' || typeof right !== 'object') return false;
  const keys = new Set([...Object.keys(left), ...Object.keys(right)]);
  for (const key of keys) {
    if (!sameValue(left[key], right[key])) return false;
  }
  return true;
}

export function ideasContentEqual(left, right) {
  return sameValue(left?.thoughts || [], right?.thoughts || [])
    && sameValue(left?.tasks || [], right?.tasks || []);
}

function mergeItem(base, local, remote) {
  if (!base) return local;
  const merged = {};
  for (const key of new Set([...Object.keys(local), ...Object.keys(remote)])) {
    const value = sameValue(local[key], base[key]) ? remote[key] : local[key];
    if (value !== undefined) merged[key] = value;
  }
  return merged;
}

function mergeList(base, local, remote) {
  const baseById = base ? new Map(base.map(item => [item.id, item])) : null;
  const localById = new Map(local.map(item => [item.id, item]));
  const remoteIds = new Set(remote.map(item => item.id));
  const merged = [];
  for (const remoteItem of remote) {
    const localItem = localById.get(remoteItem.id);
    const baseItem = baseById?.get(remoteItem.id);
    if (localItem) merged.push(mergeItem(baseItem, localItem, remoteItem));
    else if (!baseItem) merged.push(remoteItem);
  }
  for (const localItem of local) {
    if (remoteIds.has(localItem.id) || baseById?.has(localItem.id)) continue;
    merged.push(localItem);
  }
  return merged;
}

/**
 * Three-way merge of the ideas pad by item id: additions from both sides are kept,
 * deletions from either side stick, and an edited field wins over an unchanged one
 * (this device wins when both edited the same field). With no usable base (first load,
 * or the stored file vanished or was moved aside) it is a union and nothing is deleted.
 */
export function mergeIdeas(base, local, remote) {
  const resetRemotely = base && remote?.revision === MISSING_IDEAS_REVISION && base.revision !== MISSING_IDEAS_REVISION;
  const usableBase = base && !resetRemotely ? base : null;
  const list = (doc, key) => (Array.isArray(doc?.[key]) ? doc[key] : []);
  const thoughts = mergeList(usableBase && list(usableBase, 'thoughts'), list(local, 'thoughts'), list(remote, 'thoughts'));
  const thoughtIds = new Set(thoughts.map(item => item.id));
  const tasks = mergeList(usableBase && list(usableBase, 'tasks'), list(local, 'tasks'), list(remote, 'tasks'))
    .map(task => (Array.isArray(task.from) && task.from.some(id => !thoughtIds.has(id))
      ? { ...task, from: task.from.filter(id => thoughtIds.has(id)) }
      : task));
  return { thoughts, tasks };
}

export function ideasLimitMessage({ thoughts = [], tasks = [] } = {}) {
  if (thoughts.length > IDEAS_LIMITS.thoughts) {
    return `This pad holds up to ${IDEAS_LIMITS.thoughts} thoughts. Delete some to keep saving.`;
  }
  if (tasks.length > IDEAS_LIMITS.tasks) {
    return `This pad holds up to ${IDEAS_LIMITS.tasks} potential tasks. Plan or discard some to keep saving.`;
  }
  return '';
}
