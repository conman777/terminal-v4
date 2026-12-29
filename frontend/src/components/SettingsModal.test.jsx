import { beforeEach, describe, expect, it, vi } from 'vitest';
import { fireEvent, render, screen, within } from '@testing-library/react';
import { SettingsModal } from './SettingsModal';

vi.mock('./FolderBrowserModal', () => ({
  FolderBrowserModal: () => null,
}));

vi.mock('./AgentBrowserSettingsPanel', () => ({
  AgentBrowserSettingsPanel: () => <div>Agent browser test settings panel</div>,
}));
vi.mock('./McpSettingsPanel', () => ({
  McpSettingsPanel: () => <div>MCP test settings panel</div>,
}));
vi.mock('./ProviderConnectionsPanel', () => ({
  ProviderConnectionsPanel: () => <div>Provider connection test settings panel</div>,
}));

vi.mock('./ProvidersPanel', () => ({
  ProvidersPanel: ({ onDirtyChange, onLaunchProviderTerminal }) => (
    <div>
      <span>Providers test panel</span>
      <button type="button" onClick={() => onDirtyChange(true)}>dirty providers</button>
      <button type="button" onClick={() => onLaunchProviderTerminal({ id: 'agy' }, { mode: 'login' })}>launch agy login</button>
    </div>
  ),
}));

vi.mock('./AccountKnowledgePanel', () => ({
  AccountKnowledgePanel: () => <div>Account knowledge test settings panel</div>,
}));

vi.mock('../utils/auth', () => ({
  getAccessToken: () => null,
}));

function buildProps(overrides = {}) {
  return {
    isOpen: true,
    onClose: vi.fn(),
    sessionId: 'session-1',
    sessionTitle: 'Terminal 1',
    currentCwd: '/workspace',
    recentFolders: [],
    onSave: vi.fn(),
    onAddRecentFolder: vi.fn(),
    terminalFontSize: 14,
    onFontSizeChange: vi.fn(),
    terminalWebglEnabled: true,
    onWebglChange: vi.fn(),
    desktopAllowTerminalInput: false,
    onDesktopTerminalInputChange: vi.fn(),
    onOpenProcessManager: vi.fn(),
    showTabStatusLabels: true,
    onTabStatusLabelsChange: vi.fn(),
    ...overrides,
  };
}

function withNavigator(navigatorLike, testFn) {
  const originalNavigator = globalThis.navigator;
  Object.defineProperty(globalThis, 'navigator', {
    configurable: true,
    value: navigatorLike,
  });
  try {
    testFn();
  } finally {
    Object.defineProperty(globalThis, 'navigator', {
      configurable: true,
      value: originalNavigator,
    });
  }
}

