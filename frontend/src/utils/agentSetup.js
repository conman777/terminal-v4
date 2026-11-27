// The providers' own native installers (no Node or npm needed), as T3 Code's onboarding uses them.
const INSTALL_COMMANDS = {
  claude: { posix: 'curl -fsSL https://claude.ai/install.sh | bash', windows: 'irm https://claude.ai/install.ps1 | iex' },
  codex: { posix: 'curl -fsSL https://chatgpt.com/codex/install.sh | sh', windows: 'irm https://chatgpt.com/codex/install.ps1 | iex' },
};

export function installCommandFor(id, hostShell = 'posix') {
  const commands = INSTALL_COMMANDS[id];
  if (!commands) return '';
  return hostShell === 'powershell' || hostShell === 'cmd' ? commands.windows : commands.posix;
}

function cliStatus(provider) {
  if (!provider) return 'not-installed';
  if (provider.installed === false || provider.status === 'not-installed') return 'not-installed';
  if (provider.enabled === false || provider.status === 'disabled') return 'disabled';
  if (provider.status === 'auth-required' || provider.authenticated === false) return 'auth-required';
  return 'ready';
}

// Claude Code, Codex and V4 as the welcome screen lists them. `providers` comes from
// /api/agent/providers, `catalogAgents` from /api/agent/catalog (null while unknown).
export function welcomeAgents(providers, catalogAgents) {
  const cli = id => (Array.isArray(providers) ? providers.find(provider => provider.id === id) : undefined);
  const v4 = Array.isArray(catalogAgents) ? catalogAgents.filter(agent => agent.runtime === 'v4' && agent.capabilities?.structured === true) : null;
  const v4Status = v4 === null ? 'checking'
    : v4.some(agent => agent.available === true && agent.status === 'ready') ? 'ready'
      : v4.some(agent => agent.status === 'not-configured') ? 'not-configured' : 'unavailable';
  return [
    { id: 'claude', label: 'Claude Code', status: Array.isArray(providers) ? cliStatus(cli('claude')) : 'checking', provider: cli('claude') || null },
    { id: 'codex', label: 'Codex', status: Array.isArray(providers) ? cliStatus(cli('codex')) : 'checking', provider: cli('codex') || null },
    { id: 'v4', label: 'V4', status: v4Status, provider: null },
  ];
}

// First run, or nothing can start a conversation yet.
export function shouldShowWelcome({ hasThreads, agents }) {
  if (agents.some(agent => agent.status === 'checking')) return false;
  return !hasThreads || !agents.some(agent => agent.status === 'ready');
}
