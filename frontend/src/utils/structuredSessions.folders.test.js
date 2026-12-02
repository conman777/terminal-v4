import { describe, expect, it } from 'vitest';
import { buildStructuredSession } from './structuredSessions';

describe('structured session extra folders', () => {
  it('carries the folders opened to a chat and leaves the key out when there are none', () => {
    expect([
      buildStructuredSession({ id: 'ss-one', extraFolders: ['/srv/a', '/srv/b'] }).extraFolders,
      buildStructuredSession({ id: 'ss-two', extraFolders: [] }),
      buildStructuredSession({ id: 'ss-three' }),
    ].map(value => (Array.isArray(value) ? value : 'extraFolders' in value))).toEqual([['/srv/a', '/srv/b'], false, false]);
  });
});
