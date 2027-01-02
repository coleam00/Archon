import { beforeEach, expect, test } from 'bun:test';
import { act } from 'react';
import { MemoryRouter, Route, Routes } from 'react-router';
import { smallGraph } from '../factory/__fixtures__/small-pack';
import { installDom } from '../factory/test-dom.test-helpers';
import type { CapacityListResult, CapacitySetResult } from '../skills/capacity';
import { invalidate, set } from '../store/cache';
import { K } from '../store/keys';
import { capacitySetLines, PackSetupPage } from './PackSetupPage';

const { dom, mount, settle } = await installDom();

const holder = { runId: 'run-1', workflowName: 'check' };
const waiting = { requestId: 'run-2', hostId: 'host', workflowName: 'check', rank: 'new' as const };
/** What `GET /api/capacity/list` answers now. */
let listed: CapacityListResult;
/** What `POST /api/capacity/set` answers. */
let answer: () => Response;
let posted: unknown[];
let capacityReads: number;
/** When set, `GET /api/capacity/list` answers only once it resolves. */
let capacityLoaded: Promise<void> | null;

beforeEach(() => {
  invalidate(K.capacity);
  // The page's other reads come from the cache; only the capacity operations are served.
  set(K.packGraph('p1', 'small'), {
    ...smallGraph,
    capacity: [{ resource: 'checks', stages: ['check'], declared: 2 }],
  });
  listed = {
    attempts: [],
    resources: [
      {
        resource: 'checks',
        limit: 1,
        source: 'install_config',
        holders: [holder],
        waiters: [],
        items: null,
        queued: [waiting],
      },
      {
        resource: 'elsewhere',
        limit: 3,
        source: 'start',
        holders: [],
        waiters: [],
        queued: [],
        items: null,
      },
    ],
  };
  posted = [];
  capacityReads = 0;
  capacityLoaded = null;
  globalThis.fetch = Object.assign(
    async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
      const path = String(input);
      if (path === '/api/capacity/list') {
        capacityReads += 1;
        await capacityLoaded;
        return Response.json(listed);
      }
      if (path === '/api/capacity/set' && init?.method?.toUpperCase() === 'POST') {
        posted.push(JSON.parse(String(init.body)));
        return answer();
      }
      return Response.json({ error: `not served: ${path}` }, { status: 404 });
    },
    { preconnect: globalThis.fetch.preconnect }
  );
});

async function page() {
  const mounted = await mount(
    <MemoryRouter initialEntries={['/p1/small']}>
      <Routes>
        <Route path=":projectId/:pack" element={<PackSetupPage />} />
      </Routes>
    </MemoryRouter>
  );
  await settle();
  return mounted;
}

const row = (container: HTMLElement, resource: string): HTMLElement => {
  const found = container.querySelector<HTMLElement>(`[data-resource="${resource}"]`);
  if (!found) throw new Error(`No row for ${resource}`);
  return found;
};

async function setTo(within: HTMLElement, value: string): Promise<void> {
  const input = within.querySelector('input');
  const button = within.querySelector('button');
  if (!input || !button) throw new Error('No capacity control');
  // React tracks the value through the prototype setter; set it there so onChange fires.
  const setter = Object.getOwnPropertyDescriptor(dom.HTMLInputElement.prototype, 'value')?.set;
  await act(async () => {
    setter?.call(input, value);
    input.dispatchEvent(new dom.Event('input', { bubbles: true }) as unknown as Event);
  });
  await act(async () => button.click());
  await settle();
}

test("the page shows each resource as capacity list reads it: the pack's, then the install's others", async () => {
  const { container, unmount } = await page();
  const checks = row(container, 'checks');
  expect(checks.querySelector('[data-held]')?.textContent).toBe('1');
  expect(checks.querySelector('[data-limit]')?.textContent).toBe('1');
  expect(checks.querySelector('[data-queued]')?.textContent).toBe('1');
  expect(checks.textContent).toContain('install config');
  expect(checks.textContent).toContain('the binding declares 2');
  expect(checks.querySelector('[data-holder="run-1"]')?.textContent).toContain('check');
  expect(checks.querySelector('[data-waiting="run-2"]')?.textContent).toContain('host');
  expect(container.textContent).toContain('Other resources on this install');
  expect(row(container, 'elsewhere').querySelector('[data-limit]')?.textContent).toBe('3');
  await unmount();
});

test('a resource only paused runs wait for shows how many, and names them in the order they go', async () => {
  const since = '2026-12-28T21:39:22.000Z';
  const waiters = ['run-b', 'run-a'].map(runId => ({ runId, workflowName: 'check', since }));
  listed = {
    attempts: [],
    resources: [
      {
        resource: 'checks',
        limit: 1,
        source: 'start',
        holders: [],
        waiters,
        queued: [],
        items: null,
      },
    ],
  };
  const { container, unmount } = await page();
  const checks = row(container, 'checks');
  expect(checks.querySelector('[data-held]')?.textContent).toBe('0');
  expect(checks.querySelector('[data-waiters]')?.textContent).toBe('2');
  const shown = [...checks.querySelectorAll('[data-waiter]')].map(waiter => waiter.textContent);
  expect(shown).toEqual(['waits to continue: check run-b', 'waits to continue: check run-a']);
  await unmount();
});

