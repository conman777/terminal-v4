import { Suspense } from 'react';
import { ErrorBoundary } from './ErrorBoundary';

function LazyPanelError({ name }) {
  return (
    <p role="alert" style={{ position: 'fixed', right: 16, bottom: 16, zIndex: 10000, margin: 0, padding: '8px 12px', borderRadius: 8, background: 'var(--bg-elevated, #222)', color: 'var(--text-primary, #fff)', border: '1px solid var(--border-color, #555)' }}>
      Couldn’t load {name}. Reload the page to try again.
    </p>
  );
}

export function LazyPanel({ name, resetKey, children }) {
  return (
    <ErrorBoundary name={name} resetKey={resetKey} fallback={<LazyPanelError name={name} />}>
      <Suspense fallback={null}>{children}</Suspense>
    </ErrorBoundary>
  );
}
