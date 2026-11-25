import { describe, expect, it, vi } from 'vitest';
import { startProjectCommand } from './startProjectCommand';

describe('startProjectCommand', () => {
  it('posts the command with a carriage return to the terminal session', async () => {
    const fetcher = vi.fn(async () => ({ ok: true }));
    const result = await startProjectCommand('term-1', 'npm run dev', fetcher);
    expect([result, fetcher.mock.calls]).toEqual(['', [['/api/terminal/term-1/input', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{"command":"npm run dev\\r"}' }]]]);
  });

  it('asks for a terminal instead of posting when there is none (for example a structured ss-* session)', async () => {
    const fetcher = vi.fn();
    expect([await startProjectCommand(null, 'npm start', fetcher), fetcher.mock.calls]).toEqual([expect.stringMatching(/terminal/i), []]);
  });

  it('reports a rejected response', async () => {
    expect(await startProjectCommand('term-1', 'npm start', async () => ({ ok: false, status: 404 }))).toBe('The start command could not be sent (404).');
  });

  it('reports a network failure', async () => {
    expect(await startProjectCommand('term-1', 'npm start', async () => { throw new Error('offline'); })).toBe('offline');
  });
});
