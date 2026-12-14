// @archon-test-isolated
import { afterAll, expect, test } from 'bun:test';
import { Window } from 'happy-dom';

// SSE_BASE_URL is fixed when the module loads, so the dev page exists first.
const page = new Window({ url: 'http://review.test:5173/tools/archon/console' });
page.document.write(
  '<html><head><meta name="archon-base-path" content="/tools/archon" /></head></html>'
);
const previous = {
  document: Object.getOwnPropertyDescriptor(globalThis, 'document'),
  window: Object.getOwnPropertyDescriptor(globalThis, 'window'),
  dev: process.env.DEV,
  port: process.env.VITE_API_PORT,
};
Object.defineProperty(globalThis, 'document', { configurable: true, value: page.document });
Object.defineProperty(globalThis, 'window', { configurable: true, value: page });
process.env.DEV = 'true';
delete process.env.VITE_API_PORT;
const { SSE_BASE_URL } = await import('./experiments/console/lib/http');

afterAll(() => {
  for (const name of ['document', 'window'] as const) {
    const descriptor = previous[name];
    if (descriptor) Object.defineProperty(globalThis, name, descriptor);
    else Reflect.deleteProperty(globalThis, name);
  }
  if (previous.dev === undefined) delete process.env.DEV;
  else process.env.DEV = previous.dev;
  if (previous.port !== undefined) process.env.VITE_API_PORT = previous.port;
});

test('in dev, SSE goes straight to the backend port, ignoring the page’s base path', () => {
  expect(SSE_BASE_URL).toBe('http://review.test:3090');
});
