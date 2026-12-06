import { Suspense, useEffect } from 'react';
import { describe, expect, it, vi } from 'vitest';
import { act, render, screen } from '@testing-library/react';
import { createWorkspaceSurface } from './appSurfaces';

const FALLBACK = 'surface loading';

function deferred() {
  let resolve;
  const promise = new Promise((done) => { resolve = done; });
  return { promise, resolve };
}

describe('createWorkspaceSurface', () => {
  it('renders an already-loaded surface in the first commit without suspending', async () => {
    const onMount = vi.fn();
    function Sidebar({ label }) {
      useEffect(() => onMount(), []);
      return <nav aria-label={label} />;
    }
    const surface = createWorkspaceSurface(async () => ({ Sidebar }), 'TestSurface');
    await surface.load();
    const SurfaceSidebar = surface.component('Sidebar');

    render(<Suspense fallback={<p>{FALLBACK}</p>}><SurfaceSidebar label="Threads" /></Suspense>);

    expect(screen.getByRole('navigation', { name: 'Threads' })).toBeInTheDocument();
    expect(screen.queryByText(FALLBACK)).toBeNull();
    expect(onMount).toHaveBeenCalledTimes(1);
  });

  it('suspends until the chunk loads, then keeps the same mounted instance', async () => {
    const chunk = deferred();
    const onMount = vi.fn();
    function Shell({ label }) {
      useEffect(() => onMount(), []);
      return <main aria-label={label} />;
    }
    const importer = vi.fn(() => chunk.promise);
    const surface = createWorkspaceSurface(importer, 'TestSurface');
    const SurfaceShell = surface.component('Shell');
    const view = render(<Suspense fallback={<p>{FALLBACK}</p>}><SurfaceShell label="Workspace" /></Suspense>);
    expect(screen.getByText(FALLBACK)).toBeInTheDocument();

    await act(async () => { chunk.resolve({ Shell }); await chunk.promise; });
    expect(screen.getByRole('main', { name: 'Workspace' })).toBeInTheDocument();
    view.rerender(<Suspense fallback={<p>{FALLBACK}</p>}><SurfaceShell label="Workspace renamed" /></Suspense>);

    expect(screen.getByRole('main', { name: 'Workspace renamed' })).toBeInTheDocument();
    expect(onMount).toHaveBeenCalledTimes(1);
    expect(importer).toHaveBeenCalledTimes(1);
    expect(surface.isLoaded()).toBe(true);
  });

  it('shares one import between components and retries after a failed load', async () => {
    const importer = vi.fn()
      .mockRejectedValueOnce(new Error('offline'))
      .mockResolvedValue({ Header: () => null, Shell: () => null });
    const surface = createWorkspaceSurface(importer, 'TestSurface');

    await expect(surface.load()).rejects.toThrow('offline');
    await Promise.all([surface.load(), surface.load()]);

    expect(importer).toHaveBeenCalledTimes(2);
    expect(surface.isLoaded()).toBe(true);
  });
});
