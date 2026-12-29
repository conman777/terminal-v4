import { describe, expect, it } from 'vitest';
import {
  AI_TYPE_OPTIONS,
  COMMON_LAUNCH_PREFIXES,
  NEW_TAB_AI_OPTIONS,
  buildAgentLaunchCommand,
  buildProviderTerminalCommand,
  normalizeLaunchArgs,
  getAiProvider,
  createCustomAiProvider,
  getAiCapabilities,
  getAiComposerSlashCommands,
  getAiDisplayLabel,
  getAiInitialCommand,
  getAiLaunchCommand,
  getAiTypeOptions,
  filterReadyAiOptions,
  inferSessionAiType,
  shouldCreateStructuredSession,
  rewriteTerminalAgentInput,
  resolveSlashAgentCommand
} from './aiProviders';

describe('aiProviders', () => {
  it('returns known labels and launch commands', () => {
    expect(getAiDisplayLabel('claude')).toBe('Claude Code');
    expect(getAiDisplayLabel('gemini')).toBe('Gemini');
    expect(getAiLaunchCommand('codex')).toBe('codex');
    expect(getAiInitialCommand('codex')).toBe('codex --yolo');
  });

  it('resolves slash agent aliases to launchable shell commands', () => {
    expect(resolveSlashAgentCommand('/codex')).toBe('codex --yolo');
    expect(resolveSlashAgentCommand('/claude')).toBe('claude --dangerously-skip-permissions');
    expect(resolveSlashAgentCommand('/gemni')).toBe('gemini --yolo');
    expect(resolveSlashAgentCommand('/codex --approval-mode auto')).toBe('codex --approval-mode auto');
    expect(resolveSlashAgentCommand('/model')).toBeNull();
  });

  it('rewrites terminal input lines while preserving submit newlines', () => {
    expect(rewriteTerminalAgentInput('/codex\r')).toBe('codex --yolo\r');
    expect(rewriteTerminalAgentInput('/claude\r\n')).toBe('claude --dangerously-skip-permissions\r\n');
    expect(rewriteTerminalAgentInput('/gemni\n')).toBe('gemini --yolo\n');
    expect(rewriteTerminalAgentInput('/model\r')).toBe('/model\r');
  });

  it('falls back for unknown providers', () => {
    expect(getAiDisplayLabel('deepseek')).toBe('DeepSeek');
    expect(getAiLaunchCommand('deepseek')).toBe('terminal-v4-api');
    expect(getAiCapabilities('deepseek').supportsStructuredEvents).toBe(false);
  });

  it('supports custom providers with explicit launch commands', () => {
    const customProvider = createCustomAiProvider('Qwen 3', 'qwen --fast', [], {
      slashCommands: [
        { cmd: '/model', desc: 'Pick model' },
        { cmd: '/clear', desc: 'Reset chat' },
      ]
    });
    expect(customProvider?.id).toBe('qwen-3');
    expect(getAiDisplayLabel('qwen-3', [customProvider])).toBe('Qwen 3');
    expect(getAiInitialCommand('qwen-3', [customProvider])).toBe('qwen --fast');
    expect(getAiComposerSlashCommands('qwen-3', [customProvider])).toEqual([
      { cmd: '/model', desc: 'Pick model' },
      { cmd: '/clear', desc: 'Reset chat' },
    ]);
    expect(getAiTypeOptions([customProvider]).some((option) => option.id === 'qwen-3')).toBe(true);
  });

  it('exposes the full provider catalog in new tabs and builds API launchers for every provider', () => {
    const expectedProviders = [
      'anthropic-api', 'xai', 'xai-oauth', 'openai-api', 'actual', 'copilot', 'deepseek', 'moa', 'openrouter', 'nous',
      'qwen-oauth', 'minimax-oauth', 'copilot-acp', 'lmstudio', 'tencent-tokenhub', 'zai', 'minimax', 'minimax-cn',
      'kimi-coding', 'kimi-coding-cn', 'alibaba', 'alibaba-coding-plan', 'xiaomi',
      'huggingface', 'fireworks', 'novita', 'nvidia', 'deepinfra', 'gmi', 'arcee',
      'stepfun', 'upstage', 'kilocode', 'ai-gateway', 'opencode-zen', 'opencode-go',
      'ollama-cloud', 'bedrock', 'vertex', 'azure-foundry',
    ];
    for (const provider of expectedProviders) {
      expect(NEW_TAB_AI_OPTIONS.some(option => option.id === provider)).toBe(true);
      if (provider !== 'copilot-acp') {
        expect(buildAgentLaunchCommand({ agent: provider, model: 'default-model' })).toContain(`--provider '${provider}'`);
      }
    }
    expect(buildAgentLaunchCommand({ agent: 'copilot-acp', model: 'default' })).toBe('copilot');
  });

  it('exposes extended provider options for new tabs and context menus', () => {
    expect(NEW_TAB_AI_OPTIONS.some((option) => option.id === 'codex')).toBe(true);
    expect(NEW_TAB_AI_OPTIONS.some((option) => option.id === 'legacy-agent')).toBe(false);
    expect(AI_TYPE_OPTIONS.some((option) => option.id === 'claude')).toBe(true);
    expect(COMMON_LAUNCH_PREFIXES).toContain('gemini');
  });

  it('builds native agent model launch commands with shell-safe arguments', () => {
    expect(buildAgentLaunchCommand({
      agent: 'codex',
      model: 'gpt-5.6-sol',
      reasoning: 'xhigh',
    })).toBe("codex --model 'gpt-5.6-sol' --config 'model_reasoning_effort=\"xhigh\"'");

    expect(buildAgentLaunchCommand({
      agent: 'claude',
      model: 'sonnet',
      reasoning: 'high',
    })).toBe("claude --model 'sonnet' --effort 'high'");

    expect(buildAgentLaunchCommand({ agent: 'gemini', model: 'gemini-3-flash-preview' }))
      .toBe("gemini --model 'gemini-3-flash-preview'");

    expect(buildAgentLaunchCommand({
      agent: 'copilot',
      model: 'gpt-4o',
      reasoning: 'low',
    })).toBe("terminal-v4-api agent --provider 'copilot' --model 'gpt-4o'");

    expect(() => buildAgentLaunchCommand({
      agent: 'codex',
      model: 'gpt-5.6-sol\nrm -rf /',
    })).toThrow(/invalid/i);
  });

  it('exposes capability matrix for supported providers', () => {
    expect(getAiCapabilities('claude').supportsPromptEvents).toBe(true);
    expect(getAiCapabilities('codex').supportsStructuredEvents).toBe(true);
    expect(shouldCreateStructuredSession('gemini')).toBe(false);
    expect(shouldCreateStructuredSession('cli')).toBe(false);
    expect(getAiComposerSlashCommands('claude')).toContainEqual({
      cmd: '/help',
      desc: 'Show available commands'
    });
  });

  it('infers a provider from session shell or title when explicit aiType is missing', () => {
    expect(inferSessionAiType({ shell: 'claude', title: 'Terminal 1' })).toBe('claude');
    expect(inferSessionAiType({ shell: 'bash', thread: { aiType: 'codex' } })).toBe('codex');
    expect(inferSessionAiType({ title: 'OpenAI Codex' })).toBe('codex');
    expect(inferSessionAiType({ shell: 'pwsh', title: 'Gemini CLI' })).toBe('gemini');
  });
});

