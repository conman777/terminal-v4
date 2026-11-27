import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { IdeasNotesImport } from './IdeasNotesImport';
import { apiFetch } from '../utils/api';
import { MIGRATED_NOTE_CATEGORY } from '../utils/notesToIdeas';

vi.mock('../utils/api', () => ({ apiFetch: vi.fn() }));

const note = (id, title) => ({ id, title, content: '', category: 'General', createdAt: '2026-10-01T09:00:00Z' });

function notesServer(initial) {
  const server = { notes: initial, puts: [] };
  apiFetch.mockImplementation(async (url, options = {}) => {
    if (url === '/api/notes') return { ok: true, status: 200, json: async () => ({ notes: server.notes }) };
    const id = decodeURIComponent(url.replace('/api/notes/', ''));
    server.puts.push([id, options.body, options.home]);
    server.notes = server.notes.map(item => (item.id === id ? { ...item, ...options.body } : item));
    return { ok: true, status: 200, json: async () => ({ note: server.notes.find(item => item.id === id) }) };
  });
  return server;
}

describe('IdeasNotesImport', () => {
  beforeEach(() => {
    apiFetch.mockReset();
    localStorage.removeItem('terminalV4NotesImportHidden');
  });

  it('moves old notes into the pad and marks them only after the pad saved them', async () => {
    const server = notesServer([note('a', 'First'), note('b', 'Second')]);
    const importThoughts = vi.fn(async () => true);
    render(<IdeasNotesImport ideas={{ thoughts: [], loading: false, importThoughts }} projectLabel="terminal-v4" />);
    fireEvent.click(await screen.findByRole('button', { name: 'Move 2 notes here' }));
    expect(await screen.findByRole('status')).toHaveTextContent('Moved 2 notes into Ideas.');
    expect([
      importThoughts.mock.calls[0][0].map(item => item.id),
      server.puts,
      screen.queryByRole('button', { name: /Move \d+ notes? here/ }),
    ]).toEqual([
      ['note-a', 'note-b'],
      [['a', { category: MIGRATED_NOTE_CATEGORY }, true], ['b', { category: MIGRATED_NOTE_CATEGORY }, true]],
      null,
    ]);
  });

  it('leaves notes untouched when the pad could not save them', async () => {
    const server = notesServer([note('a', 'First')]);
    render(<IdeasNotesImport ideas={{ thoughts: [], loading: false, importThoughts: async () => false }} projectLabel="terminal-v4" />);
    fireEvent.click(await screen.findByRole('button', { name: 'Move 1 note here' }));
    expect(await screen.findByRole('alert')).toHaveTextContent('Nothing changed in your notes');
    expect(server.puts).toEqual([]);
  });

  it('stays hidden on this device after Not now, and when every note has moved', async () => {
    notesServer([{ ...note('a', 'First'), category: MIGRATED_NOTE_CATEGORY }]);
    const view = render(<IdeasNotesImport ideas={{ thoughts: [], loading: false, importThoughts: vi.fn() }} projectLabel="p" />);
    await waitFor(() => expect(apiFetch).toHaveBeenCalled());
    const emptyWhenMoved = view.container.innerHTML;
    view.unmount();
    notesServer([note('a', 'First')]);
    render(<IdeasNotesImport ideas={{ thoughts: [], loading: false, importThoughts: vi.fn() }} projectLabel="p" />);
    const notNow = await screen.findByRole('button', { name: 'Not now' });
    act(() => { fireEvent.click(notNow); });
    expect([emptyWhenMoved, screen.queryByRole('region', { name: 'Notes to move into Ideas' }), localStorage.getItem('terminalV4NotesImportHidden')])
      .toEqual(['', null, '1']);
  });
});
