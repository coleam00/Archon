import { afterEach, expect, test } from 'bun:test';
import { act } from 'react';
import { MemoryRouter, Route, Routes } from 'react-router';
import { installDom } from '../factory/test-dom.test-helpers';
import { shortRunId } from '../lib/format';
import { toRun, type RunsAttention, type StuckRun } from '../primitives/run';
import { invalidate, reload, set } from '../store/cache';
import { K } from '../store/keys';

const { mount, settle } = await installDom();
globalThis.ResizeObserver ??= class {
  observe(): void {}
  unobserve(): void {}
  disconnect(): void {}
};
// Loaded after the window exists: react-dom reads it when it loads.
const { RunDetailPage } = await import('./RunDetailPage');

let unmount = async (): Promise<void> => undefined;

afterEach(async () => {
  // First, so no page is left to hear a later file's cache writes.
  await unmount();
  for (const key of ['run', 'artifacts', 'rail', 'health']) invalidate(key);
});

type RawRun = Parameters<typeof toRun>[0];

/** The page of `raw`, while the install's attention list holds `stuck`. */
async function page(raw: Partial<RawRun>, stuck: StuckRun[]): Promise<HTMLElement> {
  const run = toRun({
    id: 'run-1',
    workflow_name: 'build',
    codebase_id: null,
    status: 'running',
    started_at: '2026-12-07T00:00:00.000Z',
    operator_actions: { pause: false },
    ...raw,
  });
  set(K.run('run-1'), { run, events: [], nodes: [], knownPaths: [] });
  set(K.artifacts('run-1'), []);
  set(K.health, { is_docker: true });
  const attention: RunsAttention = {
    runs: [],
    stuck,
    asks: [],
    entries: [],
    answerRefusals: {},
    itemIds: new Set(),
    refs: new Set(),
    degraded: [],
    askedAt: 0,
  };
  set(K.railAttention, attention);
  const mounted = await mount(
    <MemoryRouter initialEntries={['/console/r/run-1']}>
      <Routes>
        <Route path="/console/r/:runId" element={<RunDetailPage />} />
      </Routes>
    </MemoryRouter>
  );
  unmount = mounted.unmount;
  return mounted.container;
}

const stuck = (facts: Partial<StuckRun>): StuckRun => ({
  runId: 'run-1',
  workflow: 'build',
  projectId: null,
  projectName: null,
  itemKey: null,
  label: 'Owner gone',
  reason: 'The process that ran it is gone.',
  command: null,
  resumable: true,
  ...facts,
});

const actions = (root: HTMLElement): string[] =>
  [...root.querySelectorAll('button')]
    .map(button => button.textContent ?? '')
    .filter(text => ['Cancel', 'Resume', 'Abandon', 'Continue'].includes(text));

test('a run whose owner is gone offers on its page what its Needs you card offers', async () => {
  const root = await page({}, [stuck({ runId: 'another-run', label: 'Other' }), stuck({})]);
  expect(root.querySelector('header')?.textContent).toContain('Owner gone');
  expect(actions(root)).toEqual(['Resume', 'Abandon']);
});

test('an admitted start no process runs is not shown as running, and cannot be resumed', async () => {
  const command = 'archon trigger execute run-1 --host h1';
  const root = await page({ status: 'pending' }, [stuck({ resumable: false, command })]);
  expect(root.querySelector('header')?.textContent).not.toContain('Running');
  expect(root.querySelector('header')?.textContent).toContain(command);
  expect(actions(root)).toEqual(['Abandon']);
});

test('a run an older version paused at a removed gate opens, and asks for repair instead of an approval', async () => {
  const root = await page(
    {
      status: 'paused',
      // What a gate an older version stored looks like: the server reports it, never reads it.
      metadata: {
        approval: { nodeId: 'review', message: 'Ship it?' },
      } as unknown as RawRun['metadata'],
      attention: {
        kind: 'unreadable',
        runId: 'run-1',
        reason: 'removed_approval_gate',
        detail: 'paused by an older version at an approval gate, which 0.20 removed',
      },
    },
    []
  );
  expect(root.querySelector('header')?.textContent).toContain('Repair needed');
  expect(root.textContent).not.toMatch(/approve|reject|resume/i);
  expect(actions(root)).toEqual(['Cancel']);
});

