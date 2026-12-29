import { beforeEach, describe, expect, it, vi } from 'vitest';
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { ProvidersPanel, providerStatus, slugifyProviderId } from './ProvidersPanel';
import { setActiveEnvironment } from '../utils/remoteEnvironments';

const api = vi.hoisted(() => ({ apiGet: vi.fn(), apiPut: vi.fn(), apiDelete: vi.fn() }));
vi.mock('../utils/api', () => api);
vi.mock('./ProviderConnectionsPanel', () => ({
  ProviderConnectionsPanel: ({ onDirtyChange }) => <button type="button" onClick={() => onDirtyChange(true)}>Local servers test panel</button>,
}));

const cli = (overrides) => ({ id: 'codex', label: 'Codex', kind: 'cli', command: 'codex', installed: true, available: true, enabled: true, authenticated: true, status: 'ready', custom: false, structured: true, ...overrides });
const PROVIDERS = [
  cli(),
  cli({ id: 'claude', label: 'Claude Code', command: 'claude', status: 'auth-required', authenticated: false }),
  cli({ id: 'gemini', label: 'Gemini CLI', command: 'gemini', installed: false, available: false, status: 'not-installed' }),
  cli({ id: 'grok', label: 'Grok CLI', command: 'grok', enabled: false, status: 'disabled', structured: false }),
  cli({ id: 'cursor-agent', label: 'Cursor Agent', command: 'cursor-agent', custom: true, structured: false }),
];
const AUTH = { providers: [
  { id: 'openrouter', label: 'OpenRouter', methods: ['api-key'], configured: false },
  { id: 'deepseek', label: 'DeepSeek', methods: ['api-key'], configured: true, masked: 'sk-…1234' },
  { id: 'claude', label: 'Claude OAuth', methods: ['oauth'], configured: true },
] };

function mockApi({ providers = PROVIDERS, auth = AUTH } = {}) {
  api.apiGet.mockImplementation(async (url) => {
    if (url === '/api/agent/providers') return { providers };
    if (url === '/api/agent/auth') return auth;
    throw new Error(`unexpected ${url}`);
  });
}
const cardFor = id => document.querySelector(`[data-provider="${id}"]`);
const events = [];
const onCatalog = () => events.push('catalog');

beforeEach(() => {
  vi.resetAllMocks();
  setActiveEnvironment(null);
  events.length = 0;
  window.removeEventListener('terminal-v4:catalog-updated', onCatalog);
  window.addEventListener('terminal-v4:catalog-updated', onCatalog);
});

describe('providerStatus and slugifyProviderId', () => {
  it('prioritizes missing installations ahead of disabled status', () => {
    expect([
      providerStatus({ enabled: false, status: 'ready' }),
      providerStatus({ enabled: false, status: 'not-installed' }),
      providerStatus({ enabled: false, installed: false, status: 'disabled' }),
      providerStatus({ status: 'auth-required' }),
      providerStatus({ installed: false }),
      providerStatus({ authenticated: false }),
      providerStatus({}),
    ]).toEqual(['disabled', 'not-installed', 'not-installed', 'auth-required', 'not-installed', 'auth-required', 'ready']);
  });

  it('slugifies the name, falls back to the command and avoids taken ids', () => {
    expect([
      slugifyProviderId('Cursor Agent', 'cursor-agent'),
      slugifyProviderId('', '/usr/local/bin/My_CLI --x'),
      slugifyProviderId('123', 'x'),
      slugifyProviderId('Codex', 'codex', ['codex', 'codex-2']),
      slugifyProviderId('!!!', ''),
    ]).toEqual(['cursor-agent', 'my-cli', 'cli-123', 'codex-3', 'custom-cli']);
  });
});

