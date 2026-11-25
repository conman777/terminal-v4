import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { WelcomePanel } from './WelcomePanel';

const apiGet = vi.hoisted(() => vi.fn());
vi.mock('../utils/api', () => ({ apiGet, apiFetch: vi.fn(async () => ({ ok: true, json: async () => [] })) }));
vi.mock('./SetupChecklist', () => ({ SetupChecklist: () => <p>Setup check fallback</p> }));
vi.mock('./NativeHistoryPanel', () => ({ NativeHistoryPanel: ({ workspacePath, onInsertPrompt }) => <button type="button" onClick={() => onInsertPrompt('Imported handoff')}>History for {workspacePath}</button> }));

const claude = { id: 'claude', label: 'Claude Code', command: 'claude', loginCommand: 'claude auth login', installed: true, enabled: true, authenticated: false, status: 'auth-required' };
const codexMissing = { id: 'codex', label: 'Codex', command: 'codex', installed: false, status: 'not-installed' };
const v4Unconfigured = { id: 'openrouter', runtime: 'v4', available: false, status: 'not-configured', capabilities: { structured: true } };

function serve({ providers = [claude, codexMissing], agents = [v4Unconfigured], doctor = { ready: false, checks: [], phoneUrl: null } } = {}) {
  apiGet.mockImplementation(async url => {
    if (url === '/api/agent/providers') return { providers };
    if (url === '/api/agent/catalog') return { agents };
    if (url === '/api/system/doctor') return doctor;
    throw new Error(`unexpected ${url}`);
  });
}

beforeEach(() => {
  apiGet.mockReset();
  localStorage.clear();
});

describe('WelcomePanel', () => {
  it('lists each agent with its status and runs the real install or sign-in command in a terminal', async () => {
    serve();
    const onLaunchProviderTerminal = vi.fn().mockResolvedValue(undefined);
    const onOpenSettings = vi.fn();
    render(<WelcomePanel hasThreads={false} onLaunchProviderTerminal={onLaunchProviderTerminal} onOpenSettings={onOpenSettings} />);
    const list = within(await screen.findByRole('group', { name: 'Coding agents' }));
    expect(list.getAllByRole('listitem').map(item => item.textContent)).toEqual([
      'Claude CodeSign in neededSign in', 'CodexNot installedInstall', 'V4Needs an API keyAdd API key',
    ]);
    fireEvent.click(list.getByRole('button', { name: 'Sign in' }));
    fireEvent.click(list.getByRole('button', { name: 'Install' }));
    fireEvent.click(list.getByRole('button', { name: 'Add API key' }));
    await screen.findByText(/Installing Codex in a new terminal/);
    expect({ launched: onLaunchProviderTerminal.mock.calls, settings: onOpenSettings.mock.calls.length }).toEqual({
      launched: [
        [claude, { mode: 'login' }],
        [{ id: 'codex-install', label: 'Install Codex', command: 'curl -fsSL https://chatgpt.com/codex/install.sh | sh' }, { mode: 'run' }],
      ],
      settings: 1,
    });
  });

  it('steps aside for the setup check once threads exist and an agent is ready', async () => {
    serve({ providers: [{ ...claude, authenticated: true, status: 'ready' }, codexMissing] });
    render(<WelcomePanel hasThreads />);
    expect(await screen.findByText('Setup check fallback')).toBeInTheDocument();
    expect(apiGet.mock.calls.map(([url]) => url)).not.toContain('/api/system/doctor');
  });

  it('stays hidden after Hide, for this account', async () => {
    serve();
    const view = render(<WelcomePanel hasThreads={false} />);
    fireEvent.click(await screen.findByRole('button', { name: 'Hide' }));
    expect(await screen.findByText('Setup check fallback')).toBeInTheDocument();
    view.unmount();
    render(<WelcomePanel hasThreads={false} />);
    expect(await screen.findByText('Setup check fallback')).toBeInTheDocument();
  });

  it('imports earlier conversations only once a project is chosen and puts the handoff in the composer', async () => {
    serve();
    const onInsertPrompt = vi.fn();
    const view = render(<WelcomePanel hasThreads={false} onAddWorkspace={vi.fn()} onInsertPrompt={onInsertPrompt} />);
    expect(await screen.findByRole('button', { name: 'Import from Claude or Codex history' })).toBeDisabled();
    view.rerender(<WelcomePanel hasThreads={false} projectPath="/work/app" onAddWorkspace={vi.fn()} onInsertPrompt={onInsertPrompt} />);
    fireEvent.click(screen.getByRole('button', { name: 'Import from Claude or Codex history' }));
    fireEvent.click(screen.getByRole('button', { name: 'History for /work/app' }));
    expect({ inserted: onInsertPrompt.mock.calls, closed: screen.queryByRole('button', { name: 'History for /work/app' }) }).toEqual({ inserted: [['Imported handoff']], closed: null });
  });

  it('offers the phone address only when the server has one, and shows required fixes', async () => {
    serve({ doctor: { ready: false, phoneUrl: 'https://mac.tail.ts.net', checks: [{ id: 'git', label: 'Git', ok: false, required: true, fix: 'Install Git.' }, { id: 'gh', label: 'GitHub CLI', ok: false, required: false, fix: 'Install gh.' }] } });
    render(<WelcomePanel hasThreads={false} />);
    const phone = await screen.findByRole('group', { name: 'Phone access' });
    expect({ url: within(phone).getByText('https://mac.tail.ts.net').tagName, issues: screen.getAllByRole('alert').map(alert => alert.textContent) })
      .toEqual({ url: 'CODE', issues: ['Git: Install Git.'] });
  });

  it('hides the phone section without a configured address', async () => {
    serve();
    render(<WelcomePanel hasThreads={false} />);
    await screen.findByRole('group', { name: 'Coding agents' });
    await waitFor(() => expect(apiGet.mock.calls.map(([url]) => url)).toContain('/api/system/doctor'));
    expect(screen.queryByRole('group', { name: 'Phone access' })).not.toBeInTheDocument();
  });
});
