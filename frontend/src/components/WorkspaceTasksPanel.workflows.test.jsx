import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { WorkspaceTasksPanel } from './WorkspaceTasksPanel';
import { apiFetch } from '../utils/api';
import { setActiveEnvironment, setEnvironmentIdentity } from '../utils/remoteEnvironments';

vi.mock('../utils/api', () => ({ apiFetch: vi.fn() }));

const workspacePath = '/projects/lantern';
const title = 'Ship review';
const review = 'Review recent changes. Summarize what still needs testing.';
const change = (label, value) => fireEvent.change(screen.getByLabelText(label), { target: { value } });
const click = name => fireEvent.click(screen.getByRole('button', { name }));
const writes = () => apiFetch.mock.calls.filter(([, options]) => options?.method === 'POST');
const panel = <WorkspaceTasksPanel workspacePath={workspacePath} currentSessionId="lead" />;
const ready = () => screen.findByText('No tasks yet.');

function saveReview() {
  change('Task agent', 'codex');
  change('Model (optional)', 'test-model');
  change('Task prompt', review);
  fireEvent.click(screen.getByText('Save as workflow'));
  change('Workflow name', title);
  click('Save workflow');
}

describe('Workspace task workflows', () => {
  it('explains how to enable saving when a workflow has no task prompt', async () => {
    render(panel);
    await ready();
    fireEvent.click(screen.getByText('Save as workflow'));
    change('Workflow name', title);
    expect(screen.getByText('Enter a task prompt above to save this workflow.')).toBeVisible();
    change('Task prompt', review);
    expect(screen.queryByText('Enter a task prompt above to save this workflow.')).toBeNull();
  });

  beforeEach(() => {
    setEnvironmentIdentity('owner');
    apiFetch.mockReset().mockImplementation(async url => ({
      ok: true, json: async () => url === '/api/agent/catalog'
        ? { agents: ['claude', 'codex'].map(id => ({ id, label: id, available: true, capabilities: { durableTasks: true } })) }
        : { tasks: [], schedules: [] },
    }));
  });
  afterEach(() => {
    setEnvironmentIdentity(null);
    localStorage.clear();
    vi.restoreAllMocks();
  });

  it('saves and edits a reusable draft, then queues the reloaded version only on request', async () => {
    const first = render(panel);
    await ready();
    saveReview();
    const revised = review + ' Include any regressions.';
    change('Task prompt', revised);
    click('Update workflow');
    first.unmount();

    render(panel);
    await ready();
    change('Workflow', screen.getByRole('option', { name: title }).value);
    click('Load workflow');
    expect(screen.getByLabelText('Task prompt')).toHaveValue(revised);
    expect(writes()).toEqual([]);
    click('Queue task');
    await waitFor(() => expect(writes()).toEqual([['/api/workspace/tasks', { method: 'POST', body: {
      workspacePath, provider: 'codex', model: 'test-model', prompt: revised, parentSessionId: 'lead', parentTaskId: null,
    } }]]));
    await waitFor(() => expect(screen.getByLabelText('Task prompt')).toHaveValue(''));
    expect(screen.getByRole('option', { name: title })).toBeInTheDocument();
  });

  it('previews an example before scheduling, without retaining delivery or activation consent', async () => {
    render(panel);
    await ready();
    fireEvent.click(screen.getByLabelText('Enable this schedule'));
    fireEvent.click(screen.getByLabelText('Send each result to my paired Telegram chat'));
    const example = screen.getByRole('option', { name: 'Daily project check' });
    change('Workflow', example.value);
    click('Load workflow');
    const prompt = screen.getByLabelText('Task prompt').value;
    expect(prompt).toMatch(/tests/i);
    expect(screen.getByLabelText('Schedule name')).toHaveValue('Daily project check');
    expect(writes()).toEqual([]);
    change('Repeat every', '86400');
    click('Create schedule');
    await waitFor(() => expect(writes()).toEqual([['/api/workspace/schedules', { method: 'POST', body: {
      workspacePath, provider: 'claude', model: null, prompt, parentSessionId: 'lead', parentTaskId: null,
      name: 'Daily project check', intervalSeconds: 86400, enabled: false,
    } }]]));
  });

  it('isolates templates and the loaded prompt across projects, hosts and accounts', async () => {
    const view = render(panel);
    await ready();
    saveReview();
    const isolated = () => {
      expect(screen.queryByRole('option', { name: title })).toBeNull();
      expect(screen.getByLabelText('Task prompt')).toHaveValue('');
    };
    view.rerender(<WorkspaceTasksPanel workspacePath="/projects/other" />);
    await ready();
    isolated();
    view.rerender(panel);
    await ready();
    expect(screen.getByRole('option', { name: title })).toBeInTheDocument();
    act(() => setActiveEnvironment({ id: 'paired' }));
    await ready();
    isolated();
    act(() => setEnvironmentIdentity('different-owner'));
    await ready();
    isolated();
  });

  it('keeps saved workflows available after loading, copying and removing a different version', async () => {
    render(panel);
    await ready();
    saveReview();
    const copy = 'Other review';
    change('Workflow name', copy);
    click('Save a copy');
    expect(screen.getByLabelText('Schedule name')).toHaveValue(copy);
    const confirm = vi.spyOn(window, 'confirm').mockReturnValueOnce(false).mockReturnValueOnce(true);
    click('Remove “' + copy + '”');
    expect(screen.getByRole('option', { name: copy })).toBeInTheDocument();
    click('Remove “' + copy + '”');
    expect(confirm).toHaveBeenCalledTimes(2);
    expect(screen.queryByRole('option', { name: copy })).toBeNull();
    expect(screen.getByRole('option', { name: title })).toBeInTheDocument();
    expect(screen.getByLabelText('Task prompt')).toHaveValue(review);
    expect(writes()).toEqual([]);
  });

  it('keeps the unsaved prompt when replacing a draft is cancelled', async () => {
    render(panel);
    await ready();
    change('Task prompt', review);
    change('Workflow', screen.getByRole('option', { name: 'Storage review' }).value);
    vi.spyOn(window, 'confirm').mockReturnValue(false);
    click('Load workflow');
    expect(screen.getByLabelText('Task prompt')).toHaveValue(review);
    expect(writes()).toEqual([]);
  });

  it('keeps a workflow editable without silently running it on a substitute provider', async () => {
    const first = render(panel);
    await ready();
    saveReview();
    first.unmount();
    apiFetch.mockImplementation(async url => ({
      ok: true, json: async () => url === '/api/agent/catalog'
        ? { agents: [{ id: 'claude', label: 'Claude', available: true, capabilities: { durableTasks: true } }] }
        : { tasks: [], schedules: [] },
    }));
    render(panel);
    await ready();
    change('Workflow', screen.getByRole('option', { name: title }).value);
    click('Load workflow');
    expect(screen.getByLabelText('Task prompt')).toHaveValue(review);
    expect(screen.getByLabelText('Task agent')).toHaveValue('codex');
    expect(screen.getByRole('button', { name: 'Queue task' })).toBeDisabled();
    expect(screen.getByRole('button', { name: 'Create schedule' })).toBeDisabled();
    change('Task agent', 'claude');
    expect(screen.getByRole('button', { name: 'Queue task' })).toBeEnabled();
    expect(writes()).toEqual([]);
  });

  it('avoids overwriting a newer library from another tab', async () => {
    render(panel);
    await ready();
    saveReview();
    const key = Object.keys(localStorage).find(item => item.includes('taskWorkflows'));
    localStorage.setItem(key, '[]');
    change('Task prompt', 'Different draft');
    click('Update workflow');
    expect(screen.getByRole('alert')).toHaveTextContent('another tab');
    expect(localStorage.getItem(key)).toBe('[]');
    expect(screen.getByLabelText('Task prompt')).toHaveValue('Different draft');
  });

  it('preserves a draft if local storage cannot save a workflow', async () => {
    render(panel);
    await ready();
    vi.spyOn(Storage.prototype, 'setItem').mockImplementation(() => { throw new Error('quota'); });
    saveReview();
    expect(screen.getByRole('alert')).toHaveTextContent(/could not save/i);
    expect(screen.getByLabelText('Task prompt')).toHaveValue(review);
    expect(screen.queryByRole('option', { name: title })).toBeNull();
    expect(writes()).toEqual([]);
  });
});
