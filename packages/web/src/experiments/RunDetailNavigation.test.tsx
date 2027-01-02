import { afterAll, afterEach, beforeEach, expect, test } from 'bun:test';
import { Window } from 'happy-dom';
import { act } from 'react';
import { createMemoryRouter, RouterProvider } from 'react-router';
import { set, invalidate } from './console/store/cache';
import { K } from './console/store/keys';
import { detailFixture } from './console/primitives/run.test-fixtures';
import { toDetailRun } from './console/primitives/run';
import { toRunEvent, type LoopRound, type RunEvent } from './console/primitives/event';
import type { Project } from './console/primitives/project';
import type { WorkflowGraphNode } from './console/primitives/workflow-graph';
import type { KnownPath } from './console/lib/run-paths';
import { DETAIL_VIEWS, DETAIL_VIEW_LABELS } from './console/components/StreamToolbar';
import type { getRun } from './console/skills/runs';
import { RunDetailPage } from './console/routes/RunDetailPage';

const dom = new Window({ url: 'http://localhost' });
const globals = {
  window: dom,
  document: dom.document,
  localStorage: dom.localStorage,
  ResizeObserver: dom.ResizeObserver,
  requestAnimationFrame: dom.requestAnimationFrame.bind(dom),
  IS_REACT_ACT_ENVIRONMENT: true,
};
const descriptors = new Map(
  Object.keys(globals).map(key => [key, Object.getOwnPropertyDescriptor(globalThis, key)])
);
for (const [key, value] of Object.entries(globals)) {
  Object.defineProperty(globalThis, key, { configurable: true, writable: true, value });
}
const { createRoot } = await import('react-dom/client');
let root: ReturnType<typeof createRoot> | undefined;
let router: ReturnType<typeof createMemoryRouter>;
const container = document.createElement('div');
const base = '/console/r/run-1';
/** The fixture run records its workflow source, which is where the page reads its graph from. */
const knownPaths: KnownPath[] = [{ kind: 'workflow_source', path: '/captures/run-1' }];
/** An agent step the workflow itself authored, at the top. */
const promptNode: Omit<WorkflowGraphNode, 'id' | 'dependsOn'> = {
  kind: 'prompt',
  loopGroup: null,
  blocks: [],
};
const graphKey = K.runGraph('run-1', '/captures/run-1');
const viewKey = 'archon.console.detailView';
const nodeKey = 'archon.console.runNodeSelection';
const originalFetch = globalThis.fetch;

beforeEach(() => {
  localStorage.clear();
  set(K.run('run-1'), {
    run: toDetailRun(detailFixture.run),
    events: [
      ...detailFixture.events.map(toRunEvent),
      toRunEvent({
        ...detailFixture.events[0],
        id: 'other-event',
        workflow_run_id: 'run-1',
        event_type: 'node_completed',
        data: {},
        created_at: '2026-10-05T10:02:00Z',
        step_name: 'other',
      }),
    ],
    nodes: [...detailFixture.run.nodes, { node_id: 'other', state: 'completed' }],
    loopRounds: [],
    knownPaths,
    subRuns: [],
  } satisfies Awaited<ReturnType<typeof getRun>>);
  set(K.artifacts('run-1'), { files: [], unreadable: [] });
  globalThis.fetch = Object.assign(
    async (input: RequestInfo | URL) => {
      if (String(input).startsWith('/api/workflows/runs/run-1/provider-events?')) {
        return Response.json({ events: [] });
      }
      throw new Error(`Unexpected request: ${String(input)}`);
    },
    { preconnect: originalFetch.preconnect }
  );
  document.body.append(container);
});

afterEach(async () => {
  await act(async () => root?.unmount());
  root = undefined;
  router.dispose();
  container.remove();
  invalidate(K.run('run-1'));
  invalidate(K.artifacts('run-1'));
  invalidate(K.project('project-1'));
  invalidate('run-graph');
  globalThis.fetch = originalFetch;
});