describe('independent V4 runtime', () => {
  it('uses the exact V4 provider identity instead of inferring another agent from the conversation title', () => {
    const id = 'v4-profile:chat:10000000-0000-4000-8000-000000000001:60000000-0000-4000-8000-000000000001';
    expect(inferSessionAiType({ runtime: 'v4', aiType: id, shell: id, title: 'Compare Claude and Codex' })).toBe(id);
    expect(inferSessionAiType({ runtime: 'v4', shell: id, title: 'Compare Claude and Codex' })).toBe(id);
    expect(getAiDisplayLabel(inferSessionAiType({ runtime: 'v4', aiType: id }))).toBe('Saved connection 00000001');
    expect(inferSessionAiType({ runtime: 'v4', aiType: id.toUpperCase(), title: 'Claude' })).toBeNull();
  });
  it('does not offer Hermes as an execution dependency', () => {
    expect(NEW_TAB_AI_OPTIONS.some(option => option.id === 'hermes')).toBe(false);
    expect(() => buildAgentLaunchCommand({ agent: 'hermes' })).toThrow(/invalid/i);
    expect(buildAgentLaunchCommand({ agent: 'openai-api', model: 'provider-model', launchCommand: "'/V4/terminal-v4-api' agent --owner-hex 6f776e6572" })).toBe("'/V4/terminal-v4-api' agent --owner-hex 6f776e6572 --provider 'openai-api' --model 'provider-model'");
  });
});

