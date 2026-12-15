import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createRef } from 'react';
import { act, fireEvent, render, screen } from '@testing-library/react';
import { WorkspacePanel } from './WorkspacePanel';

beforeEach(() => {
  localStorage.clear();
  vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockReturnValue({ width: 1200 });
  vi.spyOn(HTMLElement.prototype, 'getClientRects').mockReturnValue([{ width: 10, height: 10 }]);
});
afterEach(() => vi.restoreAllMocks());

describe('WorkspacePanel', () => {
  it('remembers a keyboard-resized navigation width and clamps its extremes', () => {
    const view = render(<WorkspacePanel kind="navigation">Threads</WorkspacePanel>);
    const separator = screen.getByRole('separator', { name: 'Resize navigation' });
    expect(separator).toHaveAttribute('aria-valuenow', '304');
    fireEvent.keyDown(separator, { key: 'ArrowRight' });
    expect(separator).toHaveAttribute('aria-valuenow', '328');
    view.unmount();
    render(<WorkspacePanel kind="navigation">Threads</WorkspacePanel>);
    const restored = screen.getByRole('separator', { name: 'Resize navigation' });
    expect(restored).toHaveAttribute('aria-valuenow', '328');
    fireEvent.keyDown(restored, { key: 'End' });
    expect(restored).toHaveAttribute('aria-valuenow', '560');
    fireEvent.keyDown(restored, { key: 'Home' });
    expect(restored).toHaveAttribute('aria-valuenow', '264');
  });

  describe('closing navigation onto its rail', () => {
    const NARROWEST = 264;
    const RAIL = 40;
    const OPEN = 304;
    const dragEdge = (from, to) => {
      const separator = screen.getByRole('separator', { name: 'Resize navigation' });
      fireEvent.pointerDown(separator, { clientX: from, button: 0 });
      fireEvent.pointerMove(document, { clientX: (from + to) / 2 });
      fireEvent.pointerMove(document, { clientX: to });
      fireEvent.pointerUp(document, { clientX: to });
      return separator;
    };

    it('keeps the narrowest layout and reports how far it has slid under the rail, then closes when let go past halfway', async () => {
      const toggle = vi.fn();
      const morph = vi.fn();
      const { container } = render(<WorkspacePanel kind="navigation" onToggleCollapsed={toggle} onMorphChange={morph}>Threads</WorkspacePanel>);
      const separator = screen.getByRole('separator', { name: 'Resize navigation' });
      fireEvent.pointerDown(separator, { clientX: OPEN, button: 0 });
      fireEvent.pointerMove(document, { clientX: 150 });
      const panel = container.querySelector('.workspace-panel');
      expect([panel.className, panel.style.getPropertyValue('--workspace-panel-width'), panel.style.getPropertyValue('--workspace-panel-full'), panel.style.getPropertyValue('--workspace-panel-closedness')])
        .toEqual(['workspace-panel workspace-panel-navigation is-morphing', '150px', `${NARROWEST}px`, String((NARROWEST - 150) / (NARROWEST - RAIL))]);
      fireEvent.pointerUp(document, { clientX: 150 });
      await vi.waitFor(() => expect(toggle).toHaveBeenCalledOnce());
      expect([morph.mock.calls, localStorage.getItem('terminal-workspace-navigation-width')]).toEqual([[[true], [false]], String(OPEN)]);
    });

    it('springs back to its narrowest width when let go before halfway', async () => {
      const toggle = vi.fn();
      render(<WorkspacePanel kind="navigation" onToggleCollapsed={toggle}>Threads</WorkspacePanel>);
      const separator = dragEdge(OPEN, 200);
      await vi.waitFor(() => expect(separator).toHaveAttribute('aria-valuenow', String(NARROWEST)));
      expect(toggle).not.toHaveBeenCalled();
    });

    it('opens from the rail, keeping the contents mounted while dragging', () => {
      const toggle = vi.fn();
      const morph = vi.fn();
      render(<WorkspacePanel kind="navigation" collapsed onToggleCollapsed={toggle} onMorphChange={morph}>Threads</WorkspacePanel>);
      const separator = screen.getByRole('separator', { name: 'Resize navigation' });
      fireEvent.pointerDown(separator, { clientX: RAIL, button: 0 });
      fireEvent.pointerMove(document, { clientX: 320 });
      expect([morph.mock.calls, toggle.mock.calls.length]).toEqual([[[true]], 0]);
      fireEvent.pointerUp(document, { clientX: 320 });
      expect([morph.mock.calls, toggle.mock.calls.length, localStorage.getItem('terminal-workspace-navigation-width')]).toEqual([[[true], [false]], 1, '320']);
    });

    it('stays on the rail when an opening drag is let go early', async () => {
      const toggle = vi.fn();
      const morph = vi.fn();
      render(<WorkspacePanel kind="navigation" collapsed onToggleCollapsed={toggle} onMorphChange={morph}>Threads</WorkspacePanel>);
      dragEdge(RAIL, 100);
      await vi.waitFor(() => expect(morph.mock.calls).toEqual([[true], [false]]));
      expect(toggle).not.toHaveBeenCalled();
    });

    it('glides open and shut when toggled, passing through the in-between widths', async () => {
      const toggle = vi.fn();
      const morph = vi.fn();
      const panelRef = createRef();
      const { container } = render(<WorkspacePanel ref={panelRef} kind="navigation" onToggleCollapsed={toggle} onMorphChange={morph}>Threads</WorkspacePanel>);
      const widths = new Set();
      const observer = new MutationObserver(() => widths.add(container.querySelector('.workspace-panel').style.getPropertyValue('--workspace-panel-width')));
      observer.observe(container, { attributes: true, subtree: true, attributeFilter: ['style'] });
      let started;
      act(() => { started = panelRef.current.toggleCollapsed(); });
      await vi.waitFor(() => expect(toggle).toHaveBeenCalledOnce());
      observer.disconnect();
      const between = [...widths].map(parseFloat).filter(value => value > RAIL && value < OPEN);
      expect([started, morph.mock.calls, between.length > 2]).toEqual([true, [[true], [false]], true]);
    });

    it('stops reporting a morph when it goes away mid-glide', () => {
      const toggle = vi.fn();
      const morph = vi.fn();
      const panelRef = createRef();
      const view = render(<WorkspacePanel ref={panelRef} kind="navigation" onToggleCollapsed={toggle} onMorphChange={morph}>Threads</WorkspacePanel>);
      act(() => { panelRef.current.toggleCollapsed(); });
      view.unmount();
      expect([morph.mock.calls, toggle.mock.calls]).toEqual([[[true], [false]], []]);
    });

    it('opens from the rail with the keyboard and closes from the narrowest width', async () => {
      const toggle = vi.fn();
      const view = render(<WorkspacePanel kind="navigation" collapsed onToggleCollapsed={toggle}>Threads</WorkspacePanel>);
      fireEvent.keyDown(screen.getByRole('separator'), { key: 'ArrowRight' });
      await vi.waitFor(() => expect(toggle).toHaveBeenCalledTimes(1));
      view.rerender(<WorkspacePanel kind="navigation" onToggleCollapsed={toggle}>Threads</WorkspacePanel>);
      fireEvent.keyDown(screen.getByRole('separator'), { key: 'Home' });
      fireEvent.keyDown(screen.getByRole('separator'), { key: 'ArrowLeft' });
      await vi.waitFor(() => expect(toggle).toHaveBeenCalledTimes(2));
    });

    it('keeps a fixed minimum when navigation cannot close', () => {
      const { container } = render(<WorkspacePanel kind="navigation">Threads</WorkspacePanel>);
      const separator = dragEdge(OPEN, 60);
      expect([separator.getAttribute('aria-valuenow'), container.querySelector('.is-morphing')]).toEqual([String(NARROWEST), null]);
    });

    it('lets the caller toggle directly when there is no rail to glide to', () => {
      const panelRef = createRef();
      render(<WorkspacePanel ref={panelRef} kind="navigation">Threads</WorkspacePanel>);
      expect(panelRef.current.toggleCollapsed()).toBe(false);
    });
  });

  it('resizes the browser in the opposite direction and preserves its contents when expanded', () => {
    const view = render(<WorkspacePanel kind="tools"><input aria-label="Retained draft" defaultValue="saved" /></WorkspacePanel>);
    const input = screen.getByLabelText('Retained draft');
    const separator = screen.getByRole('separator', { name: 'Resize browser panel' });
    fireEvent.keyDown(separator, { key: 'ArrowLeft' });
    expect(separator).toHaveAttribute('aria-valuenow', '564');
    view.rerender(<WorkspacePanel kind="tools" expanded><input aria-label="Retained draft" defaultValue="saved" /></WorkspacePanel>);
    expect(screen.queryByRole('separator')).not.toBeInTheDocument();
    expect(screen.getByLabelText('Retained draft')).toBe(input);
    expect(input).toHaveValue('saved');
  });

  it('restores valid wide-screen preferences rather than discarding them', () => {
    vi.mocked(HTMLElement.prototype.getBoundingClientRect).mockReturnValue({ width: 2560 });
    const view = render(<WorkspacePanel kind="navigation">Threads</WorkspacePanel>);
    fireEvent.keyDown(screen.getByRole('separator'), { key: 'End' });
    expect(screen.getByRole('separator')).toHaveAttribute('aria-valuenow', '1792');
    view.unmount();
    render(<WorkspacePanel kind="navigation">Threads</WorkspacePanel>);
    expect(screen.getByRole('separator')).toHaveAttribute('aria-valuenow', '1792');
  });

  it('reserves room for both chat and an inline browser when navigation is resized', () => {
    vi.mocked(HTMLElement.prototype.getBoundingClientRect).mockReturnValue({ width: 1024 });
    render(<WorkspacePanel kind="navigation" reserveSpace={720}>Threads</WorkspacePanel>);
    fireEvent.keyDown(screen.getByRole('separator'), { key: 'End' });
    expect(screen.getByRole('separator')).toHaveAttribute('aria-valuenow', '304');
  });

  it('focuses a lazy sheet fallback and transfers focus when its controls load', async () => {
    const view = render(<WorkspacePanel kind="tools" forceSheet>Loading browser…</WorkspacePanel>);
    expect(screen.getByRole('dialog')).toHaveFocus();
    view.rerender(<WorkspacePanel kind="tools" forceSheet><button>Close browser</button></WorkspacePanel>);
    await vi.waitFor(() => expect(screen.getByRole('button', { name: 'Close browser', exact: true })).toHaveFocus());
  });

  it('uses a dismissible keyboard-accessible tool sheet without unmounting the conversation', () => {
    const close = vi.fn();
    render(<><div data-testid="conversation"><input aria-label="Chat draft" defaultValue="keep" /></div><WorkspacePanel kind="tools" forceSheet onClose={close}><button>Browser action</button></WorkspacePanel></>);
    const dialog = screen.getByRole('dialog', { name: 'Browser panel' });
    expect(dialog).toHaveAttribute('aria-modal', 'true');
    expect(screen.getByTestId('conversation')).toHaveAttribute('inert');
    expect(screen.getByLabelText('Chat draft')).toHaveValue('keep');
    fireEvent.keyDown(dialog, { key: 'Escape' });
    expect(close).toHaveBeenCalledOnce();
  });

  it('suspends sheet focus and background blocking while covered, then restores them with the same browser nodes', () => {
    const close = vi.fn();
    const content = covered => <>
      <nav aria-label="Workspace navigation"><button>Settings</button></nav>
      <WorkspacePanel kind="tools" forceSheet covered={covered} onClose={close}><input aria-label="Browser address" defaultValue="https://synthetic.invalid" /></WorkspacePanel>
    </>;
    const view = render(content(false));
    const address = screen.getByRole('textbox', { name: 'Browser address' });
    const panel = screen.getByRole('dialog', { name: 'Browser panel' });
    const navigation = screen.getByRole('navigation');
    expect(navigation).toHaveAttribute('inert');

    view.rerender(content(true));
    expect(navigation).not.toHaveAttribute('inert');
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Close browser backdrop' })).not.toBeInTheDocument();
    const settings = screen.getByRole('button', { name: 'Settings' });
    settings.focus();
    fireEvent.keyDown(panel, { key: 'Escape' });
    expect(close).not.toHaveBeenCalled();
    expect(settings).toHaveFocus();

    view.rerender(content(false));
    expect(screen.getByRole('dialog', { name: 'Browser panel' })).toBe(panel);
    expect(screen.getByRole('textbox', { name: 'Browser address' })).toBe(address);
    expect(address).toHaveFocus();
    expect(navigation).toHaveAttribute('inert');
  });

  it('uses an optional custom accessible label for resizer, dialog, and backdrop', () => {
    const view = render(<WorkspacePanel kind="tools" label="Workspace inspector">Inspector body</WorkspacePanel>);
    expect(screen.getByRole('separator', { name: 'Resize Workspace inspector' })).toBeInTheDocument();
    view.rerender(<WorkspacePanel kind="tools" forceSheet label="Workspace inspector"><button>Close</button></WorkspacePanel>);
    expect(screen.getByRole('dialog', { name: 'Workspace inspector' })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Close Workspace inspector backdrop' })).toBeInTheDocument();
  });
});
