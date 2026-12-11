import { beforeEach, expect, test } from 'bun:test';
import { act } from 'react';
import { installDom } from '../factory/test-dom.test-helpers';
import { CapacitySetter } from './PackSetupPage';

const { dom, mount, settle } = await installDom();

let posted: { path: string; body: unknown }[];
let answer: () => Response;
beforeEach(() => {
  posted = [];
  globalThis.fetch = Object.assign(
    async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
      posted.push({ path: String(input), body: JSON.parse(String(init?.body)) });
      return answer();
    },
    { preconnect: globalThis.fetch.preconnect }
  );
});

async function setTo(container: HTMLElement, value: string): Promise<void> {
  const input = container.querySelector('input');
  if (!input) throw new Error('No capacity field');
  // React tracks the value through the prototype setter; set it there so onChange fires.
  const setter = Object.getOwnPropertyDescriptor(dom.HTMLInputElement.prototype, 'value')?.set;
  await act(async () => {
    setter?.call(input, value);
    input.dispatchEvent(new dom.Event('input', { bubbles: true }) as unknown as Event);
  });
  const button = container.querySelector('button');
  if (!button) throw new Error('No Set button');
  await act(async () => button.click());
  await settle();
}

test('Set writes the limit through the capacity operation, then reads the graph again', async () => {
  answer = () =>
    Response.json({
      resource: 'check',
      limit: 4,
      previous: 2,
      drainedHosts: ['host'],
      failures: [],
      slot: null,
    });
  let refetched = 0;
  const { container, unmount } = await mount(
    <CapacitySetter resource="check" limit={2} onSet={() => (refetched += 1)} />
  );
  await setTo(container, '4');
  expect(posted).toEqual([{ path: '/api/capacity/set', body: { resource: 'check', limit: 4 } }]);
  expect(refetched).toBe(1);
  await unmount();
});

test("a refused set shows the refusal's message and reads nothing again", async () => {
  const message = 'limit: Too small: expected number to be >=1';
  answer = () =>
    Response.json({ error: message, refusal: { code: 'input_invalid', message } }, { status: 400 });
  let refetched = 0;
  const { container, unmount } = await mount(
    <CapacitySetter resource="check" limit={2} onSet={() => (refetched += 1)} />
  );
  await setTo(container, '0');
  expect(container.textContent).toContain(message);
  expect(refetched).toBe(0);
  await unmount();
});