afterAll(async () => {
  await dom.happyDOM.close();
  for (const [key, descriptor] of descriptors) {
    if (descriptor) Object.defineProperty(globalThis, key, descriptor);
    else Reflect.deleteProperty(globalThis, key);
  }
});

async function open(url: string): Promise<void> {
  router = createMemoryRouter(
    [
      { path: '/before', element: <div>Previous page</div> },
      { path: '/console/r/:runId', element: <RunDetailPage /> },
    ],
    { initialEntries: ['/before', url], initialIndex: 1 }
  );
  root = createRoot(container);
  await act(async () => root?.render(<RouterProvider router={router} />));
}

function activeTab(label: string): void {
  const button = [...container.querySelectorAll('button')].find(b =>
    b.textContent?.startsWith(label)
  );
  expect(button?.getAttribute('aria-pressed')).toBe('true');
}

async function tab(label: string): Promise<void> {
  const button = [...container.querySelectorAll('button')].find(b =>
    b.textContent?.startsWith(label)
  );
  if (!button) throw new Error(`Missing tab ${label}`);
  await act(async () => button.click());
}

function query(): URLSearchParams {
  return new URLSearchParams(router.state.location.search);
}

function seedGraph(state: 'pending' | 'completed' | 'failed' = 'pending'): void {
  set(K.run('run-1'), {
    run: { ...toDetailRun(detailFixture.run), projectId: 'project-1' },
    events: detailFixture.events.map(toRunEvent),
    nodes: [...detailFixture.run.nodes, { node_id: 'verify', state }],
    loopRounds: [],
    knownPaths,
    subRuns: [],
  } satisfies Awaited<ReturnType<typeof getRun>>);
  set(K.project('project-1'), {
    id: 'project-1',
    name: 'Project',
    path: '/project',
    kind: 'folder',
    defaultBranch: null,
    repositoryUrl: null,
    lastSyncedAt: null,
    itemPacks: [],
    duplicateOf: null,
    problem: null,
  } satisfies Project);
  set(graphKey, [
    { ...promptNode, id: 'outcome', dependsOn: [] },
    { ...promptNode, id: 'verify', dependsOn: ['outcome'] },
  ] satisfies WorkflowGraphNode[]);
}

const retryReads = {
  run: {
    key: K.run('run-1'),
    path: '/api/workflows/runs/run-1',
    success: {
      ...detailFixture,
      run: { ...detailFixture.run, codebase_id: 'project-1', known_paths: knownPaths },
    },
  },
  graph: {
    key: graphKey,
    path: '/api/workflows/runs/run-1/graph',
    success: {
      nodes: [{ ...promptNode, id: 'outcome', dependsOn: [] }],
    },
  },
};

for (const [name, { key, path, success }] of Object.entries(retryReads)) {
  test.each(['cold', 'cached'] as const)(
    `Retry recovers a %s ${name} read in place`,
    async state => {
      seedGraph();
      if (state === 'cold') invalidate(key);
      const otherFetch = globalThis.fetch;
      let attempts = 0;
      const pending = Promise.withResolvers<Response>();
      globalThis.fetch = Object.assign(
        async (input: RequestInfo | URL, init?: RequestInit) => {
          if (String(input) !== path) return otherFetch(input, init);
          ++attempts;
          return attempts === 1
            ? Response.json({ error: `${name} unavailable` }, { status: 503 })
            : pending.promise;
        },
        { preconnect: originalFetch.preconnect }
      );

      await open(`${base}?view=graph&node=`);
      if (state === 'cached') await act(async () => invalidate(key));

      const drawn = (): Element | null => container.querySelector('button[title^="outcome ·"]');
      const alert = container.querySelector<HTMLElement>('[role="alert"]');
      expect(alert?.textContent).toContain(`${name} unavailable`);
      if (state === 'cached' || name !== 'run')
        expect(container.querySelector('header')).not.toBeNull();
      if (state === 'cached') expect(drawn()).not.toBeNull();
      const retry = alert?.querySelector('button');
      expect(retry?.textContent).toBe('Retry');
      await act(async () => retry?.click());
      expect(attempts).toBe(2);
      expect(container.querySelector('[role="alert"]')?.textContent).toContain(
        `${name} unavailable`
      );
      await act(async () => pending.resolve(Response.json(success)));
      expect(container.querySelector('[role="alert"]')).toBeNull();
      expect(drawn()).not.toBeNull();
      activeTab('Graph');
    }
  );
}