describe('ProvidersPanel CLI Agents', () => {
  it('lists built-in and custom providers with status pills, badges and controls', async () => {
    mockApi();
    render(<ProvidersPanel onLaunchProviderTerminal={vi.fn()} />);
    await screen.findByText('Codex');
    expect(screen.getByRole('tab', { name: 'CLI Agents', selected: true })).toBeVisible();
    const summary = id => [...cardFor(id).querySelectorAll('.providers-pill, .providers-badge')].map(node => node.textContent);
    expect(['codex', 'claude', 'gemini', 'grok', 'cursor-agent'].map(summary)).toEqual([
      ['Ready', 'Structured + Terminal'],
      ['Sign in needed', 'Structured + Terminal'],
      ['Not installed', 'Structured + Terminal'],
      ['Disabled', 'Terminal'],
      ['Ready', 'Terminal', 'Custom'],
    ]);
    expect(within(cardFor('gemini')).getByRole('button', { name: 'Sign in to Gemini CLI' })).toBeDisabled();
    expect(within(cardFor('gemini')).getByRole('button', { name: 'Open Gemini CLI terminal' })).toBeDisabled();
    expect(within(cardFor('codex')).queryByRole('button', { name: /Remove/ })).not.toBeInTheDocument();
    expect(within(cardFor('cursor-agent')).getByRole('button', { name: 'Remove Cursor Agent' })).toBeEnabled();
    expect(within(cardFor('grok')).getByRole('switch', { name: 'Enable Grok CLI' })).toHaveAttribute('aria-checked', 'false');
    expect(within(cardFor('codex')).getByRole('switch', { name: 'Disable Codex' })).toHaveAttribute('aria-checked', 'true');
  });

  it('shows how to finish sign-in inside an installed terminal-only agent', async () => {
    const pi = cli({ id: 'pi-cli', label: 'Pi', command: 'pi', structured: false, authenticated: null, loginCommand: 'pi', help: 'Enter /login inside Pi.' });
    mockApi({ providers: [pi] });
    const launch = vi.fn();
    render(<ProvidersPanel onLaunchProviderTerminal={launch} />);
    await screen.findByText('Pi');
    expect(screen.getByText(pi.help)).toBeVisible();
    fireEvent.click(screen.getByRole('button', { name: 'Sign in to Pi' }));
    expect(launch).toHaveBeenCalledWith(pi, { mode: 'login' });
  });

  it('toggles a provider through PUT and announces the catalog change', async () => {
    mockApi();
    api.apiPut.mockResolvedValue({ provider: cli({ id: 'grok', label: 'Grok CLI', command: 'grok', enabled: true, status: 'ready' }) });
    render(<ProvidersPanel />);
    await screen.findByText('Grok CLI');
    fireEvent.click(within(cardFor('grok')).getByRole('switch', { name: 'Enable Grok CLI' }));
    await waitFor(() => expect(within(cardFor('grok')).getByRole('switch')).toHaveAttribute('aria-checked', 'true'));
    expect(api.apiPut).toHaveBeenCalledWith('/api/agent/providers/grok', { enabled: true });
    expect(events).toEqual(['catalog']);
  });

  it('shows the failure and leaves the switch alone when a toggle is rejected', async () => {
    mockApi();
    api.apiPut.mockRejectedValue(new Error('read-only config'));
    render(<ProvidersPanel />);
    await screen.findByText('Codex');
    fireEvent.click(within(cardFor('codex')).getByRole('switch', { name: 'Disable Codex' }));
    expect(await screen.findByRole('alert')).toHaveTextContent('Could not update Codex: read-only config');
    expect(within(cardFor('codex')).getByRole('switch')).toHaveAttribute('aria-checked', 'true');
    expect(events).toEqual([]);
  });

  it('launches sign in and run terminals with the provider and mode', async () => {
    mockApi();
    const onLaunch = vi.fn().mockResolvedValue(undefined);
    render(<ProvidersPanel onLaunchProviderTerminal={onLaunch} />);
    await screen.findByText('Claude Code');
    fireEvent.click(screen.getByRole('button', { name: 'Sign in to Claude Code' }));
    fireEvent.click(screen.getByRole('button', { name: 'Open Claude Code terminal' }));
    expect(onLaunch.mock.calls).toEqual([[PROVIDERS[1], { mode: 'login' }], [PROVIDERS[1], { mode: 'run' }]]);
  });

  it('disables opening terminals for disabled providers and providers marked not installed', async () => {
    mockApi({ providers: [
      { ...PROVIDERS[2], installed: undefined },
      PROVIDERS[3],
    ] });
    render(<ProvidersPanel onLaunchProviderTerminal={vi.fn()} />);
    expect(await screen.findByRole('button', { name: 'Open Gemini CLI terminal' })).toBeDisabled();
    expect(screen.getByRole('button', { name: 'Open Grok CLI terminal' })).toBeDisabled();
  });

  it('loads CLI providers only on Home and discards a list request on environment switch', async () => {
    setActiveEnvironment({ id: 'paired-provider-test' });
    let resolveHome;
    api.apiGet.mockImplementationOnce(() => new Promise(resolve => { resolveHome = resolve; }));
    render(<ProvidersPanel />);
    const notice = 'CLI providers are managed on Home. Select Home to manage them.';
    expect(screen.getByText(notice)).toBeVisible();
    expect(api.apiGet).not.toHaveBeenCalled();
    act(() => setActiveEnvironment(null));
    const signal = api.apiGet.mock.calls[0][1].signal;
    act(() => setActiveEnvironment({ id: 'paired-provider-test' }));
    expect(signal.aborted).toBe(true);
    await act(async () => resolveHome({ providers: PROVIDERS }));
    expect(screen.getByText(notice)).toBeVisible();
    expect(screen.queryByText('Codex')).not.toBeInTheDocument();
    expect(api.apiGet).toHaveBeenCalledTimes(1);
  });

  it('reports a terminal launch failure', async () => {
    mockApi();
    render(<ProvidersPanel onLaunchProviderTerminal={vi.fn().mockRejectedValue(new Error('no pty'))} />);
    await screen.findByText('Codex');
    fireEvent.click(screen.getByRole('button', { name: 'Sign in to Codex' }));
    expect(await screen.findByRole('alert')).toHaveTextContent('no pty');
  });

  it('refreshes status and notifies pickers', async () => {
    mockApi();
    render(<ProvidersPanel />);
    await screen.findByText('Codex');
    api.apiGet.mockClear();
    fireEvent.click(screen.getByRole('button', { name: 'Refresh status' }));
    await waitFor(() => expect(events).toEqual(['catalog']));
    expect(api.apiGet.mock.calls.map(([url]) => url)).toEqual(['/api/agent/providers']);
  });

  it('removes a custom provider', async () => {
    mockApi();
    api.apiDelete.mockResolvedValue(null);
    render(<ProvidersPanel />);
    await screen.findByText('Cursor Agent');
    fireEvent.click(screen.getByRole('button', { name: 'Remove Cursor Agent' }));
    await waitFor(() => expect(cardFor('cursor-agent')).toBeNull());
    expect(api.apiDelete).toHaveBeenCalledWith('/api/agent/providers/cursor-agent');
    expect(screen.getByRole('status')).toHaveTextContent('Cursor Agent removed.');
    expect(events).toEqual(['catalog']);
  });

  it('adds a custom CLI provider with an auto-generated id, then reloads and notifies', async () => {
    mockApi();
    api.apiPut.mockResolvedValue({ provider: cli({ id: 'my-cli' }) });
    render(<ProvidersPanel />);
    await screen.findByText('Codex');
    fireEvent.click(screen.getByRole('button', { name: '+ Add custom CLI provider' }));
    const form = screen.getByRole('form', { name: 'Add custom CLI provider' });
    expect(within(form).getByRole('button', { name: 'Add provider' })).toBeDisabled();
    fireEvent.change(within(form).getByLabelText('Name'), { target: { value: 'My CLI' } });
    fireEvent.change(within(form).getByLabelText('Command'), { target: { value: '/usr/local/bin/my-cli' } });
    fireEvent.change(within(form).getByLabelText('Launch args (optional)'), { target: { value: '--yolo "two words"' } });
    fireEvent.change(within(form).getByLabelText('Login command (optional)'), { target: { value: 'my-cli login' } });
    api.apiGet.mockClear();
    fireEvent.click(within(form).getByRole('button', { name: 'Add provider' }));
    await waitFor(() => expect(events).toEqual(['catalog']));
    expect(api.apiPut).toHaveBeenCalledWith('/api/agent/providers/my-cli', {
      createOnly: true, enabled: true, label: 'My CLI', command: '/usr/local/bin/my-cli', launchArgs: ['--yolo', 'two words'], loginCommand: 'my-cli login',
    });
    expect(api.apiGet).toHaveBeenCalledWith('/api/agent/providers', expect.anything());
    expect(screen.queryByRole('form', { name: 'Add custom CLI provider' })).not.toBeInTheDocument();
  });

  it('omits empty optional fields and keeps the form open when adding fails', async () => {
    mockApi();
    api.apiPut.mockRejectedValue(new Error('invalid command'));
    render(<ProvidersPanel />);
    await screen.findByText('Codex');
    fireEvent.click(screen.getByRole('button', { name: '+ Add custom CLI provider' }));
    fireEvent.change(screen.getByLabelText('Name'), { target: { value: 'Codex' } });
    fireEvent.change(screen.getByLabelText('Command'), { target: { value: 'codex2' } });
    fireEvent.click(screen.getByRole('button', { name: 'Add provider' }));
    expect(await screen.findByRole('alert')).toHaveTextContent('Could not add Codex: invalid command');
    expect(api.apiPut).toHaveBeenCalledWith('/api/agent/providers/codex-2', { createOnly: true, enabled: true, label: 'Codex', command: 'codex2' });
    expect(screen.getByRole('form', { name: 'Add custom CLI provider' })).toBeVisible();
  });

  it('explains a concurrent custom provider ID conflict and keeps the draft', async () => {
    mockApi();
    api.apiPut.mockRejectedValue(Object.assign(new Error('Conflict'), { status: 409 }));
    render(<ProvidersPanel />);
    await screen.findByText('Codex');
    fireEvent.click(screen.getByRole('button', { name: '+ Add custom CLI provider' }));
    fireEvent.change(screen.getByLabelText('Name'), { target: { value: 'New CLI' } });
    fireEvent.change(screen.getByLabelText('Command'), { target: { value: 'new-cli' } });
    fireEvent.click(screen.getByRole('button', { name: 'Add provider' }));
    expect(await screen.findByRole('alert')).toHaveTextContent('A provider with ID “new-cli” already exists.');
    expect(screen.getByLabelText('Name')).toHaveValue('New CLI');
    expect(screen.getByLabelText('Command')).toHaveValue('new-cli');
    expect(events).toEqual([]);
  });

  it('shows a clear error with retry when the provider list is unavailable', async () => {
    api.apiGet.mockRejectedValueOnce(new Error('Not Found'));
    render(<ProvidersPanel />);
    expect(await screen.findByRole('alert')).toHaveTextContent('Could not load CLI providers: Not Found');
    mockApi();
    fireEvent.click(screen.getByRole('button', { name: 'Retry' }));
    expect(await screen.findByText('Codex')).toBeVisible();
    expect(screen.queryByText(/Could not load CLI providers/)).not.toBeInTheDocument();
  });

  it('reports unsaved custom provider drafts', async () => {
    mockApi();
    const onDirtyChange = vi.fn();
    render(<ProvidersPanel onDirtyChange={onDirtyChange} />);
    await screen.findByText('Codex');
    expect(onDirtyChange).toHaveBeenLastCalledWith(false);
    fireEvent.click(screen.getByRole('button', { name: '+ Add custom CLI provider' }));
    fireEvent.change(screen.getByLabelText('Name'), { target: { value: 'Draft' } });
    expect(onDirtyChange).toHaveBeenLastCalledWith(true);
  });
});