test('a parent blocked on sub-runs links each one on its page, and offers only Cancel', async () => {
  const root = await page(
    {
      status: 'paused',
      metadata: {
        wait: {
          owner: 'node',
          nodeId: 'fan',
          kind: 'children',
          pauseId: 'children-1',
          waitingSince: '2026-12-07T00:01:00.000Z',
          childRunIds: ['child-one', 'child-two'],
        },
      } as unknown as RawRun['metadata'],
      attention: {
        kind: 'blocked_on_children',
        runId: 'run-1',
        nodeId: 'fan',
        childRunIds: ['child-one', 'child-two'],
      },
    },
    []
  );
  const links = [...root.querySelectorAll('[data-sub-run]')].map(link => link.getAttribute('href'));
  expect(links).toEqual(['/console/r/child-one', '/console/r/child-two']);
  expect(actions(root)).toEqual(['Cancel']);
  expect(root.textContent).toContain('continues by itself when its sub-runs finish');
  expect(root.querySelectorAll('[data-sub-runs]')).toHaveLength(1);
  expect(root.textContent).not.toMatch(/approve|reject|respond|--ref/i);
});

test('a list that could not be read again does not hide the question the run asks now', async () => {
  const root = await page(
    {
      status: 'paused',
      attention: {
        kind: 'attention',
        runId: 'run-1',
        nodeId: 'review',
        message: 'Ship it?',
        occurrence: 'p2',
        ref: 'run-1:p2',
        form: 'approval',
        options: [{ id: 'approve' }, { id: 'reject' }],
      },
      metadata: {
        wait: {
          owner: 'node',
          nodeId: 'review',
          kind: 'attention',
          waitingSince: '2026-12-07T00:01:00.000Z',
          message: 'Ship it?',
          pauseId: 'p2',
          form: 'approval',
        },
      } as unknown as RawRun['metadata'],
    },
    [stuck({})]
  );
  expect(root.textContent).not.toContain('Ship it?');
  await act(() => reload(K.railAttention, () => Promise.reject(new Error('offline'))));
  expect(root.querySelector('header')?.textContent).not.toContain('Owner gone');
  expect(root.textContent).toContain('Ship it?');
});

test("a refused cancel stays on its own run's page when the operator opens another run", async () => {
  set(K.run('child-one'), {
    run: toRun({
      id: 'child-one',
      workflow_name: 'build',
      codebase_id: null,
      status: 'paused',
      started_at: '2026-12-07T00:00:00.000Z',

      operator_actions: { pause: false },
    }),
    events: [],
    nodes: [],
    knownPaths: [],
  });
  set(K.artifacts('child-one'), []);
  const root = await page(
    {
      status: 'paused',
      attention: {
        kind: 'blocked_on_children',
        runId: 'run-1',
        nodeId: 'fan',
        childRunIds: ['child-one'],
      },
    },
    []
  );
  const message = 'No live owner answered for run run-1.';
  const original = { fetch: globalThis.fetch, confirm: globalThis.confirm };
  globalThis.confirm = () => true;
  globalThis.fetch = Object.assign(
    async (): Promise<Response> =>
      Response.json(
        {
          error: message,
          refusal: { code: 'no_owner_answered', message, runId: 'run-1', next: 'abandon' },
        },
        { status: 409 }
      ),
    { preconnect: original.fetch.preconnect }
  );
  try {
    const cancel = [...root.querySelectorAll('button')].find(b => b.textContent === 'Cancel');
    await act(async () => cancel?.click());
    await settle();
    expect(root.textContent).toContain(message);
    expect(actions(root)).toEqual(['Cancel', 'Abandon']);

    const subRun = root.querySelector<HTMLElement>('[data-sub-run="child-one"]');
    await act(async () => subRun?.click());
    await settle();
    expect(root.querySelector('header')?.textContent).toContain(shortRunId('child-one'));
    expect(root.textContent).not.toContain(message);
    expect(actions(root)).toEqual(['Cancel']);
  } finally {
    globalThis.fetch = original.fetch;
    globalThis.confirm = original.confirm;
  }
});
