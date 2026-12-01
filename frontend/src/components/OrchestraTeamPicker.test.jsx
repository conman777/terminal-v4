import { fireEvent, render, screen, within } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';
import { OrchestraTeamPicker, teamModelOptions } from './OrchestraTeamPicker';

const agents = [
  { id: 'codex', label: 'Codex', runtime: 'codex', available: true, capabilities: { structured: true }, models: [{ id: 'gpt-6-astra', label: 'gpt-6-astra' }] },
  { id: 'claude', label: 'Claude Code', runtime: 'claude', available: true, capabilities: { structured: true },
    models: [{ id: 'opus', label: 'Opus 5.5' }, { id: 'sonnet', label: 'Sonnet 5.5' }, { id: 'old', label: 'Old', available: false }] },
  { id: 'gemini', label: 'Gemini', runtime: 'gemini', available: false, models: [{ id: 'g', label: 'G' }] },
];

describe('teamModelOptions', () => {
  it('lists every available conversation agent and model', () => {
    expect(teamModelOptions(agents).map(option => option.label)).toEqual(['Codex · gpt-6-astra', 'Claude Code · Opus 5.5', 'Claude Code · Sonnet 5.5']);
  });
});

describe('OrchestraTeamPicker', () => {
  it('adds and removes builders and picks a reviewer', () => {
    const onChange = vi.fn();
    const view = render(<OrchestraTeamPicker agents={agents} members={[]} onChange={onChange} />);
    fireEvent.click(screen.getByRole('button', { name: 'Add a builder' }));
    fireEvent.click(screen.getByRole('menuitemradio', { name: /Codex · gpt-6-astra/ }));
    const builder = { role: 'builder', agentId: 'codex', model: 'gpt-6-astra', label: 'Codex · gpt-6-astra' };
    expect(onChange).toHaveBeenLastCalledWith([builder]);

    view.rerender(<OrchestraTeamPicker agents={agents} members={[builder]} onChange={onChange} />);
    fireEvent.click(screen.getByRole('button', { name: 'Reviewer' }));
    fireEvent.click(screen.getByRole('menuitemradio', { name: /Claude Code · Sonnet 5.5/ }));
    const reviewer = { role: 'reviewer', agentId: 'claude', model: 'sonnet', label: 'Claude Code · Sonnet 5.5' };
    expect(onChange).toHaveBeenLastCalledWith([builder, reviewer]);

    view.rerender(<OrchestraTeamPicker agents={agents} members={[builder, reviewer]} onChange={onChange} />);
    const team = screen.getByRole('group', { name: 'Orchestra team' });
    expect(within(team).getAllByRole('listitem').map(item => item.textContent.replace('×', ''))).toEqual(['Codex · gpt-6-astra']);
    fireEvent.click(screen.getByRole('button', { name: 'Remove Codex · gpt-6-astra' }));
    expect(onChange).toHaveBeenLastCalledWith([reviewer]);
  });

  it('explains what an empty team does', () => {
    render(<OrchestraTeamPicker agents={agents} members={[]} onChange={() => {}} />);
    expect(screen.getByText('No builders: the lead does the work itself')).toBeInTheDocument();
  });

  it('offers new builders up to eight and then stops', () => {
    const builder = index => ({ role: 'builder', agentId: 'codex', model: 'gpt-6-astra', label: `Builder ${index}` });
    const view = render(<OrchestraTeamPicker agents={agents} members={Array.from({ length: 7 }, (_, index) => builder(index + 1))} onChange={() => {}} />);
    const seventh = screen.queryByRole('button', { name: 'Add a builder' });
    view.rerender(<OrchestraTeamPicker agents={agents} members={Array.from({ length: 8 }, (_, index) => builder(index + 1))} onChange={() => {}} />);
    expect([Boolean(seventh), screen.queryByRole('button', { name: 'Add a builder' })]).toEqual([true, null]);
  });
});
