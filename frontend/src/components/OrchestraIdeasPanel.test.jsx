import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';
import { OrchestraIdeasPanel } from './OrchestraIdeasPanel';
import { OrchestraIdeasButton } from './OrchestraIdeasButton';

function makeIdeas(overrides = {}) {
  return {
    thoughts: [
      { id: 't1', text: 'Keep send button above phone keyboard', createdAt: '2026-11-23T10:00:00Z', used: false },
    ],
    tasks: [
      {
        id: 'k1',
        title: 'Pin mobile composer',
        brief: 'Use visual viewport offset on iOS and Android.',
        size: 's',
        from: ['t1'],
        selected: true,
      },
      {
        id: 'k2',
        title: 'Daily summary of finished work',
        brief: '',
        size: 'm',
        from: ['t1'],
        selected: false,
        ask: { question: 'Where should it go?', options: ['Morning message', 'Skip it'] },
      },
    ],
    loading: false,
    error: '',
    activeCount: 3,
    unusedCount: 1,
    modelOptions: [
      { key: 'claude::opus', provider: 'claude', model: 'opus', label: 'Claude Opus', badge: 'This thread' },
      { key: 'codex::gpt-5.4', provider: 'codex', model: 'gpt-5.4', label: 'GPT-5.4', badge: 'Codex' },
    ],
    selectedModel: { key: 'claude::opus', provider: 'claude', model: 'opus', label: 'Claude Opus', badge: 'This thread' },
    setSelectedModelKey: vi.fn(),
    breakingDown: false,
    breakingCount: 0,
    breakdownError: '',
    addThought: vi.fn(() => true),
    deleteThought: vi.fn(),
    toggleTask: vi.fn(),
    toggleAllReady: vi.fn(),
    clearTaskSelection: vi.fn(),
    renameTask: vi.fn(),
    discardTask: vi.fn(),
    answerTask: vi.fn(),
    markPlanned: vi.fn(),
    breakDownThoughts: vi.fn(async () => true),
    stopBreakdown: vi.fn(),
    ...overrides,
  };
}

describe('OrchestraIdeasPanel', () => {
  it('adds thoughts on Enter and triggers breakdown with the selected model', async () => {
    const ideas = makeIdeas();
    render(
      <OrchestraIdeasPanel
        open
        workspacePath="/repo/terminal-v4"
        ideas={ideas}
        onPlanTasks={vi.fn()}
        onClose={vi.fn()}
      />
    );

    const textarea = screen.getByLabelText('Jot a thought');
    fireEvent.change(textarea, { target: { value: 'Larger diff font' } });
    fireEvent.keyDown(textarea, { key: 'Enter' });
    expect(ideas.addThought).toHaveBeenCalledWith('Larger diff font');

    fireEvent.click(screen.getByRole('button', { name: /With Claude Opus/i }));
    fireEvent.click(screen.getByRole('menuitemradio', { name: /GPT-5\.4/i }));
    expect(ideas.setSelectedModelKey).toHaveBeenCalledWith('codex::gpt-5.4');

    fireEvent.click(screen.getByRole('button', { name: /Break into tasks · 1/i }));
    await waitFor(() => expect(ideas.breakDownThoughts).toHaveBeenCalledTimes(1));
  });

  it('answers clarifying questions, edits task titles, and sends selected tasks to Orchestra', async () => {
    const ideas = makeIdeas();
    const onPlanTasks = vi.fn(async () => {});
    render(
      <OrchestraIdeasPanel
        open
        workspacePath="/repo/terminal-v4"
        ideas={ideas}
        onPlanTasks={onPlanTasks}
        onClose={vi.fn()}
      />
    );

    fireEvent.click(screen.getByRole('tab', { name: /Potential tasks/i }));
    expect(screen.getByText('Needs a quick answer')).toBeInTheDocument();
    expect(screen.getByText('Ready · 1')).toBeInTheDocument();

    fireEvent.click(screen.getByRole('button', { name: 'Morning message' }));
    expect(ideas.answerTask).toHaveBeenCalledWith('k2', 'Morning message');

    fireEvent.click(screen.getByRole('button', { name: 'Rename Pin mobile composer' }));
    const edit = screen.getByLabelText('Task title');
    fireEvent.change(edit, { target: { value: 'Keep mobile composer above keyboard' } });
    fireEvent.keyDown(edit, { key: 'Enter' });
    expect(ideas.renameTask).toHaveBeenCalledWith('k1', 'Keep mobile composer above keyboard');

    fireEvent.click(screen.getByRole('button', { name: 'Plan 1 selected' }));
    await waitFor(() => expect(onPlanTasks).toHaveBeenCalledWith(
      'Plan this idea:\n• Pin mobile composer — Use visual viewport offset on iOS and Android.'
    ));
    expect(ideas.markPlanned).toHaveBeenCalledWith(['k1']);
  });

  it('outside Orchestra, adds the plan request to the composer and says so', async () => {
    const ideas = makeIdeas();
    const onPlanTasks = vi.fn();
    const panel = nextIdeas => <OrchestraIdeasPanel open variant="overlay" planTarget="composer" workspacePath="/repo/terminal-v4" ideas={nextIdeas} onPlanTasks={onPlanTasks} onClose={vi.fn()} />;
    const view = render(panel(ideas));
    expect(screen.getByRole('complementary', { name: 'Project ideas' })).toHaveClass('orc-ideas-panel', 'is-overlay');
    fireEvent.click(screen.getByRole('tab', { name: /Potential tasks/i }));
    fireEvent.click(screen.getByRole('button', { name: 'Add 1 to composer' }));
    await waitFor(() => expect(ideas.markPlanned).toHaveBeenCalledWith(['k1']));
    view.rerender(panel({ ...ideas, tasks: [] }));
    expect([onPlanTasks.mock.calls, screen.getAllByText('Added to the composer. Review the plan request and send it when ready.').length > 0])
      .toEqual([[['Plan this idea:\n• Pin mobile composer — Use visual viewport offset on iOS and Android.']], true]);
  });

  it('shows a recovery notice that can be dismissed', () => {
    const ideas = makeIdeas({ notice: 'Saved ideas could not be read.', dismissNotice: vi.fn() });
    render(<OrchestraIdeasPanel open workspacePath="/repo/terminal-v4" ideas={ideas} onPlanTasks={vi.fn()} onClose={vi.fn()} />);

    expect(screen.getByText('Saved ideas could not be read.')).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Dismiss notice' }));
    expect(ideas.dismissNotice).toHaveBeenCalledTimes(1);
  });

  it('renders the Ideas toggle button with badge count', () => {
    const onClick = vi.fn();
    render(<OrchestraIdeasButton count={4} open={false} onClick={onClick} />);
    const btn = screen.getByRole('button', { name: 'Ideas (4)' });
    expect(btn).toHaveAttribute('aria-pressed', 'false');
    fireEvent.click(btn);
    expect(onClick).toHaveBeenCalledTimes(1);
  });
});
