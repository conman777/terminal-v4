import { fireEvent, render, screen } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';
import { CommandPalette } from './CommandPalette';

describe('CommandPalette', () => {
  it('keeps the keyboard selection visible in the results list', () => {
    render(<CommandPalette open commands={[{ id: 'a', label: 'Alpha' }, { id: 'b', label: 'Beta' }]} />);
    const beta = screen.getByRole('option', { name: 'Beta' });
    beta.scrollIntoView = vi.fn();
    fireEvent.keyDown(screen.getByRole('combobox'), { key: 'ArrowDown' });
    expect(beta.scrollIntoView).toHaveBeenCalledWith({ block: 'nearest' });
  });

  it('keeps Tab in the palette and restores focus when closed', () => {
    const view = render(<><button>Open palette</button><CommandPalette open={false} /></>);
    const opener = screen.getByRole('button', { name: 'Open palette' });
    opener.focus();
    view.rerender(<><button>Open palette</button><CommandPalette open /></>);
    const search = screen.getByRole('combobox');
    const event = new KeyboardEvent('keydown', { key: 'Tab', bubbles: true, cancelable: true });
    search.dispatchEvent(event);
    expect([document.activeElement, event.defaultPrevented]).toEqual([search, true]);
    view.rerender(<><button>Open palette</button><CommandPalette open={false} /></>);
    expect(opener).toHaveFocus();
  });

  it('finds commands and threads by name and runs the chosen one', () => {
    const newThread = vi.fn();
    const onSelectThread = vi.fn();
    const onClose = vi.fn();
    render(<CommandPalette open onClose={onClose} onSelectThread={onSelectThread}
      commands={[{ id: 'new-thread', label: 'New thread', run: newThread }, { id: 'settings', label: 'Open settings', run: vi.fn() }]}
      threads={[{ id: 't1', title: 'Fix login', project: 'web' }]} />);
    const search = screen.getByRole('combobox', { name: 'Search commands and threads' });
    fireEvent.change(search, { target: { value: 'login' } });
    const visible = screen.getAllByRole('option').map(option => option.textContent);
    fireEvent.keyDown(search, { key: 'Enter' });
    fireEvent.change(search, { target: { value: 'new' } });
    fireEvent.click(screen.getByRole('option', { name: /New thread/ }));
    expect([visible, onSelectThread.mock.calls, newThread.mock.calls.length, onClose.mock.calls.length]).toEqual([['Fix loginweb'], [['t1']], 1, 2]);
  });

  it('moves through results with the arrow keys and closes on Escape', () => {
    const second = vi.fn();
    const onClose = vi.fn();
    render(<CommandPalette open onClose={onClose} commands={[{ id: 'a', label: 'Alpha', run: vi.fn() }, { id: 'b', label: 'Beta', run: second }]} />);
    const search = screen.getByRole('combobox', { name: 'Search commands and threads' });
    fireEvent.keyDown(search, { key: 'ArrowDown' });
    fireEvent.keyDown(search, { key: 'Enter' });
    fireEvent.keyDown(search, { key: 'Escape' });
    expect([second.mock.calls.length, onClose.mock.calls.length]).toEqual([1, 2]);
  });

  it('groups commands, threads, projects, bookmarks, and settings under section headers and supports smooth arrow navigation across groups', () => {
    const onSelectThread = vi.fn();
    const onSelectProject = vi.fn();
    const onSelectBookmark = vi.fn();
    const onSelectSetting = vi.fn();
    const onClose = vi.fn();
    render(
      <CommandPalette
        open
        onClose={onClose}
        onSelectThread={onSelectThread}
        onSelectProject={onSelectProject}
        onSelectBookmark={onSelectBookmark}
        onSelectSetting={onSelectSetting}
        commands={[
          { id: 'new-thread', label: 'New thread', section: 'Workspace', shortcut: '⌘N', icon: 'plus', run: vi.fn() },
          { id: 'theme', label: 'Toggle theme', hint: 'Ctrl+Shift+L', icon: 'theme', run: vi.fn() },
        ]}
        threads={[{ id: 't1', title: 'Investigate build', project: 'terminal-v4' }]}
        projects={[{ id: 'p1', name: 'terminal-v4', path: '/dev/terminal-v4' }]}
        bookmarks={[{ id: 'b1', name: 'Run tests', command: 'npm test' }]}
        settings={[{ id: 's1', label: 'Appearance', description: 'Theme and typography', shortcut: '⌘,' }]}
      />
    );

    const groups = screen.getAllByRole('group');
    expect(groups.map(group => group.querySelector('.command-palette-section')?.textContent)).toEqual([
      'Workspace',
      'Commands',
      'Threads',
      'Projects',
      'Bookmarks',
      'Settings',
    ]);

    const newThreadOption = screen.getByRole('option', { name: /New thread/ });
    expect([...newThreadOption.querySelectorAll('kbd')].map(el => el.textContent)).toEqual(['⌘', 'N']);
    const themeOption = screen.getByRole('option', { name: /Toggle theme/ });
    expect([...themeOption.querySelectorAll('kbd')].map(el => el.textContent)).toEqual(['Ctrl', 'Shift', 'L']);

    const search = screen.getByRole('combobox', { name: 'Search commands and threads' });
    // Navigate across all 6 grouped items: 0(New thread) -> 1(Toggle theme) -> 2(Thread) -> 3(Project) -> 4(Bookmark) -> 5(Settings) -> wrap 0 -> wrap back 5 -> 4(Bookmark)
    fireEvent.keyDown(search, { key: 'ArrowDown' });
    fireEvent.keyDown(search, { key: 'ArrowDown' });
    fireEvent.keyDown(search, { key: 'ArrowDown' });
    expect(screen.getByRole('option', { name: /\/dev\/terminal-v4/ })).toHaveAttribute('aria-selected', 'true');
    fireEvent.keyDown(search, { key: 'ArrowDown' });
    fireEvent.keyDown(search, { key: 'ArrowDown' });
    expect(screen.getByRole('option', { name: /Appearance/ })).toHaveAttribute('aria-selected', 'true');
    fireEvent.keyDown(search, { key: 'ArrowDown' });
    expect(newThreadOption).toHaveAttribute('aria-selected', 'true');
    fireEvent.keyDown(search, { key: 'ArrowUp' });
    expect(screen.getByRole('option', { name: /Appearance/ })).toHaveAttribute('aria-selected', 'true');
    fireEvent.keyDown(search, { key: 'ArrowUp' });
    expect(screen.getByRole('option', { name: /Run tests/ })).toHaveAttribute('aria-selected', 'true');
    fireEvent.keyDown(search, { key: 'Enter' });
    expect(onSelectBookmark).toHaveBeenCalledWith('b1', { id: 'b1', name: 'Run tests', command: 'npm test' });
    expect(onClose).toHaveBeenCalledOnce();
  });

  it('hides empty section groups during filtering and renders custom icons and empty states', () => {
    const onSelectProject = vi.fn();
    render(
      <CommandPalette
        open
        onSelectProject={onSelectProject}
        commands={[{ id: 'cmd-1', label: 'Open files', icon: <span data-testid="custom-icon" />, hint: 'Explorer', shortcut: '⌘⇧E' }]}
        projects={[{ id: 'proj-1', name: 'api-server', path: '/srv/api' }]}
      />
    );
    expect(screen.getByTestId('custom-icon')).toBeInTheDocument();
    const cmdOption = screen.getByRole('option', { name: /Open files/ });
    expect(cmdOption.querySelector('.command-palette-hint')?.textContent).toBe('Explorer');
    expect([...cmdOption.querySelectorAll('kbd')].map(el => el.textContent)).toEqual(['⌘', '⇧', 'E']);

    const search = screen.getByRole('combobox', { name: 'Search commands and threads' });
    fireEvent.change(search, { target: { value: 'api' } });
    expect(screen.getAllByRole('group')).toHaveLength(1);
    expect(screen.getByText('Projects')).toBeInTheDocument();
    expect(screen.queryByText('Commands')).not.toBeInTheDocument();
    fireEvent.keyDown(search, { key: 'Enter' });
    expect(onSelectProject).toHaveBeenCalledWith('proj-1', { id: 'proj-1', name: 'api-server', path: '/srv/api' });

    fireEvent.change(search, { target: { value: 'nonexistent-xyz' } });
    expect(screen.queryAllByRole('option')).toHaveLength(0);
    expect(screen.getByText('No matches')).toBeInTheDocument();
  });
});