test('the Graph tab of a run in no project says so and asks for no graph', async () => {
  // The default fetch throws on a graph request, which the tab would show as an alert.
  await open(`${base}?view=graph&node=`);
  expect(container.textContent).toContain('This run has no project.');
  expect(container.querySelector('[role="alert"]')).toBeNull();
});

/** Holds the run's first load until the returned function answers it. */
function delayRunLoad(): () => Promise<void> {
  invalidate(K.run('run-1'));
  const providerFetch = globalThis.fetch;
  let respond: ((response: Response) => void) | undefined;
  const response = new Promise<Response>(resolve => {
    respond = resolve;
  });
  globalThis.fetch = Object.assign(
    (input: RequestInfo | URL, init?: RequestInit) =>
      String(input) === '/api/workflows/runs/run-1' ? response : providerFetch(input, init),
    { preconnect: originalFetch.preconnect }
  );
  return () => act(async () => respond?.(Response.json(detailFixture)));
}

/** Picks `value` in the select named `label`. */
async function choose(label: string, value: string): Promise<void> {
  const select = container.querySelector<HTMLSelectElement>(`select[aria-label="${label}"]`);
  if (!select) throw new Error(`Missing select ${label}`);
  await act(async () => {
    select.value = value;
    const event = document.createEvent('Event');
    event.initEvent('change', true, true);
    select.dispatchEvent(event);
  });
}

const chooseNode = (value: string): Promise<void> => choose('Filter stream by node', value);

test('tab and node changes push history; Back and Forward restore the URL selection', async () => {
  await open(`${base}?view=log&node=&keep=yes`);
  await tab('Graph');
  expect(query().get('view')).toBe('graph');
  activeTab('Graph');
  await tab('Artifacts');
  expect(query().get('view')).toBe('artifacts');
  expect(container.textContent).toContain('No artifacts written');
  await act(async () => router.navigate(-1));
  activeTab('Graph');
  await act(async () => router.navigate(-1));
  activeTab('Log');
  await chooseNode('outcome');
  expect(query().get('node')).toBe('outcome');
  expect(container.querySelector('#node-transition-other')).toBeNull();
  expect(container.querySelector('#node-transition-outcome')).not.toBeNull();
  expect(query().get('keep')).toBe('yes');
  expect(localStorage.getItem(nodeKey)).toBe('outcome');
  await act(async () => router.navigate(-1));
  expect(container.querySelector('select')?.value).toBe('');
  expect(container.querySelector('#node-transition-other')).not.toBeNull();
  await act(async () => router.navigate(1));
  expect(container.querySelector('select')?.value).toBe('outcome');
});

test('bare links restore Artifacts and the stored node with replace, leaving no extra Back entry', async () => {
  localStorage.setItem(viewKey, 'artifacts');
  localStorage.setItem(nodeKey, 'outcome');
  await open(base);
  activeTab('Artifacts');
  expect(query().get('view')).toBe('artifacts');
  expect(query().get('node')).toBe('outcome');
  await act(async () => router.navigate(-1));
  expect(container.textContent).toBe('Previous page');
});

test.each([...DETAIL_VIEWS])(
  'a shared %s link overrides stored defaults and survives remount',
  async view => {
    localStorage.setItem(viewKey, view === 'log' ? 'graph' : 'log');
    await open(`${base}?view=${view}&node=outcome`);
    activeTab(DETAIL_VIEW_LABELS[view]);
    expect(query().get('node')).toBe('outcome');
    await tab('Log');
    expect(container.querySelector('select')?.value).toBe('outcome');
    await tab('Artifacts');
    const url = router.state.location.pathname + router.state.location.search;
    await act(async () => root?.unmount());
    router.dispose();
    await open(url);
    activeTab('Artifacts');
  }
);

