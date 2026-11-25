import { fireEvent, render, screen } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { DiffView } from './DiffView';

const patch = '@@ -1,2 +1,2 @@\n keep\n-old\n+new\n';
beforeEach(() => localStorage.clear());

describe('DiffView', () => {
  it('switches between stacked and side-by-side layouts', () => {
    const view = render(<DiffView patch={patch} file="app.js" />);
    const stacked = view.container.querySelectorAll('tbody tr').length;
    fireEvent.click(screen.getByRole('button', { name: 'Side by side' }));
    expect([stacked, view.container.querySelectorAll('tbody tr').length, view.container.querySelector('.diff-view-split') !== null]).toEqual([4, 3, true]);
  });

  it('turns a comment on a line into a note for the agent', () => {
    const onComment = vi.fn();
    render(<DiffView patch={patch} file="app.js" onComment={onComment} />);
    fireEvent.click(screen.getByRole('button', { name: 'Comment on line 2 of app.js' }));
    fireEvent.change(screen.getByRole('textbox', { name: 'Comment' }), { target: { value: 'Name this better' } });
    fireEvent.click(screen.getByRole('button', { name: 'Add to message' }));
    expect(onComment.mock.calls).toEqual([['In app.js line 2 (`new`): Name this better']]);
  });

  it('highlights code by the file type and leaves unknown types plain', () => {
    const code = '@@ -1 +1 @@\n-const a = 1;\n+const a = 2; // two\n';
    const known = render(<DiffView patch={code} file="src/app.js" />);
    const classes = [...known.container.querySelectorAll('.diff-added [class^="syntax-"]')].map(node => [node.className, node.textContent]);
    known.unmount();
    const plain = render(<DiffView patch={code} file="notes.unknown" />);
    expect([classes, plain.container.querySelectorAll('[class^="syntax-"]').length, plain.container.querySelector('.diff-added').textContent]).toEqual([
      [['syntax-keyword', 'const'], ['syntax-number', '2'], ['syntax-comment', '// two']], 0, 'const a = 2; // two',
    ]);
  });

  it('says when the patch was cut short and can follow a layout chosen elsewhere', () => {
    const onLayoutChange = vi.fn();
    const view = render(<DiffView patch={patch} file="app.js" truncated layout="split" onLayoutChange={onLayoutChange} />);
    fireEvent.click(screen.getByRole('button', { name: 'Stacked' }));
    expect([screen.getByRole('note').textContent, view.container.querySelector('.diff-view-split') !== null, onLayoutChange.mock.calls]).toEqual([
      'This diff is too large to show in full; only the start is shown.', true, [['stacked']],
    ]);
  });
});
