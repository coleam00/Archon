import { expect, test } from 'bun:test';
import { OpenAPIHono } from '@hono/zod-openapi';
import type { WakeLastPassRead } from '@archon/core/workflows/wake-last-pass';
import { registerObservingRoute } from './api.observing';

async function observing(read: WakeLastPassRead): Promise<unknown> {
  const app = new OpenAPIHono();
  registerObservingRoute(app, { lastPass: async () => read });
  return (await app.request('/api/observing')).json();
}

test('the read serves the recorded last pass, and says so when there is none', async () => {
  const pass = { at: '2026-11-24T12:00:00Z', pid: 7, ok: true, parts: {} };
  expect(await observing({ kind: 'read', pass })).toEqual({
    lastPass: pass,
    lastPassUnreadable: null,
  });
  expect(await observing({ kind: 'none' })).toEqual({ lastPass: null, lastPassUnreadable: null });
});

test('a last-pass record that does not read is reported as unreadable, not as no pass', async () => {
  expect(await observing({ kind: 'unreadable', reason: 'ok: expected boolean' })).toEqual({
    lastPass: null,
    lastPassUnreadable: 'ok: expected boolean',
  });
});