test('an obsolete stored node is reset in the URL without adding history', async () => {
  localStorage.setItem(nodeKey, 'another-workflow');
  await open(base);
  expect(query().get('node')).toBe('');
  expect(container.querySelector('select')?.value).toBe('');
  await act(async () => router.navigate(-1));
  expect(container.textContent).toBe('Previous page');
});

test('keyboard tabs use the same history as toolbar tabs; reselecting the active tab adds no entry', async () => {
  await open(`${base}?view=log&node=`);
  await act(async () => {
    dom.dispatchEvent(new dom.KeyboardEvent('keydown', { key: '2', bubbles: true }));
  });
  activeTab('Graph');
  expect(query().get('view')).toBe('graph');
  await tab('Graph');
  await act(async () => router.navigate(-1));
  activeTab('Log');
});

test('graph node clicks select Log and that node together in one history entry', async () => {
  seedGraph();
  await open(`${base}?view=graph&node=`);
  const button = container.querySelector<HTMLButtonElement>('button[title^="outcome ·"]');
  if (!button) throw new Error('Missing graph node');
  await act(async () => {
    button.click();
    await new Promise<void>(resolve => dom.requestAnimationFrame(() => resolve()));
  });
  activeTab('Log');
  expect(query().get('view')).toBe('log');
  expect(query().get('node')).toBe('outcome');
  expect(container.querySelector('select')?.value).toBe('outcome');
  await act(async () => router.navigate(-1));
  activeTab('Graph');
  expect(query().get('node')).toBe('');
});

test('a linked node survives the initial run load', async () => {
  const respond = delayRunLoad();
  await open(`${base}?view=log&node=outcome`);
  expect(container.textContent).toBe('Loading run…');
  expect(query().get('node')).toBe('outcome');
  await respond();
  expect(container.querySelector('select')?.value).toBe('outcome');
  expect(query().get('node')).toBe('outcome');
});

test('selecting Artifacts remembers the default for a subsequent bare link', async () => {
  await open(`${base}?view=log&node=`);
  await tab('Artifacts');
  await act(async () => root?.unmount());
  router.dispose();
  await open(base);
  activeTab('Artifacts');
  expect(query().get('view')).toBe('artifacts');
});

test.each(['pending', 'completed', 'failed'] as const)(
  'a shared Graph link visibly selects its %s node while retaining topology',
  async state => {
    seedGraph(state);
    await open(`${base}?view=graph&node=verify`);
    expect(query().get('node')).toBe('verify');
    expect(container.querySelector('button[title^="verify ·"]')?.getAttribute('aria-pressed')).toBe(
      'true'
    );
    expect(
      container.querySelector('button[title^="outcome ·"]')?.getAttribute('aria-pressed')
    ).toBe('false');
    expect(container.querySelector('svg path')).not.toBeNull();
    await act(async () => router.navigate(`${base}?view=graph&node=`));
    expect(container.querySelector('button[title^="verify ·"]')?.getAttribute('aria-pressed')).toBe(
      'false'
    );
  }
);

test.each(['link', 'graph click'])(
  'a pending node selected by %s survives until its stream arrives',
  async entry => {
    seedGraph();
    await open(
      `${base}?view=${entry === 'link' ? 'log' : 'graph'}&node=${entry === 'link' ? 'verify' : ''}`
    );
    if (entry === 'graph click') {
      const button = container.querySelector<HTMLButtonElement>('button[title^="verify ·"]');
      if (!button) throw new Error('Missing pending graph node');
      await act(async () => button.click());
    }
    activeTab('Log');
    expect(query().get('node')).toBe('verify');
    expect(container.querySelector('select')?.value).toBe('verify');
    expect(container.querySelector('#node-transition-outcome')).toBeNull();
    await act(async () => {
      set(K.run('run-1'), {
        run: { ...toDetailRun(detailFixture.run), projectId: 'project-1' },
        events: [
          ...detailFixture.events.map(toRunEvent),
          toRunEvent({
            ...detailFixture.events[0],
            id: 'verify-event',
            step_name: 'verify',
          }),
        ],
        nodes: [...detailFixture.run.nodes, { node_id: 'verify', state: 'completed' }],
        loopRounds: [],
        knownPaths,
        subRuns: [],
      } satisfies Awaited<ReturnType<typeof getRun>>);
    });
    expect(query().get('node')).toBe('verify');
    expect(container.querySelector('#node-transition-verify')).not.toBeNull();
    expect(container.querySelector('#node-transition-outcome')).toBeNull();
  }
);

