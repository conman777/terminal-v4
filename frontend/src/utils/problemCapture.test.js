import { beforeEach, describe, expect, it } from 'vitest';
import { clearProblemSignals, recentProblemSignals, recordError, recordFailedRequest, safePath } from './problemCapture';


beforeEach(() => clearProblemSignals());

describe('safePath', () => {
  it('drops query strings and fragments that can carry tokens', () => {
    expect(['/api/x?token=secret', 'http://host:3030/api/y#frag', '/plain'].map(safePath)).toEqual(['/api/x', '/api/y', '/plain']);
  });
});

describe('recentProblemSignals', () => {
  it('keeps only the newest 50 failed requests, as method, path and status', () => {
    for (let index = 0; index < 55; index += 1) recordFailedRequest('post', `/api/item/${index}?key=secret`, 500);
    const { requests } = recentProblemSignals(Infinity);
    expect(requests).toHaveLength(50);
    expect([requests[0].path, requests[49]]).toEqual(['/api/item/5', expect.objectContaining({ method: 'POST', path: '/api/item/54', status: 500 })]);
  });

  it('records thrown errors and leaves out entries older than the window', () => {
    recordError(new Error('Boom'), 'screen crash');
    const { errors } = recentProblemSignals(10 * 60 * 1000, Date.now());
    expect(errors.map(({ source, message }) => ({ source, message }))).toEqual([{ source: 'screen crash', message: 'Boom' }]);
    expect(recentProblemSignals(10 * 60 * 1000, Date.now() + 11 * 60 * 1000).errors).toEqual([]);
  });

  it('ignores probes where not found is the expected answer', () => {
    recordFailedRequest('GET', '/api/structured/input-capabilities', 404);
    recordFailedRequest('GET', '/api/structured/input-capabilities', 500);
    expect(recentProblemSignals(Infinity).requests.map(({ path, status }) => [path, status])).toEqual([['/api/structured/input-capabilities', 500]]);
  });
});
