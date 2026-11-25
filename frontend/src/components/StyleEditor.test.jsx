import { render, screen } from '@testing-library/react';
import { describe, expect, it } from 'vitest';
import { StyleEditor } from './StyleEditor';

const element = { elementId: 'el-1', tagName: 'div', styles: {} };

describe('StyleEditor', () => {
  it('renders after an element is selected following an empty selection', () => {
    const view = render(<StyleEditor element={null} />);
    expect(() => view.rerender(<StyleEditor element={element} />)).not.toThrow();
    expect(screen.getByRole('button', { name: 'Layout' })).toBeTruthy();
  });
});
