/**
 * The Runs page mounted and pressed: the Cards | Rows toggle and the "Show details" switch
 * change the active runs' layout, and this browser remembers both across a remount. The
 * static renders in `RunsPage.test.tsx` cover what a first paint shows.
 */
import { afterAll, afterEach, expect, test } from 'bun:test';
import { act } from 'react';
import { MemoryRouter, Route, Routes } from 'react-router';
import { installDom } from '../factory/test-dom.test-helpers';
import { activeRuns } from '../components/run-views.test-fixtures';
import { toRun } from '../primitives/run';
import { abandonAnswer, detailFixture } from '../primitives/run.test-fixtures';
import { invalidate, reload, set } from '../store/cache';
import { K } from '../store/keys';

const { titledRun } = activeRuns();

const { dom, mount: mountTree, settle } = await installDom();
// Loaded after the window exists: react-dom reads it when it loads.
const { RunsPage } = await import('./RunsPage');

const storage = Object.getOwnPropertyDescriptor(globalThis, 'localStorage');
Object.defineProperty(globalThis, 'localStorage', {
  configurable: true,
  value: dom.localStorage,
});
afterAll(() => {
  if (storage) Object.defineProperty(globalThis, 'localStorage', storage);
  else Reflect.deleteProperty(globalThis, 'localStorage');
});

let unmount: (() => Promise<void>) | undefined;
afterEach(async () => {
  await unmount?.();
  unmount = undefined;
  dom.localStorage.clear();
  invalidate('runs');
});

async function mount(url = '/'): Promise<HTMLElement> {
  await unmount?.();
  set(K.runs('all'), {
    runs: [titledRun],
    total: 1,
    counts: { all: 1, running: 1, paused: 0, failed: 0, cancelled: 0, completed: 0, pending: 0 },
  });
  set(K.railAttention, { runs: [], stuck: [], entries: [], asks: [], degraded: [] });
  const mounted = await mountTree(
    <MemoryRouter initialEntries={[url]}>
      <RunsPage />
    </MemoryRouter>
  );
  unmount = mounted.unmount;
  return mounted.container;
}

async function press(element: Element | null | undefined): Promise<void> {
  expect(element).toBeTruthy();
  await act(async () => (element as HTMLElement).click());
}

const segment = (root: HTMLElement, label: string): HTMLElement | undefined =>
  [...root.querySelectorAll<HTMLElement>('[aria-label="Runs view"] button')].find(
    button => button.textContent === label
  );
const detailsSwitch = (root: HTMLElement): Element | null => root.querySelector('[role="switch"]');
const headings = (root: HTMLElement): string[] =>
  [...root.querySelectorAll('h4')].map(heading => heading.textContent ?? '');
/** Each filter tab as it reads, label then count ("Running3"). */
const filterTabs = (root: HTMLElement): string[] => {
  const running = [...root.querySelectorAll('button')].find(button =>
    button.textContent?.startsWith('Running')
  );
  return [...(running?.parentElement?.querySelectorAll('button') ?? [])].map(
    tab => tab.textContent ?? ''
  );
};

test('the page opens on cards, switches to rows, and keeps rows across a remount', async () => {
  let root = await mount();
  expect(segment(root, 'Cards')?.getAttribute('aria-pressed')).toBe('true');
  expect(root.querySelector('article[data-run-id]')).not.toBeNull();

  await press(segment(root, 'Rows'));
  expect(segment(root, 'Rows')?.getAttribute('aria-pressed')).toBe('true');
  expect(root.querySelector('article')).toBeNull();
  expect(root.querySelector('[data-run-id]')).not.toBeNull();
  expect(root.textContent).toContain('Progress');

  root = await mount();
  expect(segment(root, 'Rows')?.getAttribute('aria-pressed')).toBe('true');
  expect(root.querySelector('article')).toBeNull();
});

test('"Show details" expands the runs in both views and is remembered', async () => {
  let root = await mount();
  expect(root.querySelector('article')?.textContent).not.toContain('Cancel');

  await press(detailsSwitch(root));
  expect(detailsSwitch(root)?.getAttribute('aria-checked')).toBe('true');
  expect(root.querySelector('article')?.textContent).toContain('Cancel');

  await press(segment(root, 'Rows'));
  expect(headings(root)).toEqual(['Steps', 'Last message', 'Run']);
  expect(root.querySelector('[data-run-id]')?.textContent).toContain('Cancel');

  root = await mount();
  expect(detailsSwitch(root)?.getAttribute('aria-checked')).toBe('true');
  expect(headings(root)).toEqual(['Steps', 'Last message', 'Run']);
});

