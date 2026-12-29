import { act, fireEvent, render, screen, within } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { apiFetch, apiGet } from '../utils/api';
import { closeWorkspaceToolsPanel, registerWorkspaceToolsHost, useWorkspaceToolsRequest } from '../utils/workspaceToolsPanel';
import { TurnChangesCard } from './TurnChangesCard';
import { WorkspaceToolsPanel } from './WorkspaceToolsPanels';

vi.mock('../utils/api', async importOriginal => ({ ...await importOriginal(), apiFetch: vi.fn(), apiGet: vi.fn() }));

const REPO = '/work/repo';
const FROM = 'a'.repeat(40);
const TO = 'b'.repeat(40);
const changes = { from: FROM, to: TO, added: 5, removed: 2, files: [
  { path: 'src/app.js', status: 'M', added: 4, removed: 2 },
  { path: 'README.md', status: 'A', added: 1, removed: 0 },
] };

beforeEach(() => { vi.mocked(apiGet).mockReset(); });

describe('TurnChangesCard', () => {
  it('summarises the turn with its first files and how many more there are', () => {
    const many = { ...changes, files: [...changes.files, ...['a.js', 'b.js', 'c.js', 'd.js'].map(path => ({ path, status: 'M', added: 1, removed: 0 }))] };
    render(<TurnChangesCard changes={many} workspacePath={REPO} />);
    const card = screen.getByRole('region', { name: 'Files changed in this turn' });
    expect([
      card.querySelector('.turn-changes-title').textContent,
      within(card).getAllByRole('listitem').map(item => item.textContent),
      screen.getByRole('button', { name: 'Open diff' }).getAttribute('aria-haspopup'),
    ]).toEqual(['6 changed files+5−2', ['src/app.js+4−2', 'README.md+1−0', 'a.js+1−0', 'b.js+1−0', '2 more files'], 'dialog']);
  });

  it('uses the singular for one file', () => {
    render(<TurnChangesCard changes={{ ...changes, files: changes.files.slice(0, 1) }} workspacePath={REPO} />);
    expect(screen.getByText('1 changed file')).toBeTruthy();
  });

  it('opens the diff pane beside the chat at the turn, or at the file that was clicked', () => {
    const onComment = vi.fn();
    const seen = [];
    function Host() {
      const request = useWorkspaceToolsRequest();
      if (request) seen.push({ view: request.view, workspacePath: request.workspacePath, turnRange: request.turnRange, initialFile: request.initialFile, onComment: request.onComment === onComment });
      return null;
    }
    const unregister = registerWorkspaceToolsHost();
    try {
      render(<><Host /><TurnChangesCard changes={changes} workspacePath={REPO} onComment={onComment} /></>);
      fireEvent.click(screen.getByRole('button', { name: 'Open diff' }));
      fireEvent.click(screen.getByRole('button', { name: 'README.md' }));
      expect([seen.at(0), seen.at(-1).initialFile, screen.queryByRole('dialog')]).toEqual([
        { view: 'diff', workspacePath: REPO, turnRange: { from: FROM, to: TO }, initialFile: '', onComment: true }, 'README.md', null,
      ]);
    } finally {
      act(closeWorkspaceToolsPanel);
      unregister();
    }
  });

  it('opens the diff full screen when there is no side panel and closes it again', async () => {
    vi.mocked(apiGet).mockImplementation(async url => (url.startsWith('/api/workspace/git/status') ? { branch: 'main', files: changes.files }
      : url.startsWith('/api/workspace/git/diff') ? { patch: '@@ -1 +1 @@\n-old\n+new\n' } : { commits: [] }));
    render(<TurnChangesCard changes={changes} workspacePath={REPO} />);
    fireEvent.click(screen.getByRole('button', { name: 'src/app.js' }));
    const dialog = await screen.findByRole('dialog', { name: 'Diff' });
    await within(dialog).findByLabelText('Diff for src/app.js');
    const query = new URLSearchParams(vi.mocked(apiGet).mock.calls.map(([url]) => url).find(url => url.startsWith('/api/workspace/git/status')).split('?')[1]);
    fireEvent.click(within(dialog).getByRole('button', { name: 'Close diff' }));
    expect([Object.fromEntries(query), screen.queryByRole('dialog')]).toEqual([{ path: REPO, mode: 'turn', from: FROM, to: TO }, null]);
  });

  it('closes a full-screen diff when the turn snapshots change', async () => {
    vi.mocked(apiGet).mockImplementation(() => new Promise(() => {}));
    const view = render(<TurnChangesCard changes={changes} workspacePath={REPO} />);
    fireEvent.click(screen.getByRole('button', { name: 'Open diff' }));
    expect(screen.getByRole('dialog', { name: 'Diff' })).toBeTruthy();
    view.rerender(<TurnChangesCard changes={{ ...changes, to: 'c'.repeat(40) }} workspacePath={REPO} />);
    expect(screen.queryByRole('dialog')).toBeNull();
  });

  it('hides Open in Inspector when no workspace tools host is registered or workspacePath is absent', () => {
    const view = render(<TurnChangesCard changes={changes} workspacePath={REPO} />);
    expect(screen.queryByRole('button', { name: 'Open in Inspector' })).toBeNull();
    const unregister = registerWorkspaceToolsHost();
    try {
      view.rerender(<TurnChangesCard changes={changes} workspacePath="" />);
      expect(screen.queryByRole('button', { name: 'Open in Inspector' })).toBeNull();
    } finally {
      unregister();
    }
  });

  it('opens the turn snapshots in the Inspector and lets users return to the working tree', async () => {
    function Host() {
      const request = useWorkspaceToolsRequest();
      return request && <WorkspaceToolsPanel request={request} />;
    }
    const patch = '@@ -1 +1 @@\n-old\n-turn change\n';
    const requests = [];
    vi.mocked(apiFetch).mockImplementation(async url => {
      const { pathname, searchParams } = new URL(url, 'http://localhost');
      requests.push({ pathname, params: Object.fromEntries(searchParams) });
      const isTurn = searchParams.get('mode') === 'turn';
      const response = pathname.endsWith('/status') ? { branch: 'main', files: isTurn ? changes.files : [] }
        : pathname.endsWith('/diff') ? { patch: isTurn ? patch : '' } : [];
      return { ok: true, json: async () => response };
    });
    const unregister = registerWorkspaceToolsHost();
    try {
      render(<><Host /><TurnChangesCard changes={changes} workspacePath={REPO} /></>);
      fireEvent.click(screen.getByRole('button', { name: 'Open in Inspector' }));
      const inspector = within(await screen.findByRole('tabpanel', { name: 'Changes' }));
      const mode = await inspector.findByRole('combobox', { name: 'Review changes' });
      expect(mode).toHaveValue('turn');
      fireEvent.click(await inspector.findByRole('button', { name: /src\/app\.js/ }));
      expect(await inspector.findByText('turn change')).toBeVisible();
      expect(requests.filter(({ pathname, params }) => params.mode === 'turn' && (pathname.endsWith('/status') || pathname.endsWith('/diff')))).toEqual([
        { pathname: '/api/workspace/git/status', params: { path: REPO, mode: 'turn', from: FROM, to: TO } },
        { pathname: '/api/workspace/git/diff', params: { path: REPO, mode: 'turn', from: FROM, to: TO, file: 'src/app.js' } },
      ]);

      fireEvent.change(mode, { target: { value: 'unstaged' } });
      expect(await inspector.findByText('No changed files in this view.')).toBeVisible();

      fireEvent.click(screen.getByRole('button', { name: 'Open in Inspector' }));
      expect(await inspector.findByRole('combobox', { name: 'Review changes' })).toHaveValue('turn');
      expect(await inspector.findByRole('button', { name: /src\/app\.js/ })).toBeVisible();
    } finally {
      act(closeWorkspaceToolsPanel);
      unregister();
    }
  });
});
