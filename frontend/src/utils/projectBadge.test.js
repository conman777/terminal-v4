import { describe, expect, it } from 'vitest';
import { getProjectBadge, isOrchestraCheckoutPath, projectNameFromPath } from './projectBadge';

describe('getProjectBadge', () => {
  it('abbreviates project names the way T3 Code badges them', () => {
    const names = ['terminal-v4', 'prompt-blueprints', 'AIAudit', 'conordart', '', null];
    expect(names.map(name => getProjectBadge(name).initials)).toEqual(['TV', 'PB', 'AA', 'CO', '?', '?']);
  });

  it('gives each project a stable hue so its badge colour never changes between renders', () => {
    const hues = ['terminal-v4', 'terminal-v4', 'prompt-blueprints'].map(name => getProjectBadge(name).hue);
    expect([hues[0] === hues[1], hues[0] === hues[2], hues.every(hue => Number.isInteger(hue) && hue >= 0 && hue < 360)]).toEqual([true, false, true]);
  });
});

describe('projectNameFromPath', () => {
  it('names a project after its folder on any platform', () => {
    expect(['/Users/me/terminal-v4/', 'C:\\work\\api', '', null].map(projectNameFromPath)).toEqual(['terminal-v4', 'api', '', '']);
  });
});

describe('Orchestra worktree paths', () => {
  const id = '8f6f641a-d852-49ef-909b-7662db8924e9';
  const checkout = `/Users/me/Library/Application Support/terminal-v4/data/workspace-git/ab12/cd34/checkouts/${id}`;

  it('labels a worker worktree instead of showing its id', () => {
    expect([checkout, `${checkout}/src`, checkout.replace(/\//g, '\\'), '/Users/me/terminal-v4', `/work/checkouts/${id}`, null].map(projectNameFromPath))
      .toEqual(['Orchestra worktree', 'Orchestra worktree', 'Orchestra worktree', 'terminal-v4', id, '']);
  });

  it('recognises only folders inside the app data worktree layout', () => {
    expect([checkout, `/data/workspace-git/ab12/checkouts/${id}`, '/data/workspace-git/ab12/cd34/checkouts', ''].map(isOrchestraCheckoutPath))
      .toEqual([true, false, false, false]);
  });
});
