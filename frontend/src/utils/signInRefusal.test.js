import { describe, expect, it } from 'vitest';
import { signInRefusalMessage } from './signInRefusal';

const response = (status, retryAfter) => ({ status, headers: { get: name => (name === 'Retry-After' ? retryAfter ?? null : null) } });

describe('signInRefusalMessage', () => {
  it('shows the server message, which already names the wait', () => {
    expect(signInRefusalMessage(response(429, '30'), { error: 'Too many sign-in attempts. Try again in 30 seconds.' }, 'Login failed'))
      .toBe('Too many sign-in attempts. Try again in 30 seconds.');
  });

  it('builds the wait from Retry-After when the body has no message', () => {
    expect([
      signInRefusalMessage(response(429, '45'), {}, 'Login failed'),
      signInRefusalMessage(response(429, '1'), null, 'Login failed'),
      signInRefusalMessage(response(429, '900'), {}, 'Login failed'),
      signInRefusalMessage(response(429), {}, 'Login failed'),
    ]).toEqual([
      'Too many sign-in attempts. Try again in 45 seconds.',
      'Too many sign-in attempts. Try again in 1 second.',
      'Too many sign-in attempts. Try again in 15 minutes.',
      'Too many sign-in attempts. Try again later.',
    ]);
  });

  it('keeps the fallback for other failures', () => {
    expect(signInRefusalMessage(response(500), {}, 'Login failed')).toBe('Login failed');
  });
});
