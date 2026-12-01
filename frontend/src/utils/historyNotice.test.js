import { describe, expect, it } from 'vitest';
import { historyNoticeText } from './historyNotice';

describe('historyNoticeText', () => {
  it.each([
    [[], ''],
    [null, ''],
    [[{ id: 'a' }], ''],
    [[{ id: 'a', historyNotice: { quarantined: 0, archived: 0, unreadable: 0 } }], ''],
    [[{ id: 'a' }, { id: 'b', historyNotice: { quarantined: 1, archived: 0, unreadable: 0 } }], '1 conversation could not be loaded and was set aside'],
    [[{ historyNotice: { quarantined: 3, archived: 0, unreadable: 0 } }], '3 conversations could not be loaded and were set aside'],
    [[{ historyNotice: { quarantined: 0, archived: 5, unreadable: 0 } }], '5 older conversations are archived, not loaded'],
    [[{ historyNotice: { quarantined: 2, archived: 1, unreadable: 1 } }], '2 conversations could not be loaded and were set aside · 1 conversation could not be loaded · 1 older conversation is archived, not loaded'],
    [[{ historyNotice: { quarantined: 'many', archived: -1 } }], ''],
  ])('%j -> %j', (inventory, text) => {
    expect(historyNoticeText(inventory)).toBe(text);
  });
});
