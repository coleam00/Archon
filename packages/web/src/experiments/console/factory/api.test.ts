import { afterEach, expect, test } from 'bun:test';
import { HttpError } from '../lib/http';
import { getRunRecords } from './api';

const originalFetch = globalThis.fetch;
const originalWindow = globalThis.window;
afterEach(() => {
  globalThis.fetch = originalFetch;
  globalThis.window = originalWindow;
});

test('a refused records read keeps the server message with its whole detail', async () => {
  globalThis.window = { location: { origin: 'http://localhost' } } as Window & typeof globalThis;
  const detail = `${'x'.repeat(300)} DETAIL-TAIL`;
  globalThis.fetch = Object.assign(
    () => Promise.resolve(Response.json({ error: 'Too many runs', detail }, { status: 400 })),
    { preconnect: originalFetch.preconnect }
  );
  const failure = await getRunRecords(['run-1'], { output: [], result: [] }).catch(
    (e: unknown) => e
  );
  expect(failure).toBeInstanceOf(HttpError);
  if (!(failure instanceof HttpError)) throw new Error('unreachable');
  expect(failure.status).toBe(400);
  expect(failure.message).toContain('Too many runs');
  expect(failure.message).toContain('DETAIL-TAIL');
});