test('an obsolete stored node is validated after a delayed run load', async () => {
  localStorage.setItem(nodeKey, 'another-workflow');
  const respond = delayRunLoad();
  await open(base);
  expect(container.textContent).toBe('Loading run…');
  expect(query().has('node')).toBe(false);
  await respond();
  expect(query().get('node')).toBe('');
  expect(localStorage.getItem(nodeKey)).toBe('');
  await act(async () => router.navigate(-1));
  expect(container.textContent).toBe('Previous page');
});

test('the node named all is distinct from all nodes across graph, log, history and preferences', async () => {
  seedGraph();
  set(graphKey, [
    { ...promptNode, id: 'all', dependsOn: [] },
    { ...promptNode, id: 'outcome', dependsOn: ['all'] },
  ] satisfies WorkflowGraphNode[]);
  set(K.run('run-1'), {
    run: { ...toDetailRun(detailFixture.run), projectId: 'project-1' },
    events: [
      ...detailFixture.events.map(toRunEvent),
      toRunEvent({ ...detailFixture.events[0], id: 'all-event', step_name: 'all' }),
    ],
    nodes: [...detailFixture.run.nodes, { node_id: 'all', state: 'completed' }],
    loopRounds: [],
    knownPaths,
    subRuns: [],
  } satisfies Awaited<ReturnType<typeof getRun>>);
  localStorage.setItem(viewKey, 'graph');
  await open(base);
  expect(query().get('node')).toBe('');
  const graphNode = () => container.querySelector<HTMLButtonElement>('button[title^="all ·"]');
  expect(graphNode()?.getAttribute('aria-pressed')).toBe('false');
  await act(async () => graphNode()?.click());
  activeTab('Log');
  expect(query().get('node')).toBe('all');
  expect(container.querySelector('#node-transition-all')).not.toBeNull();
  expect(container.querySelector('#node-transition-outcome')).toBeNull();
  const select = container.querySelector('select');
  if (!select) throw new Error('Missing node filter');
  expect([...select.options].map(o => o.value)).toEqual(['', 'outcome', 'all']);
  expect(select.value).toBe('all');
  await tab('Graph');
  expect(graphNode()?.getAttribute('aria-pressed')).toBe('true');
  await act(async () => router.navigate(-1));
  activeTab('Log');
  await act(async () => router.navigate(-1));
  expect(graphNode()?.getAttribute('aria-pressed')).toBe('false');
  await act(async () => router.navigate(1));
  activeTab('Log');
  expect(container.querySelector('#node-transition-outcome')).toBeNull();
  await act(async () => root?.unmount());
  router.dispose();
  await open(base);
  expect(query().get('node')).toBe('all');
  expect(container.querySelector('select')?.value).toBe('all');
  await chooseNode('');
  expect(query().get('node')).toBe('');
  expect(container.querySelector('#node-transition-outcome')).not.toBeNull();
  await act(async () => root?.unmount());
  router.dispose();
  await open(base);
  expect(query().get('node')).toBe('');
  expect(container.querySelector('select')?.value).toBe('');
  expect(container.querySelector('#node-transition-all')).not.toBeNull();
  expect(container.querySelector('#node-transition-outcome')).not.toBeNull();
  await chooseNode('all');
  expect(query().get('node')).toBe('all');
  expect(container.querySelector('#node-transition-outcome')).toBeNull();
  await act(async () => root?.unmount());
  router.dispose();
  await open(`${base}?view=graph&node=all`);
  expect(graphNode()?.getAttribute('aria-pressed')).toBe('true');
  await tab('Log');
  expect(container.querySelector('#node-transition-all')).not.toBeNull();
  expect(container.querySelector('#node-transition-outcome')).toBeNull();
});

