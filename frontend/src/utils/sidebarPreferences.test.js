import { act, renderHook } from '@testing-library/react';
import { afterEach, describe, expect, it } from 'vitest';
import { readSidebarProjectFolders, useSidebarProjectFolders, writeSidebarProjectFolders } from './sidebarPreferences';

afterEach(() => localStorage.clear());

describe('sidebar project folders preference', () => {
  it('is off until chosen, and updates open sidebars when switched', () => {
    const { result } = renderHook(() => useSidebarProjectFolders());
    const initial = [readSidebarProjectFolders(), result.current];
    act(() => writeSidebarProjectFolders(true));
    const on = [readSidebarProjectFolders(), result.current];
    act(() => writeSidebarProjectFolders(false));
    expect([initial, on, result.current]).toEqual([[false, false], [true, true], false]);
  });
});