describe('ProvidersPanel API Keys', () => {
  async function openKeys() {
    mockApi();
    render(<ProvidersPanel />);
    await screen.findByText('Codex');
    fireEvent.click(screen.getByRole('tab', { name: 'API Keys' }));
    await screen.findByText('DeepSeek');
  }

  it('lists API-key providers with configured ones first and hides oauth-only providers', async () => {
    await openKeys();
    const list = screen.getByRole('list', { name: 'API key providers' });
    expect(within(list).getAllByRole('listitem').map(item => item.dataset.provider)).toEqual(['deepseek', 'openrouter']);
    expect(within(cardFor('deepseek')).getByText('sk-…1234')).toBeVisible();
    expect(within(cardFor('deepseek')).getByText('Key saved')).toBeVisible();
    expect(within(cardFor('openrouter')).getByText('No key')).toBeVisible();
  });

  it('filters the list with the search box', async () => {
    await openKeys();
    fireEvent.change(screen.getByLabelText('Search API providers'), { target: { value: 'open' } });
    expect(screen.getAllByRole('listitem').map(item => item.dataset.provider)).toEqual(['openrouter']);
    fireEvent.change(screen.getByLabelText('Search API providers'), { target: { value: 'zzz' } });
    expect(screen.getByText('No API providers match.')).toBeVisible();
  });

  it('saves a key, clears the field, reloads and notifies', async () => {
    await openKeys();
    api.apiPut.mockResolvedValue({});
    const save = screen.getByRole('button', { name: 'Save OpenRouter API key' });
    expect(save).toBeDisabled();
    fireEvent.change(screen.getByLabelText('OpenRouter API key'), { target: { value: ' sk-test ' } });
    fireEvent.click(save);
    await waitFor(() => expect(screen.getByRole('status')).toHaveTextContent('OpenRouter API key saved.'));
    expect(api.apiPut).toHaveBeenCalledWith('/api/agent/auth/openrouter/api-key', { apiKey: 'sk-test' });
    expect(screen.getByLabelText('OpenRouter API key')).toHaveValue('');
    expect(events).toEqual(['catalog']);
  });

  it('removes a stored key', async () => {
    await openKeys();
    api.apiDelete.mockResolvedValue(null);
    fireEvent.click(screen.getByRole('button', { name: 'Remove DeepSeek API key' }));
    await waitFor(() => expect(screen.getByRole('status')).toHaveTextContent('DeepSeek API key removed.'));
    expect(api.apiDelete).toHaveBeenCalledWith('/api/agent/auth/deepseek/api-key');
    expect(events).toEqual(['catalog']);
  });

  it('shows save errors without clearing the typed key', async () => {
    await openKeys();
    api.apiPut.mockRejectedValue(new Error('vault locked'));
    fireEvent.change(screen.getByLabelText('OpenRouter API key'), { target: { value: 'sk-test' } });
    fireEvent.click(screen.getByRole('button', { name: 'Save OpenRouter API key' }));
    expect(await screen.findByRole('alert')).toHaveTextContent('vault locked');
    expect(screen.getByLabelText('OpenRouter API key')).toHaveValue('sk-test');
  });
});