describe('SettingsModal', () => {
  it('persists the desktop composer scrolling preference', () => {
    localStorage.removeItem('tv4.composerCollapseOnScroll');
    const view = render(<SettingsModal {...buildProps()} />);
    fireEvent.click(screen.getByRole('button', { name: 'Interface' }));
    const group = screen.getByRole('group', { name: 'Compact composer on scroll' });
    const off = group.querySelector('button[aria-label="Keep composer expanded"]');
    fireEvent.click(off);
    expect(off).toHaveAttribute('aria-pressed', 'true');
    expect(localStorage.getItem('tv4.composerCollapseOnScroll')).toBe('false');
    view.unmount();
    render(<SettingsModal {...buildProps()} />);
    fireEvent.click(screen.getByRole('button', { name: 'Interface' }));
    expect(screen.getByRole('button', { name: 'Keep composer expanded' })).toHaveAttribute('aria-pressed', 'true');
    fireEvent.click(screen.getByRole('button', { name: 'Compact composer while scrolling' }));
    expect(localStorage.getItem('tv4.composerCollapseOnScroll')).toBe('true');
    localStorage.removeItem('tv4.composerCollapseOnScroll');
  });

  it('keeps the preference usable in this tab and reports when browser storage fails', () => {
    localStorage.removeItem('tv4.composerCollapseOnScroll');
    const originalSetItem = Storage.prototype.setItem;
    const storage = vi.spyOn(Storage.prototype, 'setItem').mockImplementation(function (key, value) {
      if (key === 'tv4.composerCollapseOnScroll') throw new Error('storage unavailable');
      return originalSetItem.call(this, key, value);
    });
    const view = render(<SettingsModal {...buildProps()} />);
    fireEvent.click(screen.getByRole('button', { name: 'Interface' }));
    fireEvent.click(screen.getByRole('button', { name: 'Keep composer expanded' }));
    expect(screen.getByRole('button', { name: 'Keep composer expanded' })).toHaveAttribute('aria-pressed', 'true');
    expect(screen.getByRole('alert')).toHaveTextContent('only in this tab');
    storage.mockRestore();
    fireEvent.click(screen.getByRole('button', { name: 'Compact composer while scrolling' }));
    expect(screen.queryByRole('alert')).not.toBeInTheDocument();
    view.unmount();
    localStorage.removeItem('tv4.composerCollapseOnScroll');
  });
  it('exposes the current settings section and selected toggle state', () => {
    render(<SettingsModal {...buildProps({ showTabStatusLabels: false })} />);
    expect(screen.getByRole('dialog', { name: 'Settings', exact: true })).toBeVisible();
    expect(screen.getByRole('button', { name: 'Workspace' })).toHaveAttribute('aria-current', 'page');
    fireEvent.click(screen.getByRole('button', { name: 'Interface' }));
    expect(screen.getByRole('button', { name: 'Workspace' })).not.toHaveAttribute('aria-current');
    expect(screen.getByRole('button', { name: 'Interface' })).toHaveAttribute('aria-current', 'page');
    expect(screen.getByRole('button', { name: 'Compact', pressed: true })).toBeVisible();
    expect(screen.getByRole('button', { name: 'Show', pressed: false })).toBeVisible();
  });
  it('opens system resources from process tooling', () => {
    const onOpenSystemResources = vi.fn();
    render(<SettingsModal {...buildProps({ onOpenSystemResources })} />);
    fireEvent.click(screen.getByRole('button', { name: 'Processes' }));
    fireEvent.click(screen.getByRole('button', { name: 'Open System Resources' }));
    expect(onOpenSystemResources).toHaveBeenCalledTimes(1);
  });

  beforeEach(() => {
    vi.restoreAllMocks();
  });

  it('opens agent settings panels only after selecting their sections', () => {
    render(<SettingsModal {...buildProps()} />);
    expect(screen.queryByText('MCP test settings panel')).not.toBeInTheDocument();
    expect(screen.queryByText('Account knowledge test settings panel')).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'MCP servers' }));
    expect(screen.getByText('MCP test settings panel')).toBeVisible();
    expect(screen.getByRole('button', { name: 'Close settings' })).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Done', exact: true })).not.toBeInTheDocument();
    expect(screen.getByText(/Changes are kept between sections.*Save before closing settings/)).toBeVisible();
    fireEvent.click(screen.getByRole('button', { name: 'Account knowledge' }));
    expect(screen.getByText('MCP test settings panel')).not.toBeVisible();
    expect(screen.getByText('Account knowledge test settings panel')).toBeVisible();
    fireEvent.click(screen.getByRole('button', { name: 'Agent browser' }));
    expect(screen.getByText('Account knowledge test settings panel')).not.toBeVisible();
    expect(screen.getByText('Agent browser test settings panel')).toBeVisible();
    fireEvent.click(screen.getByRole('button', { name: 'Providers' }));
    expect(screen.getByText('Providers test panel')).toBeVisible();
    expect(screen.getByRole('button', { name: 'Close settings' })).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Done', exact: true })).not.toBeInTheDocument();
  });

  it('has one Providers page (connections live in its Local Servers tab), mounted on first open', () => {
    render(<SettingsModal {...buildProps()} />);
    expect(screen.queryByText('Providers test panel')).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Provider connections' })).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Providers' }));
    expect(screen.getByText('Providers test panel')).toBeVisible();
    expect(screen.queryByText('Provider connection test settings panel')).not.toBeInTheDocument();
  });

  it('forwards provider terminal launches and unsaved state from Providers', () => {
    const onLaunchProviderTerminal = vi.fn();
    render(<SettingsModal {...buildProps({ onLaunchProviderTerminal })} />);
    fireEvent.click(screen.getByRole('button', { name: 'Providers' }));
    fireEvent.click(screen.getByRole('button', { name: 'launch agy login' }));
    expect(onLaunchProviderTerminal).toHaveBeenCalledWith({ id: 'agy' }, { mode: 'login' });
    fireEvent.click(screen.getByRole('button', { name: 'dirty providers' }));
    expect(screen.getByText(/Unsaved changes in Providers/)).toBeVisible();
  });

  it('disables the WebGL renderer toggle on Linux desktops', () => {
    withNavigator(
      {
        userAgent:
          'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/134.0.0.0 Safari/537.36',
        platform: 'Linux x86_64',
      },
      () => {
        const onWebglChange = vi.fn();
        render(<SettingsModal {...buildProps({ onWebglChange })} />);
        fireEvent.click(screen.getByRole('button', { name: 'Terminal' }));

        const webglButton = screen.getByRole('button', { name: 'WebGL' });
        const canvasButton = screen.getByRole('button', { name: 'Canvas' });

        expect(webglButton).toBeDisabled();
        expect(canvasButton).toHaveClass('active');

        fireEvent.click(webglButton);
        expect(onWebglChange).not.toHaveBeenCalled();
        expect(
          screen.getByText(/disabled on linux desktops/i)
        ).toBeInTheDocument();
      }
    );
  });

  it('exposes the API settings path for Groq voice configuration', () => {
    const onOpenApiSettings = vi.fn();

    render(<SettingsModal {...buildProps({ onOpenApiSettings })} />);
    fireEvent.click(screen.getByRole('button', { name: 'Voice' }));

    fireEvent.click(screen.getByRole('button', { name: 'Open API Settings' }));

    expect(onOpenApiSettings).toHaveBeenCalledTimes(1);
  });

  it('opens the process manager from settings', () => {
    const onOpenProcessManager = vi.fn();

    render(<SettingsModal {...buildProps({ onOpenProcessManager })} />);
    fireEvent.click(screen.getByRole('button', { name: 'Processes' }));

    fireEvent.click(screen.getByRole('button', { name: 'Open Process Manager' }));

    expect(onOpenProcessManager).toHaveBeenCalledTimes(1);
  });

  it('opens bookmarks from the Terminal section', () => {
    const onOpenBookmarks = vi.fn();

    render(<SettingsModal {...buildProps({ onOpenBookmarks })} />);
    fireEvent.click(screen.getByRole('button', { name: 'Terminal' }));
    fireEvent.click(screen.getByRole('button', { name: 'Open Bookmarks' }));

    expect(onOpenBookmarks).toHaveBeenCalledTimes(1);
  });

  it('switches desktop input mode between composer-only and terminal-enabled', () => {
    const onDesktopTerminalInputChange = vi.fn();

    render(<SettingsModal {...buildProps({ onDesktopTerminalInputChange, desktopAllowTerminalInput: false })} />);
    fireEvent.click(screen.getByRole('button', { name: 'Interface' }));

    fireEvent.click(screen.getByRole('button', { name: 'Ask V4 + Terminal' }));
    fireEvent.click(screen.getByRole('button', { name: 'Ask V4 Only' }));

    expect(onDesktopTerminalInputChange).toHaveBeenNthCalledWith(1, true);
    expect(onDesktopTerminalInputChange).toHaveBeenNthCalledWith(2, false);
  });

  it('saves settings without navigating when the working directory is unchanged', () => {
    const onSave = vi.fn();
    const onClose = vi.fn();

    render(<SettingsModal {...buildProps({ onSave, onClose, currentCwd: '/workspace' })} />);

    fireEvent.click(screen.getByRole('button', { name: 'Done' }));

    expect(onSave).not.toHaveBeenCalled();
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it('navigates when the working directory changes', () => {
    const onSave = vi.fn();

    render(<SettingsModal {...buildProps({ onSave, currentCwd: '/workspace' })} />);

    fireEvent.change(screen.getByLabelText('Working Directory'), {
      target: { value: '/workspace-next' }
    });
    fireEvent.click(screen.getByRole('button', { name: 'Save & Navigate' }));

    expect(onSave).toHaveBeenCalledWith('session-1', '/workspace-next');
  });

  it.each(['schedule', 'task', 'daily'])('finds tasks when searching for "%s" and offers to open them', query => {
    const openTasks = vi.fn();
    render(<SettingsModal {...buildProps()} tasksControl={<button type="button" onClick={openTasks}>Open Tasks &amp; schedules</button>} />);
    fireEvent.change(screen.getByRole('searchbox', { name: 'Filter settings' }), { target: { value: query } });
    fireEvent.click(screen.getByRole('button', { name: 'Tasks & schedules' }));
    fireEvent.click(screen.getByRole('button', { name: 'Open Tasks & schedules' }));
    expect([screen.getByRole('heading', { name: 'Tasks & schedules' }).closest('[hidden]'), openTasks.mock.calls.length]).toEqual([null, 1]);
  });

  it('groups navigation into General, Agents, Integrations, and Diagnostics', () => {
    render(<SettingsModal {...buildProps()} />);
    const nav = screen.getByRole('navigation', { name: 'Settings sections' });

    expect(
      within(within(nav).getByRole('group', { name: 'General' }))
        .getAllByRole('button')
        .map(btn => btn.textContent)
    ).toEqual(['Workspace', 'Terminal', 'Interface', 'Notifications', 'Keyboard shortcuts']);

    expect(
      within(within(nav).getByRole('group', { name: 'Agents' }))
        .getAllByRole('button')
        .map(btn => btn.textContent)
    ).toEqual(['Providers', 'MCP servers', 'Agent browser', 'Account knowledge', 'Tasks & schedules']);

    expect(
      within(within(nav).getByRole('group', { name: 'Integrations' }))
        .getAllByRole('button')
        .map(btn => btn.textContent)
    ).toEqual(['Voice', 'Messaging', 'Processes']);

    expect(
      within(within(nav).getByRole('group', { name: 'Diagnostics' }))
        .getAllByRole('button')
        .map(btn => btn.textContent)
    ).toEqual(['Usage', 'Storage', 'Setup check']);
  });

  it('turns broadcast masking on and off for this tab across dialog closes', () => {
    const { unmount } = render(<SettingsModal {...buildProps()} />);
    fireEvent.change(screen.getByRole('searchbox'), { target: { value: 'broadcast' } });
    fireEvent.click(screen.getByRole('checkbox', { name: 'Broadcast mode' }));
    expect(document.documentElement).toHaveAttribute('data-broadcast');
    unmount();
    render(<SettingsModal {...buildProps()} />);
    fireEvent.click(screen.getByRole('button', { name: 'Interface' }));
    const toggle = screen.getByRole('checkbox', { name: 'Broadcast mode' });
    expect(toggle).toBeChecked();
    fireEvent.click(toggle);
    expect(document.documentElement).not.toHaveAttribute('data-broadcast');
  });

  it('filters settings navigation live by section label or group name', () => {
    render(<SettingsModal {...buildProps()} />);
    const filter = screen.getByRole('searchbox', { name: 'Filter settings' });

    fireEvent.change(filter, { target: { value: 'font' } });
    expect(screen.getByRole('button', { name: 'Terminal' })).toHaveAttribute('aria-current', 'page');
    expect(screen.getByLabelText('Terminal Font Size')).toBeVisible();

    fireEvent.change(filter, { target: { value: 'voice' } });
    expect(screen.getByRole('button', { name: 'Voice' })).toBeVisible();
    expect(screen.queryByRole('button', { name: 'Terminal' })).not.toBeInTheDocument();

    fireEvent.change(filter, { target: { value: 'diagnostics' } });
    expect(screen.getByRole('button', { name: 'Usage' })).toBeVisible();
    expect(screen.getByRole('button', { name: 'Setup check' })).toBeVisible();
    expect(screen.queryByRole('button', { name: 'Workspace' })).not.toBeInTheDocument();

    fireEvent.change(filter, { target: { value: 'no-such-setting' } });
    expect(screen.getByRole('status')).toHaveTextContent('No matching settings');
    expect(screen.getByText('Directory and file access')).not.toBeVisible();

    fireEvent.click(screen.getByRole('button', { name: 'Clear settings filter' }));
    expect(screen.getByRole('button', { name: 'Workspace' })).toBeVisible();
    expect(screen.getByRole('button', { name: 'Setup check' })).toBeVisible();
  });

  it('shows the instant-save pill on instant-save sections and hides the Workspace Save button', () => {
    const onSave = vi.fn();
    const onClose = vi.fn();
    render(<SettingsModal {...buildProps({ onSave, onClose, currentCwd: '/workspace' })} />);

    expect(screen.queryByText('Changes save instantly')).not.toBeInTheDocument();

    fireEvent.change(screen.getByLabelText('Working Directory'), {
      target: { value: '/workspace-next' }
    });
    expect(screen.getByRole('button', { name: 'Save & Navigate' })).toBeVisible();

    fireEvent.click(screen.getByRole('button', { name: 'Terminal' }));
    expect(screen.getByText('Changes save instantly')).toBeVisible();
    expect(screen.queryByRole('button', { name: 'Save & Navigate' })).not.toBeInTheDocument();

    fireEvent.click(screen.getByRole('button', { name: 'Interface' }));
    expect(screen.getByText('Changes save instantly')).toBeVisible();

    fireEvent.click(screen.getByRole('button', { name: 'Done', exact: true }));
    expect(onSave).not.toHaveBeenCalled();
    expect(onClose).toHaveBeenCalledTimes(1);
  });
});

describe('sidebar thread layout setting', () => {
  it('switches the sidebar between newest-first and app cards', async () => {
    const { readSidebarProjectFolders } = await import('../utils/sidebarPreferences');
    localStorage.setItem('terminalV4SidebarProjectFolders', 'false');
    render(<SettingsModal {...buildProps()} />);
    fireEvent.click(screen.getByRole('button', { name: 'Interface' }));
    const group = screen.getByRole('group', { name: 'Sidebar thread layout' });
    const before = [readSidebarProjectFolders(), within(group).getByRole('button', { name: 'Newest first' }).getAttribute('aria-pressed')];
    fireEvent.click(within(group).getByRole('button', { name: 'App cards' }));
    expect([before, readSidebarProjectFolders(), within(group).getByRole('button', { name: 'App cards' }).getAttribute('aria-pressed')]).toEqual([[false, 'true'], true, 'true']);
  });
});
