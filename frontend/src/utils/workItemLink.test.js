import { describe, expect, it } from 'vitest';
import { parseWorkItemLink } from './workItemLink';

describe('work item URLs', () => {
  it.each([
    ['https://gitlab.com/team/group/my-app/-/merge_requests/32?token=secret#note', { label: 'GitLab · team/group/my-app !32', url: 'https://gitlab.com/team/group/my-app/-/merge_requests/32' }],
    ['https://linear.app/my-org/issue/V4-18/secret-title?auth=private', { label: 'Linear · my-org V4-18', url: 'https://linear.app/my-org/issue/V4-18' }],
  ])('keeps only the stable identifier from %s', (input, expected) => expect(parseWorkItemLink(input)).toEqual(expected));

  it.each(['https://gitlab.com/x/-/merge_requests/12', 'https://gitlab.com/team/x/-/merge_requests/1/redirect', 'https://linear.app@attacker.com/org/issue/XX-1', 'https://user@linear.app/org/issue/XX-1', 'http://linear.app/org/issue/XX-1', 'javascript:alert(1)', 'https://linear.app/../org/issue/XX-1', 'https://linear.app.evil.org/org/issue/XX-1', 'https://linear.app/org/issue/XX-1%0A', 'https://gitlab.com/team/%2e%2e/-/merge_requests/3'])('rejects %s', input => expect(parseWorkItemLink(input)).toBeNull());
});