test('the Runs page lists only real runs, whatever its URL asks for', async () => {
  const root = await mount('/?demo=1');
  const shown = [...root.querySelectorAll('[data-run-id]')].map(el =>
    el.getAttribute('data-run-id')
  );
  expect(shown).toEqual([titledRun.id]);
});

/** The tabs before the runs feed has reported any count. */
const NO_COUNTS = ['Running—', 'Paused—', 'Failed—', 'Completed—', 'Cancelled—', 'All—'];

/** Answers the runs feed with `respond` until the returned restore is called; other reads throw. */
function serveRunsFeed(respond: () => Promise<Response>): () => void {
  const unserved = globalThis.fetch;
  globalThis.fetch = Object.assign(
    async (input: RequestInfo | URL): Promise<Response> =>
      String(input).startsWith('/api/dashboard/runs') ? respond() : unserved(input),
    { preconnect: unserved.preconnect }
  );
  return () => {
    globalThis.fetch = unserved;
  };
}

/** Mounts the page with only the attention read cached, so the runs feed goes through fetch. */
async function mountBeforeFeed(): Promise<HTMLElement> {
  set(K.railAttention, { runs: [], stuck: [], entries: [], asks: [], degraded: [] });
  const mounted = await mountTree(
    <MemoryRouter>
      <RunsPage />
    </MemoryRouter>
  );
  unmount = mounted.unmount;
  return mounted.container;
}

test('the filter tabs show no count until the runs feed answers, then show its counts', async () => {
  let answer: (response: Response) => void = () => undefined;
  const restore = serveRunsFeed(
    () =>
      new Promise<Response>(resolve => {
        answer = resolve;
      })
  );
  try {
    const root = await mountBeforeFeed();
    expect(filterTabs(root)).toEqual(NO_COUNTS);

    answer(
      Response.json({
        runs: [
          {
            id: 'live-run',
            workflow_name: 'implement',
            codebase_id: null,
            status: 'running',
            started_at: '2026-10-12T00:00:00.000Z',
          },
        ],
        total: 1,
        counts: {
          all: 1,
          running: 1,
          paused: 0,
          failed: 0,
          cancelled: 0,
          completed: 0,
          pending: 0,
        },
      })
    );
    await settle();
    expect(filterTabs(root)).toEqual([
      'Running1',
      'Paused0',
      'Failed0',
      'Completed0',
      'Cancelled0',
      'All1',
    ]);
  } finally {
    restore();
  }
});

test('the filter tabs show no count when the first runs read fails', async () => {
  const restore = serveRunsFeed(async () => new Response('', { status: 500 }));
  try {
    const root = await mountBeforeFeed();
    await settle();
    expect(root.textContent).toContain('Could not load runs.');
    expect(filterTabs(root)).toEqual(NO_COUNTS);
  } finally {
    restore();
  }
});

test('Retry reads a failed runs feed again, and the error stays until a read succeeds', async () => {
  let healthy = false;
  const restore = serveRunsFeed(async () =>
    healthy
      ? Response.json({
          runs: [
            {
              id: 'recovered-run',
              workflow_name: 'implement',
              codebase_id: null,
              status: 'running',
              started_at: '2026-10-12T00:00:00.000Z',
            },
          ],
          total: 1,
          counts: {
            all: 1,
            running: 1,
            paused: 0,
            failed: 0,
            cancelled: 0,
            completed: 0,
            pending: 0,
          },
        })
      : new Response('', { status: 500 })
  );
  const alert = (root: HTMLElement): HTMLElement | null =>
    root.querySelector<HTMLElement>('[role="alert"]');
  const retry = (root: HTMLElement): HTMLElement | undefined =>
    [...(alert(root)?.querySelectorAll<HTMLElement>('button') ?? [])].find(
      button => button.textContent === 'Retry'
    );
  try {
    const root = await mountBeforeFeed();
    await settle();
    expect(alert(root)?.textContent).toContain('Could not load runs.');

    await press(retry(root));
    await settle();
    expect(alert(root)?.textContent).toContain('Could not load runs.');

    healthy = true;
    await press(retry(root));
    await settle();
    expect(root.textContent).not.toContain('Could not load runs.');
    expect(root.querySelector('[data-run-id="recovered-run"]')).not.toBeNull();
  } finally {
    restore();
  }
});

