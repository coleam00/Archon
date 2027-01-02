/** What the card says of a start it sent that has no run yet, and once it has one. */
import { afterAll, afterEach, expect, test } from 'bun:test';
import { act } from 'react';
import { MemoryRouter } from 'react-router';
import { installDom } from '../factory/test-dom.test-helpers';
import { toWorkflow } from '../primitives/workflow';
import { invalidate, set } from '../store/cache';
import { K } from '../store/keys';

const { dom, mount, settle } = await installDom();
// What the card takes from the window by its global name.
const globals = {
  requestAnimationFrame: dom.requestAnimationFrame.bind(dom),
  localStorage: dom.localStorage,
};
const before = Object.keys(globals).map(
  name => [name, Object.getOwnPropertyDescriptor(globalThis, name)] as const
);
for (const [name, value] of Object.entries(globals))
  Object.defineProperty(globalThis, name, { configurable: true, value });
afterAll(() => {
  for (const [name, descriptor] of before)
    if (descriptor) Object.defineProperty(globalThis, name, descriptor);
    else Reflect.deleteProperty(globalThis, name);
});
const { DraftRunCard } = await import('./DraftRunCard');

const CWD = '/started-note';
const unserved = globalThis.fetch;
let unmount: (() => Promise<void>) | undefined;
afterEach(async () => {
  await unmount?.();
  globalThis.fetch = unserved;
  invalidate('runs');
});

/** Starts `build` from the card, over a server that answers `/api/run/get` with `read`. */
async function startOver(read: () => Response): Promise<HTMLElement> {
  set(K.workflows(CWD), {
    workflows: [toWorkflow({ workflow: { name: 'build' }, source: 'project' })],
    recommended: [],
    notStartable: [],
  });
  globalThis.fetch = Object.assign(
    async (input: RequestInfo | URL): Promise<Response> =>
      String(input) === '/api/run/start'
        ? Response.json({ startId: 'start-1', status: 'pending', runId: null })
        : String(input) === '/api/run/get'
          ? read()
          : unserved(input),
    { preconnect: unserved.preconnect }
  );
  const mounted = await mount(
    <MemoryRouter>
      <DraftRunCard projectId="p1" projectCwd={CWD} />
    </MemoryRouter>
  );
  unmount = mounted.unmount;
  const press = (label: string): Promise<void> =>
    act(async () =>
      [...mounted.container.querySelectorAll('button')]
        .find(button => button.textContent?.includes(label))
        ?.click()
    );
  await press('Start a new run');
  await press('Start run');
  await settle();
  await settle();
  return mounted.container;
}

test('a start that waits says for what and links to no run, until it is one', async () => {
  let begun = false;
  const root = await startOver(() =>
    Response.json(begun ? { kind: 'run' } : { kind: 'start', waits: ['Served hold line.'] })
  );
  expect(root.textContent).toContain('Served hold line.');
  expect(root.querySelector('a')).toBeNull();

  begun = true;
  await act(async () => invalidate('runs'));
  await settle();
  expect(root.textContent).not.toContain('Served hold line.');
  expect(root.querySelector('a')?.getAttribute('href')).toBe('/console/p/p1/r/start-1');
});

test('a start that ended without a run says how', async () => {
  const error = 'Served refusal.';
  const root = await startOver(() =>
    Response.json({ error, refusal: { code: 'unknown_run', message: error } }, { status: 404 })
  );
  expect(root.textContent).toContain(error);
  expect(root.querySelector('a')).toBeNull();
});

test('a workflow only on the branch is named with why, beside the base branch and its last fetch', async () => {
  const why = 'Served reason.';
  set(K.workflows(CWD), {
    workflows: [toWorkflow({ workflow: { name: 'build' }, source: 'project' })],
    recommended: [],
    notStartable: [{ name: 'mine', reason: 'branch_only', message: why }],
    definitions: {
      checkout: CWD,
      base: 'origin/served-base',
      remote: 'origin',
      commit: 'c0ffee',
      uncommitted: [],
      fetchedAt: '2026-01-02T03:04:05.000Z',
    },
  });
  const mounted = await mount(
    <MemoryRouter>
      <DraftRunCard projectId="p1" projectCwd={CWD} />
    </MemoryRouter>
  );
  unmount = mounted.unmount;
  const root = mounted.container;
  await act(async () => root.querySelector('button')?.click());
  expect(root.textContent).toContain(`mine: ${why}`);
  expect(root.textContent).toContain('origin/served-base');
  expect(root.querySelector('time')?.dateTime).toBe('2026-01-02T03:04:05.000Z');
});