/** A run whose loop `rounds` failed its one step in round 1 and completed it in round 2. */
function seedLoop(): void {
  seedGraph();
  set(graphKey, [
    { ...promptNode, id: 'rounds', kind: 'loop_group', dependsOn: [], maxIterations: 3 },
    { ...promptNode, id: 'rounds.fix', loopGroup: 'rounds', dependsOn: [] },
  ] satisfies WorkflowGraphNode[]);
  const round = (iteration: number, state: 'completed' | 'failed'): LoopRound => ({
    loop_group_path: [{ groupId: 'rounds', iteration }],
    nodes: [
      { node_id: 'rounds.fix', state, started_at: `2026-10-05T10:0${String(iteration)}:00Z` },
    ],
  });
  const fix = (iteration: number, type: 'completed' | 'failed', text: string): RunEvent =>
    toRunEvent({
      ...detailFixture.events[0],
      id: `fix-${String(iteration)}`,
      event_type: `node_${type}`,
      step_name: 'rounds.fix',
      data: {
        type: 'bash',
        node_output: text,
        invocation: { loopPath: [{ groupId: 'rounds', iteration }] },
      },
      created_at: `2026-10-05T10:0${String(iteration)}:30Z`,
    });
  set(K.run('run-1'), {
    run: { ...toDetailRun(detailFixture.run), projectId: 'project-1' },
    events: [fix(1, 'failed', 'broken'), fix(2, 'completed', 'mended')],
    nodes: [{ node_id: 'rounds.fix', state: 'completed' }],
    loopRounds: [round(1, 'failed'), round(2, 'completed')],
    knownPaths,
    subRuns: [],
  } satisfies Awaited<ReturnType<typeof getRun>>);
}

const fixStep = () => container.querySelector<HTMLButtonElement>('button[title^="rounds.fix ·"]');

test('a click inside a loop selects Log, the step and the round shown in one history entry, and the link opens them', async () => {
  seedLoop();
  // A link with a round opens its loop at that round.
  await open(`${base}?view=graph&node=&loop=rounds&round=1`);
  expect(fixStep()?.title).toBe('rounds.fix · prompt · failed');
  await act(async () => fixStep()?.click());
  activeTab('Log');
  expect(query().toString()).toBe('view=log&node=rounds.fix&loop=rounds&round=1');
  // The log section holds what the step printed in that round, though it failed there.
  expect(container.textContent).toContain('broken');
  expect(container.textContent).not.toContain('mended');
  await act(async () => router.navigate(-1));
  activeTab('Graph');

  // Clearing the round follows the current one again; a round the run never had is dropped.
  const clear = container.querySelector<HTMLButtonElement>('[aria-label="Show every round"]');
  await act(async () => clear?.click());
  expect(query().has('round')).toBe(false);
  await act(async () => router.navigate(`${base}?view=graph&node=&loop=rounds&round=9`));
  expect(query().has('round')).toBe(false);
});

test('a round chosen in the graph shows its states there, and the Log tab shows that round alone', async () => {
  seedLoop();
  await open(`${base}?view=graph&node=`);
  await act(async () => container.querySelector<HTMLElement>('[data-step="rounds"]')?.click());
  expect(fixStep()?.title).toBe('rounds.fix · prompt · completed');
  await choose('Round of rounds', '1');
  expect(fixStep()?.title).toBe('rounds.fix · prompt · failed');

  await tab('Log');
  expect(query().get('node')).toBe('');
  expect(container.textContent).toContain('broken');
  expect(container.textContent).not.toContain('mended');
});
