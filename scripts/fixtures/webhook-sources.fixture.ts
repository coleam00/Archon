import { test } from 'bun:test';

// Reports the sources file a test process sees, for test-preload.test.ts.
test('reports ARCHON_WEBHOOK_SOURCES', () => {
  console.log(JSON.stringify({ webhookSources: process.env.ARCHON_WEBHOOK_SOURCES ?? null }));
});