test('an incomplete attention read with nothing in it does not read as nothing needing you', async () => {
  set(K.railAttention, {
    runs: [],
    stuck: [],
    entries: [],
    asks: [],
    degraded: [{ type: 'degraded', reason: 'run_unreadable', runId: 'bad' }],
  });
  set(K.runs('all'), {
    runs: [],
    total: 0,
    counts: { all: 0, running: 0, paused: 0, failed: 0, cancelled: 0, completed: 0, pending: 0 },
  });
  const mounted = await mountTree(
    <MemoryRouter>
      <RunsPage />
    </MemoryRouter>
  );
  unmount = mounted.unmount;
  expect(mounted.container.querySelector('[data-waiting-link]')?.textContent).toBe('Needs you');
});

test('an empty list kept after a failed refresh does not read as nothing needing you', async () => {
  const mounted = await mount();
  expect(mounted.querySelector('[data-waiting-link]')?.textContent).toBe('Nothing needs you');
  await act(() => reload(K.railAttention, () => Promise.reject(new Error('offline'))));
  expect(mounted.querySelector('[data-waiting-link]')?.textContent).toBe('Needs you');
});

test.each(['all', 'web'])(
  'in the %s runs view, a paused question and approval are answered on their own cards, and no banner is drawn',
  async scope => {
    const run = toRun({
      id: 'question',
      workflow_name: 'rotate-key',
      codebase_id: 'web',
      status: 'paused',
      started_at: '2026-12-01T00:00:00.000Z',
      metadata: {
        wait: {
          owner: 'node',
          nodeId: 'hold',
          kind: 'attention',
          waitingSince: '2026-12-01T00:00:00.000Z',
          message: 'Rotate the key?',
          pauseId: 'p1',
          form: 'approval',
        },
      },
      attention: {
        kind: 'attention',
        runId: 'question',
        nodeId: 'hold',
        message: 'Rotate the key?',
        occurrence: 'p1',
        ref: 'question:p1',
        form: 'select',
        options: [{ id: 'rotate', does: 'Rotates it.' }],
      },
    });
    const gate = toRun({
      id: 'gate',
      workflow_name: 'release',
      codebase_id: 'web',
      status: 'paused',
      started_at: '2026-12-01T00:00:00.000Z',
      metadata: {
        wait: {
          owner: 'node',
          nodeId: 'ship',
          kind: 'attention',
          waitingSince: '2026-12-01T00:00:00.000Z',
          message: 'Ship it?',
          pauseId: 'g1',
          form: 'approval',
        },
      },
      attention: {
        kind: 'attention',
        runId: 'gate',
        nodeId: 'ship',
        message: 'Ship it?',
        occurrence: 'g1',
        ref: 'gate:g1',
        form: 'approval',
        options: [{ id: 'approve' }, { id: 'reject' }],
      },
    });
    const feed = {
      runs: [run, gate],
      total: 2,
      counts: { all: 2, running: 0, paused: 2, failed: 0, cancelled: 0, completed: 0, pending: 0 },
    };
    set(K.runs(scope), feed);
    // A stuck run besides the two: the count says what Needs you lists, not only the paused runs.
    const attention = {
      runs: [run, gate],
      stuck: [{ runId: 'lost' }],
      asks: [],
      entries: [],
      degraded: [],
    };
    set(K.railAttention, attention);
    set(K.projectAttention('web'), attention);
    set(K.projects, []);
    const mounted = await mountTree(
      <MemoryRouter initialEntries={[scope === 'all' ? '/console' : '/console/p/web']}>
        <Routes>
          <Route path="/console" element={<RunsPage />} />
          <Route path="/console/p/:projectId" element={<RunsPage />} />
        </Routes>
      </MemoryRouter>
    );
    unmount = mounted.unmount;
    const project = mounted.container;
    await press(
      [...project.querySelectorAll('button')].find(button =>
        button.textContent?.startsWith('Paused')
      )
    );
    const answers = (root: ParentNode | null): number =>
      [...(root?.querySelectorAll('button') ?? [])].filter(b => b.textContent?.startsWith('rotate'))
        .length;

    expect(project.querySelector('[data-pending-run-id]')).toBeNull();
    expect(project.textContent).not.toContain('Dismiss');
    // The all-projects view links to Needs you with the rail's count; a project has its tab.
    const link = project.querySelector('[data-waiting-link]');
    expect(link?.textContent ?? null).toBe(scope === 'all' ? '3 waiting · Needs you' : null);
    expect(link?.getAttribute('href') ?? null).toBe(scope === 'all' ? '/console/needs-you' : null);
    expect(answers(project.querySelector('[data-run-id="question"]'))).toBe(1);
    const gateCard = project.querySelector('[data-run-id="gate"]');
    expect(
      [...(gateCard?.querySelectorAll('button') ?? [])].map(b => b.textContent)
    ).toContainEqual(expect.stringContaining('approve'));
  }
);

