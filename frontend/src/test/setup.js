import '@testing-library/jest-dom/vitest';
import { afterEach, vi } from 'vitest';
import { cleanup } from '@testing-library/react';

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
