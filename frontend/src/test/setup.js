import '@testing-library/jest-dom/vitest';
import { afterEach, vi } from 'vitest';
import { cleanup, configure } from '@testing-library/react';

// App renders its desktop and mobile layouts from lazily imported chunks. Under a full parallel run,
// transforming a chunk on first import can take longer than Testing Library's 1s default wait.
configure({ asyncUtilTimeout: 3000 });

vi.mock('../utils/attachmentWriteLock', () => ({ withAttachmentWriteLock: vi.fn(async action => action()) }));

// The app keeps the active thread's link in the address bar; a test must not launch the next one into it.
afterEach(() => {
  cleanup();
  const url = new URL(window.location.href);
  if (url.searchParams.has('thread')) {
    url.searchParams.delete('thread');
    window.history.replaceState(window.history.state, '', url.pathname + url.search + url.hash);
  }
});

// Mock window.matchMedia
global.matchMedia = (query) => ({
  matches: false,
  media: query,
  addEventListener: () => {},
  removeEventListener: () => {}
});

// Mock visualViewport
global.window.visualViewport = {
  height: 768,
  width: 1024,
  addEventListener: () => {},
  removeEventListener: () => {}
};