const waitingRun: Parameters<typeof toRun>[0] = {
  id: 'run-1',
  workflow_name: 'stage-build',
  codebase_id: null,
  status: 'paused',
  started_at: '2026-12-01T00:00:00.000Z',
  attention: {
    kind: 'attention',
    runId: 'run-1',
    nodeId: 'ship',
    message: 'Ship it?',
    occurrence: 'g1',
    ref: 'run-1:g1',
    form: 'approval',
    options: [{ id: 'approve' }, { id: 'reject' }],
  },
};
const ownerGone = {
  runId: 'run-1',
  workflow: 'stage-build',
  label: 'Owner gone',
  reason: 'The process that ran it is gone.',
  command: null,
  resumable: true,
};

test.each([
  ['Cards', 'Running', 'running', [ownerGone]],
  ['Rows', 'Running', 'running', [ownerGone]],
  ['Cards', 'Paused', 'paused', []],
] as const)(
  'in %s on the %s tab, what an abandon left behind stays on the page after the run leaves the active runs',
  async (view, tab, status, stuck) => {
    const warning = 'Retained checkout for run run-1: descendants could not all be accounted for.';
    const counts = {
      all: 1,
      running: 0,
      paused: 0,
      failed: 0,
      cancelled: 0,
      completed: 0,
      pending: 0,
    };
    set(K.runs('all'), { runs: [toRun({ ...waitingRun, status })], total: 1, counts });
    set(K.railAttention, { runs: [], stuck, entries: [], asks: [], degraded: [] });
    const original = { fetch: globalThis.fetch, confirm: globalThis.confirm };
    globalThis.confirm = () => true;
    globalThis.fetch = Object.assign(
      async (input: RequestInfo | URL): Promise<Response> => {
        const path = String(input);
        if (path === '/api/run/abandon')
          return Response.json(abandonAnswer({ cascadeFailures: 2, cleanupWarnings: [warning] }));
        if (path === '/api/workflows/runs/run-1') return Response.json(detailFixture);
        if (path.startsWith('/api/runs/attention'))
          return Response.json({ runs: [], items: [], answerRefusals: {}, lines: {} });
        if (path.startsWith('/api/dashboard/runs')) {
          const run = {
            ...waitingRun,
            attention: null,
            status: 'cancelled',
            completed_at: new Date().toISOString(),
          };
          return Response.json({ runs: [run], total: 1, counts });
        }
        throw new Error(`Unexpected request ${path}`);
      },
      { preconnect: original.fetch.preconnect }
    );
    try {
      const mounted = await mountTree(
        <MemoryRouter>
          <RunsPage />
        </MemoryRouter>
      );
      unmount = mounted.unmount;
      const root = mounted.container;
      const button = (label: string): Element | undefined =>
        [...root.querySelectorAll('button')].find(each => each.textContent?.startsWith(label));
      await press(segment(root, view));
      await press(button(tab));
      await press(button('Abandon'));
      await settle();
      await settle();
      expect(button('Abandon')).toBeUndefined();
      expect(root.textContent).toContain('2 sub-run(s) could not be stopped');
      expect(root.textContent).toContain(warning);
      await press(button('Dismiss'));
      expect(root.textContent).not.toContain(warning);
    } finally {
      globalThis.fetch = original.fetch;
      globalThis.confirm = original.confirm;
    }
  }
);