describe('ProvidersPanel Local Servers', () => {
  it('mounts the provider connections panel only after opening its tab and forwards dirty state', async () => {
    mockApi();
    const onDirtyChange = vi.fn();
    render(<ProvidersPanel onDirtyChange={onDirtyChange} />);
    await screen.findByText('Codex');
    expect(screen.queryByText('Local servers test panel')).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole('tab', { name: 'Local Servers' }));
    fireEvent.click(screen.getByText('Local servers test panel'));
    expect(onDirtyChange).toHaveBeenLastCalledWith(true);
  });
});

describe('GitHub Copilot CLI subscription sessions', () => {
  const copilot = cli({ id: 'copilot-cli', command: 'copilot', label: 'GitHub Copilot CLI', structured: false, authenticated: null, loginCommand: 'copilot login' });
  it('keeps login independent of session model and lets the CLI select a session to resume', async () => {
    mockApi({ providers: [copilot] });
    const launch = vi.fn();
    render(<ProvidersPanel onLaunchProviderTerminal={launch} />);
    await screen.findByText(copilot.label);
    const mode = screen.getByLabelText('Copilot session');
    fireEvent.change(mode, { target: { value: 'auto' } });
    fireEvent.click(screen.getByLabelText('Sign in to GitHub Copilot CLI'));
    fireEvent.click(screen.getByLabelText('Open GitHub Copilot CLI terminal'));
    fireEvent.change(mode, { target: { value: 'resume' } });
    fireEvent.click(screen.getByLabelText('Open GitHub Copilot CLI terminal'));
    expect(launch.mock.calls).toEqual([
      [copilot, { mode: 'login' }],
      [{ ...copilot, launchArgs: ['--model=auto'] }, { mode: 'run' }],
      [{ ...copilot, launchArgs: ['--resume'] }, { mode: 'run' }],
    ]);
  });
  it('restricts the requested model to a single identifier', async () => {
    mockApi({ providers: [copilot] });
    const launch = vi.fn();
    render(<ProvidersPanel onLaunchProviderTerminal={launch} />);
    fireEvent.change(await screen.findByLabelText('Copilot session'), { target: { value: 'model' } });
    const model = screen.getByLabelText('Copilot model ID');
    const start = screen.getByLabelText('Open GitHub Copilot CLI terminal');
    fireEvent.change(model, { target: { value: 'x && echo unwanted' } });
    expect(start).toBeDisabled();
    fireEvent.change(model, { target: { value: 'example-model.2' } });
    fireEvent.click(start);
    expect(launch.mock.calls).toEqual([[{ ...copilot, launchArgs: ['--model=example-model.2'] }, { mode: 'run' }]]);
  });
});
