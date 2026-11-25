import { describe, expect, it } from 'vitest';
import { MIGRATED_NOTE_CATEGORY, notesToIdeaThoughts, pendingNotes } from './notesToIdeas';

const NOW = '2026-11-25T12:00:00.000Z';
const note = (id, title, content = '', extra = {}) => ({ id, title, content, category: 'General', createdAt: '2026-10-01T09:00:00Z', ...extra });

describe('pendingNotes', () => {
  it('skips notes already marked as moved to Ideas', () => {
    expect(pendingNotes([note('a', 'Kept'), note('b', 'Moved', '', { category: MIGRATED_NOTE_CATEGORY })]).map(item => item.id)).toEqual(['a']);
  });
});

describe('notesToIdeaThoughts', () => {
  it('turns each note into one thought with its title and content and a stable id', () => {
    expect(notesToIdeaThoughts([note('a', 'Release checklist', 'Bump version\nTag build')], { now: NOW })).toEqual({
      thoughts: [{ id: 'note-a', text: 'Release checklist\n\nBump version\nTag build', createdAt: '2026-10-01T09:00:00Z', used: false }],
      migrated: ['a'],
      skipped: [],
    });
  });

  it('splits a long note into continued thoughts that each fit the 4000 character limit', () => {
    const content = 'x'.repeat(9000);
    const { thoughts, migrated } = notesToIdeaThoughts([note('long', 'Big note', content)], { now: NOW });
    expect([
      thoughts.map(item => item.id),
      thoughts.every(item => item.text.length <= 4000),
      thoughts.slice(1).every(item => item.text.startsWith('Big note (continued')),
      thoughts.map(item => item.text.replace(/^Big note \(continued \d\/\d\)\n\n/, '')).join('').length,
      migrated,
    ]).toEqual([['note-long', 'note-long-2', 'note-long-3'], true, true, 'Big note\n\n'.length + 9000, ['long']]);
  });

  it('counts a note already in the pad as moved without adding it again', () => {
    expect(notesToIdeaThoughts([note('a', 'Done before')], { existingIds: new Set(['note-a']), now: NOW }))
      .toEqual({ thoughts: [], migrated: ['a'], skipped: [] });
  });

  it('leaves whole notes behind when the pad has no room for all of their thoughts', () => {
    const result = notesToIdeaThoughts([note('a', 'Fits'), note('b', 'Too long', 'y'.repeat(5000))], { room: 2, now: NOW });
    expect([result.thoughts.map(item => item.id), result.migrated, result.skipped]).toEqual([['note-a'], ['a'], ['b']]);
  });

  it('removes NUL characters, keeps ids short and falls back to now for a missing timestamp', () => {
    const longId = 'n'.repeat(80);
    const { thoughts } = notesToIdeaThoughts([note(longId, 'Odd\0title', '', { createdAt: '' })], { now: NOW });
    expect([thoughts[0].id.length <= 64, thoughts[0].text, thoughts[0].createdAt]).toEqual([true, 'Oddtitle', NOW]);
  });
});
