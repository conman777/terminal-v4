import { expect, it } from 'vitest';
import { reviewSecrets } from './ComposerSecrets';

it('does not intercept a previously redacted assignment on submit', () => {
  const review = reviewSecrets('SERVICE_API_KEY="test with spaces"\nAuthorization: Bearer sampleToken99');
  expect(review).toEqual({
    values: ['test with spaces', 'sampleToken99'],
    redacted: 'SERVICE_API_KEY="[redacted]"\nAuthorization: Bearer [redacted]',
  });
  expect(reviewSecrets(review.redacted)).toBeNull();
});

it('limits the number of entries without leaking any additional pasted values', () => {
  const sample = Array.from({ length: 22 }, (_, i) => 'ghp_' + 'a'.repeat(23) + i);
  const review = reviewSecrets(sample.join(' '));
  expect(review.values).toHaveLength(20);
  expect(review.redacted).toEqual(sample.map(() => '[redacted]').join(' '));
});

it('keeps ordinary paths and prose out of secret review', () => {
  expect(reviewSecrets('/secret/docs/foo')).toBeNull();
  expect(reviewSecrets('go to /secrets in the menu')).toBeNull();
});

it('redacts quoted 1Password references, including spaces, before handling assignment syntax', () => {
  const ref = 'op://Demo Vault/Example Service/Keys/test field';
  expect(reviewSecrets('API_KEY="' + ref + '"\nUse "' + ref + '" here.')).toEqual({
    values: [ref],
    redacted: 'API_KEY="[redacted]"\nUse "[redacted]" here.',
  });
});
