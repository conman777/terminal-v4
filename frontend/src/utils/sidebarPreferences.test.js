import { act, renderHook } from '@testing-library/react';
import { afterEach, describe, expect, it } from 'vitest';
import { readSidebarProjectFolders, useSidebarProjectFolders, writeSidebarProjectFolders } from './sidebarPreferences';

afterEach(() => localStorage.clear());

describe('sidebar project folders preference', () => {
  it('is on until switched off, and updates open sidebars when switched', () => {
    const { result } = renderHook(() => useSidebarProjectFolders());
    const initial = [readSidebarProjectFolders(), result.current];
    act(() => writeSidebarProjectFolders(false));
    const off = [readSidebarProjectFolders(), result.current];
    act(() => writeSidebarProjectFolders(true));
    expect([initial, off, result.current]).toEqual([[true, true], [false, false], true]);
  });
});