describe('host native launchers', () => {
  const launcher = '"C:\\Program Files\\Claude\\claude.exe"';
  it('uses an installed native executable and its configured default model', () => {
    expect(buildAgentLaunchCommand({ agent: 'claude', model: '', launchCommand: launcher, hostShell: 'cmd' })).toBe(launcher);
    expect(buildAgentLaunchCommand({ agent: 'claude', model: 'nous/model:v1', launchCommand: launcher, hostShell: 'cmd' }))
      .toBe(launcher + ' --model "nous/model:v1"');
  });
  it.each(['a%PATH%', 'a!USER!', 'a" & echo bad', 'a^b', 'a&b', 'a|b', 'a\nnext', 'a\u001bb'])('rejects unsafe Windows model %s', model => {
    expect(() => buildAgentLaunchCommand({ agent: 'claude', model, launchCommand: launcher, hostShell: 'cmd' })).toThrow(/invalid/i);
  });
  it('uses Windows arguments for Codex reasoning and refuses unavailable adapters', () => {
    expect(buildAgentLaunchCommand({ agent: 'codex', model: 'gpt-model', reasoning: 'high', hostShell: 'cmd', launchCommand: '"C:\\tools\\codex.cmd"' }))
      .toBe('"C:\\tools\\codex.cmd" --model "gpt-model" --config "model_reasoning_effort=\'high\'"');
    expect(() => buildAgentLaunchCommand({ agent: 'claude', available: false })).toThrow(/unavailable/i);
  });
});

describe('filterReadyAiOptions', () => {
  const options = [{ id: null, label: 'CLI (default)' }, { id: 'claude', label: 'Claude Code' }, { id: 'deepseek', label: 'DeepSeek' }, { id: 'xai', label: 'xAI' }, { id: 'my-agent', label: 'Mine' }];
  const catalog = [{ id: 'claude', available: true }, { id: 'deepseek', available: false }, { id: 'xai', available: false }];

  it('keeps the shell, ready agents, custom commands and the current choice', () => {
    expect(filterReadyAiOptions(options, catalog, 'xai').map(option => option.label)).toEqual(['CLI (default)', 'Claude Code', 'xAI', 'Mine']);
  });

  it('shows every option when the catalog is unavailable', () => {
    expect(filterReadyAiOptions(options, null, null)).toBe(options);
  });
});

describe('filterReadyAiOptions with provider hub state', () => {
  const options = [{ id: null, label: 'CLI (default)' }, { id: 'agy', label: 'Antigravity' }, { id: 'opencode', label: 'OpenCode' }, { id: 'grok', label: 'Grok CLI' }];

  it('hides disabled CLI providers but keeps the current choice', () => {
    const catalog = [{ id: 'agy', available: true, enabled: false }, { id: 'opencode', available: true, enabled: true }, { id: 'grok', available: true, enabled: false }];
    expect(filterReadyAiOptions(options, catalog, 'grok').map(option => option.id)).toEqual([null, 'opencode', 'grok']);
  });

  it('adds enabled, installed custom CLIs from the catalog', () => {
    const catalog = [
      { id: 'cursor-agent', label: 'Cursor Agent', custom: true, enabled: true, available: true, launchCommand: 'cursor-agent' },
      { id: 'broken', label: 'Broken', custom: true, enabled: true, available: false },
      { id: 'off', label: 'Off', custom: true, enabled: false, available: true },
    ];
    expect(filterReadyAiOptions(options, catalog, null).map(option => option.id)).toEqual([null, 'agy', 'opencode', 'grok', 'cursor-agent']);
  });
});

describe('Antigravity, OpenCode and Grok CLI providers', () => {
  it('are known providers with launch commands', () => {
    expect(['agy', 'opencode', 'grok'].map(id => [getAiProvider(id).label, getAiProvider(id).launchCommand])).toEqual([
      ['Antigravity', 'agy'], ['OpenCode', 'opencode'], ['Grok CLI', 'grok'],
    ]);
    expect(COMMON_LAUNCH_PREFIXES).toEqual(expect.arrayContaining(['agy', 'opencode', 'grok']));
  });

  it('build native terminal launch commands', () => {
    expect(['agy', 'opencode', 'grok'].map(agent => buildAgentLaunchCommand({ agent }))).toEqual(['agy', 'opencode', 'grok']);
    expect(buildAgentLaunchCommand({ agent: 'opencode', model: 'x-model', launchCommand: '/opt/bin/opencode' })).toBe("/opt/bin/opencode --model 'x-model'");
  });

  it('keep xAI API provider and OpenCode Zen distinct from the CLIs', () => {
    expect(getAiProvider('xai').label).toBe('xAI / Grok');
    expect(getAiProvider('opencode-zen').label).toBe('OpenCode Zen');
  });
});

