import { describe, expect, it } from 'vitest';
import { normalizeProjectPath } from './projectPaths';

describe('normalizeProjectPath', () => {
  it('gives a Windows verbatim path the same key as its ordinary form', () => {
    const pairs = [
      ['\\\\?\\C:\\Users\\me\\project', 'C:\\Users\\me\\project'],
      ['\\\\?\\UNC\\server\\share\\project', '\\\\server\\share\\project'],
    ];
    expect(pairs.map(([verbatim, plain]) => [normalizeProjectPath(verbatim), normalizeProjectPath(plain)]))
      .toEqual([
        ['c:/users/me/project', 'c:/users/me/project'],
        ['//server/share/project', '//server/share/project'],
      ]);
  });

  it('keeps unix paths, empty input and trailing separators predictable', () => {
    expect(['/home/me/project/', '', null, '  C:\\Work\\  '].map(normalizeProjectPath))
      .toEqual(['/home/me/project', '', '', 'c:/work']);
  });
});
