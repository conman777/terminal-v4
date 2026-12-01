const plural = (count, one, many) => `${count} ${count === 1 ? one : many}`;

// One short line for the thread list when the server could not load every saved conversation.
export function historyNoticeText(inventory) {
  const notice = (Array.isArray(inventory) ? inventory : []).find(row => row && typeof row.historyNotice === 'object' && row.historyNotice)?.historyNotice;
  if (!notice) return '';
  const count = key => (Number.isSafeInteger(notice[key]) && notice[key] > 0 ? notice[key] : 0);
  const parts = [];
  if (count('quarantined')) parts.push(`${plural(count('quarantined'), 'conversation', 'conversations')} could not be loaded and ${count('quarantined') === 1 ? 'was' : 'were'} set aside`);
  if (count('unreadable')) parts.push(`${plural(count('unreadable'), 'conversation', 'conversations')} could not be loaded`);
  if (count('archived')) parts.push(`${plural(count('archived'), 'older conversation', 'older conversations')} ${count('archived') === 1 ? 'is' : 'are'} archived, not loaded`);
  return parts.join(' · ');
}
