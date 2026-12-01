import { render, screen } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';
vi.mock('../utils/api', () => ({ apiFetch: vi.fn(), apiGet: vi.fn() }));
vi.mock('../contexts/FolderContext', () => ({ useFolders: () => ({ recentFolders: [], addRecentFolder: vi.fn() }) }));
import { HistoryNoticeLine } from './HistoryNoticeLine';

describe('HistoryNoticeLine', () => {
  it('renders nothing outside the session provider', () => {
    const { container } = render(<HistoryNoticeLine />);
    expect(container).toBeEmptyDOMElement();
  });

  it('shows the server notice from the inventory in the session context', async () => {
    const { apiFetch } = await import('../utils/api');
    const { TerminalSessionProvider } = await import('../contexts/TerminalSessionContext');
    apiFetch.mockImplementation(async url => {
      const body = String(url).includes('view=inventory')
        ? [{ id: 'ss-00000000-0000-0000-0000-000000000001', historyNotice: { quarantined: 2, archived: 0, unreadable: 0 } }]
        : { sessions: [] };
      return { ok: true, status: 200, json: async () => body };
    });
    render(<TerminalSessionProvider><HistoryNoticeLine /></TerminalSessionProvider>);
    expect(await screen.findByRole('status')).toHaveTextContent('2 conversations could not be loaded and were set aside');
  });
});
