import { act, fireEvent, render, screen, within } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { apiFetch, apiGet } from '../utils/api';
import { closeWorkspaceToolsPanel, registerWorkspaceToolsHost, useWorkspaceToolsRequest } from '../utils/workspaceToolsPanel';
import { TurnChangesCard } from './TurnChangesCard';
import { WorkspaceToolsPanel } from './WorkspaceToolsButton';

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
  it('summarises the files a turn changed and lists them on Open diff', () => {
    render(<TurnChangesCard changes={changes} workspacePath={REPO} />);
    const card = screen.getByRole('region', { name: 'Files changed in this turn' });
    expect([card.querySelector('.turn-changes-title').textContent, screen.queryByRole('button', { name: /src\/app\.js/ })]).toEqual(['2 changed files+5−2', null]);
    fireEvent.click(screen.getByRole('button', { name: 'Open diff' }));
    expect(screen.getAllByRole('button', { name: /^(src|README)/ }).map(button => button.textContent)).toEqual(['app.js+4−2', 'README.md+1−0']);
  });

  it('loads one file\'s patch between the turn snapshots', async () => {
    vi.mocked(apiGet).mockResolvedValue({ patch: '@@ -1 +1 @@\n-old\n+new\n' });
    render(<TurnChangesCard changes={changes} workspacePath={REPO} />);
    fireEvent.click(screen.getByRole('button', { name: 'Open diff' }));
    fireEvent.click(screen.getByRole('button', { name: /src\/app\.js/ }));
    const diff = await screen.findByLabelText('Diff for src/app.js');
    expect([...diff.querySelectorAll('.diff-text')].map(cell => cell.textContent)).toEqual(['old', 'new']);
    expect(vi.mocked(apiGet).mock.calls).toEqual([[`/api/workspace/git/diff?${new URLSearchParams({ path: REPO, mode: 'turn', from: FROM, to: TO, file: 'src/app.js' })}`, { signal: expect.any(AbortSignal) }]]);
  });

  it('uses the singular for one file', () => {
    render(<TurnChangesCard changes={{ ...changes, files: changes.files.slice(0, 1) }} workspacePath={REPO} />);
    expect(screen.getByText('1 changed file')).toBeTruthy();
  });

  it('groups paths by directory and can collapse and reopen them', () => {
    render(<TurnChangesCard changes={changes} workspacePath={REPO} />);
    fireEvent.click(screen.getByRole('button', { name: 'Open diff' }));
    expect(screen.getByRole('button', { name: 'Collapse src' })).toHaveTextContent('+4−2');
    fireEvent.click(screen.getByRole('button', { name: 'Collapse src' }));
    expect(screen.queryByRole('button', { name: /src\/app\.js/ })).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: 'Expand src' }));
    expect(screen.getByRole('button', { name: /src\/app\.js/ })).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'Collapse all folders' }));
    expect(screen.queryByRole('button', { name: /src\/app\.js/ })).toBeNull();
  });

  it('does not show an older file response in the newly selected file', async () => {
    let finishFirst;
    vi.mocked(apiGet)
      .mockImplementationOnce(() => new Promise(resolve => { finishFirst = resolve; }))
      .mockResolvedValueOnce({ patch: '@@ -1 +1 @@\n-readme old\n+readme new\n' });
    render(<TurnChangesCard changes={changes} workspacePath={REPO} />);
    fireEvent.click(screen.getByRole('button', { name: 'Open diff' }));
    fireEvent.click(screen.getByRole('button', { name: /src\/app\.js/ }));
    fireEvent.click(screen.getByRole('button', { name: /README\.md/ }));
    expect(await screen.findByText('readme new')).toBeTruthy();
    await act(async () => finishFirst({ patch: '@@ -1 +1 @@\n-app old\n+app new\n' }));
    expect(screen.getByText('readme new')).toBeTruthy();
    expect(screen.queryByText('app new')).toBeNull();
  });

  it('discards an outstanding diff when the turn snapshots change', async () => {
    let finish;
    vi.mocked(apiGet).mockImplementation(() => new Promise(resolve => { finish = resolve; }));
    const view = render(<TurnChangesCard changes={changes} workspacePath={REPO} />);
    fireEvent.click(screen.getByRole('button', { name: 'Open diff' }));
    fireEvent.click(screen.getByRole('button', { name: /src\/app\.js/ }));
    view.rerender(<TurnChangesCard changes={{ ...changes, to: 'c'.repeat(40) }} workspacePath={REPO} />);
    await act(async () => finish({ patch: '@@ -1 +1 @@\n-old\n+stale\n' }));
    expect(screen.queryByText('stale')).toBeNull();
    expect(screen.queryByRole('status')).toBeNull();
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
      expect(requests.filter(({ pathname }) => pathname.endsWith('/status') || pathname.endsWith('/diff'))).toEqual([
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