describe('launchArgs and custom CLIs', () => {
  it('splits launch args from strings or arrays', () => {
    expect(normalizeLaunchArgs('--yolo --name "two words" \'x y\'')).toEqual(['--yolo', '--name', 'two words', 'x y']);
    expect(normalizeLaunchArgs([' --a ', '', '--b'])).toEqual(['--a', '--b']);
    expect(normalizeLaunchArgs(undefined)).toEqual([]);
  });

  it('appends quoted launch args for native and custom agents', () => {
    expect(buildAgentLaunchCommand({ agent: 'gemini', launchCommand: '/opt/bin/gemini', launchArgs: ['--yolo'] })).toBe("/opt/bin/gemini '--yolo'");
    expect(buildAgentLaunchCommand({ agent: 'cursor-agent', custom: true, launchCommand: 'cursor-agent', launchArgs: ['--force', 'two words'] }))
      .toBe("cursor-agent '--force' 'two words'");
  });

  it('rejects unknown agents that are not custom CLIs', () => {
    expect(() => buildAgentLaunchCommand({ agent: 'cursor-agent', launchCommand: 'cursor-agent' })).toThrow(/Invalid native agent/);
  });
});

describe('buildProviderTerminalCommand', () => {
  const provider = { command: 'agy', launchCommand: '/opt/bin/agy', launchArgs: ['--flag', 'two words'], loginCommand: 'agy auth login' };

  it('uses the login command for sign in, falling back to the command', () => {
    expect(buildProviderTerminalCommand(provider, 'login')).toBe('agy auth login');
    expect(buildProviderTerminalCommand({ command: 'grok' }, 'login')).toBe('grok');
  });

  it('runs the launch command with launch args, quoting only unsafe ones', () => {
    expect(buildProviderTerminalCommand(provider, 'run')).toBe("/opt/bin/agy --flag 'two words'");
    expect(buildProviderTerminalCommand({ command: '/usr/local/bin/my-cli' }, 'run')).toBe('/usr/local/bin/my-cli');
  });

  it('returns an empty command when nothing is configured', () => {
    expect(buildProviderTerminalCommand({}, 'run')).toBe('');
  });
});

describe('terminal agent discovery', () => {
  it('offers enabled terminal presets only on hosts that advertise them', () => {
    const ids = ['copilot-cli', 'kiro-cli', 'pi-cli'];
    const catalog = [
      { id: 'copilot-cli', enabled: false, available: true },
      { id: 'kiro-cli', enabled: true, available: false },
      { id: 'pi-cli', enabled: true, available: true },
    ];
    const ready = entries => filterReadyAiOptions(NEW_TAB_AI_OPTIONS, entries, null)
      .filter(option => ids.includes(option.id)).map(option => [option.id, option.label, option.command]);
    expect(ready(catalog)).toEqual([['pi-cli', 'Pi', 'pi']]);
    expect(ready([])).toEqual([]);
  });

  it('keeps the custom name and launch command when a preset id was already in use', () => {
    const existing = { id: 'pi-cli', enabled: true, available: true, custom: true, label: 'My Pi', launchCommand: 'custom-pi' };
    const matches = filterReadyAiOptions(NEW_TAB_AI_OPTIONS, [existing], null).filter(option => option.id === existing.id);
    expect(matches).toEqual([expect.objectContaining({ label: 'My Pi', title: 'My Pi', command: 'custom-pi' })]);
  });

  it('restores terminal agent identifiers without treating ordinary words as Pi sessions', () => {
    expect(['copilot-cli', 'kiro-cli', 'pi-cli'].map(aiType => inferSessionAiType({ thread: { aiType } })))
      .toEqual(['copilot-cli', 'kiro-cli', 'pi-cli']);
    expect(inferSessionAiType({ title: 'GitHub Copilot CLI' })).toBe('copilot-cli');
    expect(inferSessionAiType({ title: 'Fix the pipeline' })).toBeNull();
  });
});

it('provides interactive subscription commands for Copilot CLI terminal sessions', () => {
  const provider = inferSessionAiType({ title: 'GitHub Copilot CLI' });
  const commands = getAiComposerSlashCommands(provider).map(entry => entry.cmd);
  expect(commands).toEqual(['/model', '/usage', '/user show', '/user switch', '/resume', '/login']);
  expect(commands.map(command => rewriteTerminalAgentInput(command + '\n'))).toEqual(commands.map(command => command + '\n'));
  expect(buildProviderTerminalCommand({ command: 'copilot', launchArgs: ['--model=example-model.2'] })).toBe('copilot --model=example-model.2');
});