test('Set writes the limit through the capacity operation, says what it did, and reads the capacity again', async () => {
  answer = () =>
    Response.json({
      resource: 'checks',
      limit: 4,
      previous: 1,
      items: null,
      drainedHosts: ['host'],
      refusedStarts: [],
      retryingStarts: [],
      failures: [],
      slot: {
        resource: 'checks',
        limit: 4,
        source: 'install_config',
        holders: [holder, { runId: 'run-2', workflowName: 'check' }],
        waiters: [],
        items: null,
        queued: [],
      },
      undrainedHosts: [],
    } satisfies CapacitySetResult);
  const { container, unmount } = await page();
  const reads = capacityReads;
  listed = {
    attempts: [],
    resources: [
      {
        resource: 'checks',
        limit: 4,
        source: 'install_config',
        holders: [holder, { runId: 'run-2', workflowName: 'check' }],
        waiters: [],
        items: null,
        queued: [],
      },
    ],
  };
  await setTo(row(container, 'checks'), '4');
  expect(posted).toEqual([{ resource: 'checks', limit: 4 }]);
  expect(capacityReads).toBeGreaterThan(reads);
  const checks = row(container, 'checks');
  expect(checks.querySelector('[data-limit]')?.textContent).toBe('4');
  expect(checks.querySelector('[data-held]')?.textContent).toBe('2');
  expect(checks.textContent).toContain('Saved: checks runs 4 at once (was 1).');
  await unmount();
});

test('a limit that loads after mount fills the untouched field, and Set without an edit writes nothing', async () => {
  set(K.packGraph('p1', 'small'), {
    ...smallGraph,
    capacity: [{ resource: 'checks', stages: ['check'], declared: 1 }],
  });
  listed = {
    attempts: [],
    resources: [
      {
        resource: 'checks',
        limit: 2,
        source: 'install_config',
        holders: [holder],
        waiters: [],
        items: null,
        queued: [],
      },
    ],
  };
  let load = (): void => undefined;
  capacityLoaded = new Promise(resolve => {
    load = resolve;
  });
  const { container, unmount } = await page();
  const field = (): HTMLInputElement | null => row(container, 'checks').querySelector('input');
  expect(field()?.value).toBe('1');
  await act(async () => {
    load();
  });
  await settle();
  const checks = row(container, 'checks');
  expect(checks.querySelector('[data-limit]')?.textContent).toBe('2');
  expect(field()?.value).toBe('2');
  const button = checks.querySelector('button');
  expect(button?.disabled).toBe(true);
  await act(async () => button?.click());
  await settle();
  expect(posted).toEqual([]);
  await unmount();
});

test("a refused set shows the refusal's message and reads nothing again", async () => {
  const message = 'limit: Too small: expected number to be >=1';
  answer = () =>
    Response.json({ error: message, refusal: { code: 'input_invalid', message } }, { status: 400 });
  const { container, unmount } = await page();
  const reads = capacityReads;
  await setTo(row(container, 'checks'), '0');
  expect(row(container, 'checks').textContent).toContain(message);
  expect(capacityReads).toBe(reads);
  await unmount();
});

test('a saved limit whose drain failed, or whose starts wait on another host, says so', () => {
  const lines = capacitySetLines({
    resource: 'checks',
    limit: 4,
    previous: null,
    items: null,
    drainedHosts: [],
    retryingStarts: [],
    refusedStarts: [
      {
        startId: 'start-1',
        receiptId: 'r-1',
        bindingId: 'timer',
        hostId: 'server-host',
        workflow: 'hello',
        itemKey: null,
        reason: 'launch_preparation_failed',
        reasonText: 'gone.',
        retryable: true,
        lines: ['the start of hello was refused: gone.', 'start it again: retry r-1'],
      },
    ],
    failures: [
      { hostId: 'server-host', error: 'the queue did not read.' },
      { notRun: true, error: 'the settings conflict.' },
    ],
    slot: {
      resource: 'checks',
      limit: 4,
      source: 'install_config',
      holders: [],
      waiters: [],
      items: null,
      queued: [
        { requestId: 'r', hostId: 'other-host', workflowName: 'check', rank: 'new' },
        { requestId: 's', hostId: 'server-host', workflowName: 'check', rank: 'new' },
      ],
    },
    undrainedHosts: ['other-host'],
  });
  expect(lines[0]).toBe('Saved: checks runs 4 at once.');
  expect(lines[1]).toBe(
    'Refused: the start of hello was refused: gone.; start it again: retry r-1'
  );
  expect(lines[2]).toContain('archon trigger drain --host server-host');
  expect(lines[2]).toEndWith('The cause: the queue did not read.');
  // The line names the operation's `undrainedHosts`; the failed host's retry line covers it.
  expect(lines[3]).toBe(
    'The drain could not run, so no waiting start was drained: the settings conflict.'
  );
  expect(lines[4]).toBe("Starts queued for host(s) other-host wait for that host's own drain.");
  expect(lines).toHaveLength(5);
});
