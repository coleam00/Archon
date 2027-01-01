import { afterAll, expect, test } from 'bun:test';
import { installDom } from '../factory/test-dom.test-helpers';
import { invalidate } from '../store/cache';
import { K } from '../store/keys';

const { mount, settle } = await installDom();
// Loaded after the window exists: react-dom reads it when it loads.
const { useProviders } = await import('./use-providers');

let registered: string[];
const realFetch = globalThis.fetch;
globalThis.fetch = Object.assign(
  async (): Promise<Response> => Response.json({ providers: registered.map(id => ({ id })) }),
  { preconnect: realFetch.preconnect }
);
afterAll(() => {
  globalThis.fetch = realFetch;
  invalidate(K.providers);
});

function Settings(): string {
  return (useProviders().data ?? []).map(({ id }) => id).join();
}

test('a provider registered since the last visit is listed', async () => {
  registered = ['claude'];
  const first = await mount(<Settings />);
  await settle();
  expect(first.container.textContent).toBe('claude');
  await first.unmount();

  registered = ['claude', 'grok'];
  const second = await mount(<Settings />);
  await settle();
  expect(second.container.textContent).toBe('claude,grok');
  await second.unmount();
});
