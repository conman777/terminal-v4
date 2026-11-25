import { describe, expect, it } from 'vitest';
import { installCommandFor, shouldShowWelcome, welcomeAgents } from './agentSetup';

describe('welcomeAgents', () => {
  it('reads each agent\'s readiness from the provider list and the V4 catalog', () => {
    const providers = [
      { id: 'claude', installed: true, enabled: true, authenticated: false, status: 'auth-required' },
      { id: 'codex', installed: false, status: 'not-installed' },
    ];
    const catalog = [
      { id: 'openrouter', runtime: 'v4', available: false, status: 'not-configured', capabilities: { structured: true } },
      { id: 'codex', runtime: 'codex', available: false, capabilities: { structured: true } },
    ];
    expect(welcomeAgents(providers, catalog).map(({ id, status }) => [id, status])).toEqual([
      ['claude', 'auth-required'], ['codex', 'not-installed'], ['v4', 'not-configured'],
    ]);
    expect(welcomeAgents(null, null).map(agent => agent.status)).toEqual(['checking', 'checking', 'checking']);
    expect(welcomeAgents([{ id: 'claude', installed: true }], [{ runtime: 'v4', available: true, status: 'ready', capabilities: { structured: true } }]).map(agent => agent.status))
      .toEqual(['ready', 'not-installed', 'ready']);
  });
});

describe('shouldShowWelcome', () => {
  const agents = statuses => statuses.map(status => ({ status }));
  it('shows on a first run or when nothing can start a conversation, never while still checking', () => {
    expect([
      shouldShowWelcome({ hasThreads: false, agents: agents(['ready', 'ready', 'ready']) }),
      shouldShowWelcome({ hasThreads: true, agents: agents(['not-installed', 'auth-required', 'not-configured']) }),
      shouldShowWelcome({ hasThreads: true, agents: agents(['ready', 'not-installed', 'unavailable']) }),
      shouldShowWelcome({ hasThreads: false, agents: agents(['checking', 'ready', 'ready']) }),
    ]).toEqual([true, true, false, false]);
  });
});

describe('installCommandFor', () => {
  it('uses each provider\'s native installer for the host shell', () => {
    expect([installCommandFor('claude'), installCommandFor('codex', 'powershell'), installCommandFor('gemini')]).toEqual([
      'curl -fsSL https://claude.ai/install.sh | bash', 'irm https://chatgpt.com/codex/install.ps1 | iex', '',
    ]);
  });
});
