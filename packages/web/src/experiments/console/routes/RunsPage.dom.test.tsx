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
import { toAttentionRun, type StuckRun } from '../primitives/run';
import {
  abandonAnswer,
  attentionRun,
  detailFixture,
  listedRun,
  type ListedRun,
} from '../primitives/run.test-fixtures';
import { invalidate, reload, set } from '../store/cache';
import { K } from '../store/keys';
import { useDashboardSSE } from '../lib/sse';
import { NO_STARTS } from '../primitives/start';
import { endedRuns, listedStart, olderRun, serveRuns } from './runs-api.test-helpers';

const { titledRun } = activeRuns();
const titledRow = listedRun({
  id: titledRun.id,
  workflow_name: titledRun.workflow,
  codebase_id: titledRun.projectId,
  status: 'running',
  started_at: titledRun.startedAt,
  user_message: titledRun.userMessage,
  item_key: titledRun.itemKey ?? null,
  item_title: titledRun.itemTitle ?? null,
  active_nodes: titledRun.activeNodes,
  progress: titledRun.progress ?? null,
});
const NOTHING_WAITS = { runs: [], stuck: [], entries: [], asks: [], degraded: [] };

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
let served: ReturnType<typeof serveRuns> | undefined;
afterEach(async () => {
  await unmount?.();
  unmount = undefined;
  served?.restore();
  served = undefined;
  dom.localStorage.clear();
  for (const prefix of ['runs', 'attention']) invalidate(prefix);
});

/** The dashboard stream as the console root mounts it, so a frame reaches the page. */
function DashboardStream(): null {
  useDashboardSSE(ignoreRun);
  return null;
}
const ignoreRun = (): void => undefined;

/** Mounts the page over a server that holds `rows` and `starts`, read anew for each request. */
async function mountOver(
  rows: () => readonly ListedRun[],
  url = '/console',
  starts?: Parameters<typeof serveRuns>[1]
): Promise<HTMLElement> {
  await unmount?.();
  served?.restore();
  served = serveRuns(rows, starts);
  set(K.attention, NOTHING_WAITS);
  set(K.projectAttention('p1'), NOTHING_WAITS);
  set(K.projects, []);
  const mounted = await mountTree(
    <MemoryRouter initialEntries={[url]}>
      <DashboardStream />
      <Routes>
        <Route path="/console" element={<RunsPage />} />
        <Route path="/console/p/:projectId" element={<RunsPage />} />
      </Routes>
    </MemoryRouter>
  );
  unmount = mounted.unmount;
  await settle();
  return mounted.container;
}

const mount = (url?: string): Promise<HTMLElement> => mountOver(() => [titledRow], url);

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

test('the page starts compact and offers one details switch', async () => {
  const root = await mount();
  expect(root.querySelectorAll('[role="switch"]')).toHaveLength(1);
  expect(detailsSwitch(root)?.getAttribute('aria-checked')).toBe('false');
  expect(root.textContent).toContain('Show details');
  expect(root.querySelector(`[data-run-id="${titledRun.id}"]`)?.textContent).not.toContain(
    'Cancel'
  );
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
  const root = await mount('/console?demo=1');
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
      String(input).startsWith('/api/dashboard/starts')
        ? Response.json(NO_STARTS)
        : String(input).startsWith('/api/dashboard/runs')
          ? respond()
          : unserved(input),
    { preconnect: unserved.preconnect }
  );
  return () => {
    globalThis.fetch = unserved;
  };
}

/** Mounts the page with only the attention read cached, so the runs feed goes through fetch. */
async function mountBeforeFeed(): Promise<HTMLElement> {
  set(K.attention, { runs: [], stuck: [], entries: [], asks: [], degraded: [] });
  const mounted = await mountTree(
    <MemoryRouter>
      <RunsPage />
    </MemoryRouter>
  );
  unmount = mounted.unmount;
  return mounted.container;
}

test('the filter tabs show no count until the runs feed answers, then show its counts', async () => {
  // The Running tab sends two reads: its active runs, and those that finished just now.
  const answers: ((response: Response) => void)[] = [];
  const restore = serveRunsFeed(
    () =>
      new Promise<Response>(resolve => {
        answers.push(resolve);
      })
  );
  try {
    const root = await mountBeforeFeed();
    await settle();
    expect(filterTabs(root)).toEqual(NO_COUNTS);

    const response = Response.json({
      runs: [
        listedRun({
          id: 'live-run',
          workflow_name: 'implement',
          codebase_id: null,
          status: 'running',
          started_at: '2026-10-12T00:00:00.000Z',
        }),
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
    });
    for (const answer of answers) answer(response.clone());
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
            listedRun({
              id: 'recovered-run',
              workflow_name: 'implement',
              codebase_id: null,
              status: 'running',
              started_at: '2026-10-12T00:00:00.000Z',
            }),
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
  const root = await mountOver(() => []);
  await act(async () =>
    set(K.attention, {
      ...NOTHING_WAITS,
      degraded: [{ type: 'degraded', reason: 'run_unreadable', runId: 'bad' }],
    })
  );
  expect(root.querySelector('[data-waiting-link]')?.textContent).toBe('Needs you');
});

test('an empty list kept after a failed refresh does not read as nothing needing you', async () => {
  const mounted = await mount();
  expect(mounted.querySelector('[data-waiting-link]')?.textContent).toBe('Nothing needs you');
  await act(() => reload(K.attention, () => Promise.reject(new Error('offline'))));
  expect(mounted.querySelector('[data-waiting-link]')?.textContent).toBe('Needs you');
});

test.each(['all', 'web'])(
  'in the %s runs view, a paused question and approval are answered on their own cards, and no banner is drawn',
  async scope => {
    const question = listedRun({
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
    const gate = listedRun({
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
    const project = await mountOver(
      () => [question, gate],
      scope === 'all' ? '/console' : '/console/p/web'
    );
    // A stuck run besides the two: the count says what Needs you lists, not only the paused runs.
    const attention = {
      runs: [question, gate].map(row => toAttentionRun(attentionRun(row))),
      stuck: [{ runId: 'lost' }],
      asks: [],
      entries: [],
      answerRefusals: {},
      degraded: [],
    };
    await act(async () => {
      set(K.attention, attention);
      set(K.projectAttention('web'), attention);
    });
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

const waitingRun = listedRun({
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
});
const ownerGone: StuckRun = {
  runId: 'run-1',
  workflow: 'stage-build',
  projectId: null,
  projectName: null,
  itemKey: null,
  label: 'Owner gone',
  reason: 'running but its owner is gone',
  moves: [
    { action: 'resume', via: 'server', command: 'archon workflow resume --run run-1' },
    { action: 'abandon', via: 'server', command: 'archon workflow abandon --run run-1' },
  ],
};

test.each([
  ['Cards', 'Running', 'running', [ownerGone]],
  ['Rows', 'Running', 'running', [ownerGone]],
  ['Cards', 'Paused', 'paused', []],
] as const)(
  'in %s on the %s tab, what an abandon left behind stays on the page after the run leaves the active runs',
  async (view, tab, status, stuck) => {
    const warning = 'Retained checkout for run run-1: descendants could not all be accounted for.';
    let row: ListedRun = { ...waitingRun, status };
    const root = await mountOver(() => [row]);
    await act(async () => set(K.attention, { ...NOTHING_WAITS, stuck }));
    const original = { fetch: globalThis.fetch, confirm: globalThis.confirm };
    globalThis.confirm = () => true;
    globalThis.fetch = Object.assign(
      async (input: RequestInfo | URL): Promise<Response> => {
        const path = String(input);
        if (path === '/api/run/abandon') {
          row = {
            ...row,
            attention: null,
            status: 'cancelled',
            completed_at: new Date().toISOString(),
          };
          return Response.json(abandonAnswer({ cascadeFailures: 2, cleanupWarnings: [warning] }));
        }
        if (path === '/api/workflows/runs/run-1') return Response.json(detailFixture);
        if (path.startsWith('/api/runs/attention'))
          return Response.json({ runs: [], items: [], answerRefusals: {}, lines: {} });
        if (path.startsWith('/api/dashboard/')) return original.fetch(input);
        throw new Error(`Unexpected request ${path}`);
      },
      { preconnect: original.fetch.preconnect }
    );
    try {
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
      // Neither the tab nor the search decides whether the run ended.
      await press(button('Completed'));
      await search(root, 'nothing like it');
      expect(root.textContent).toContain(warning);
      await press(button('Dismiss'));
      expect(root.textContent).not.toContain(warning);
    } finally {
      globalThis.fetch = original.fetch;
      globalThis.confirm = original.confirm;
    }
  }
);

const runTab = (root: HTMLElement, label: string): Element | undefined =>
  [...root.querySelectorAll('button[aria-pressed]')].find(tab =>
    tab.textContent?.startsWith(label)
  );
const listedIds = (root: HTMLElement): (string | null)[] =>
  [...root.querySelectorAll('[data-run-id]')].map(row => row.getAttribute('data-run-id'));
const pagers = (root: HTMLElement): string[] =>
  [...root.querySelectorAll('nav[aria-label^="Pages"] > span')].map(at => at.textContent ?? '');
const pagerButton = (root: HTMLElement, label: string): Element | undefined =>
  [...root.querySelectorAll('nav[aria-label^="Pages"] button')].find(b => b.textContent === label);

async function open(root: HTMLElement, label: string): Promise<void> {
  await press(runTab(root, label));
  await settle();
}

/** Types into the page's search, one letter at a time, and waits for the answer. */
async function search(root: HTMLElement, text: string): Promise<void> {
  const input = root.querySelector<HTMLInputElement>('[aria-label="Search runs"]');
  const setter = Object.getOwnPropertyDescriptor(dom.HTMLInputElement.prototype, 'value')?.set;
  for (let end = 1; end <= text.length; end++)
    await act(async () => {
      setter?.call(input, text.slice(0, end));
      input?.dispatchEvent(new dom.Event('input', { bubbles: true }) as unknown as Event);
    });
  await act(() => new Promise(resolve => setTimeout(resolve, 300)));
  await settle();
}

test('each tab lists the runs its number counts, behind 50 newer completed runs', async () => {
  const rows = [
    ...endedRuns(50),
    olderRun('old-running', 'running'),
    olderRun('old-pending', 'pending'),
    olderRun('old-paused', 'paused'),
    olderRun('old-failed', 'failed'),
  ];
  const root = await mountOver(() => rows);
  expect(filterTabs(root).slice(0, 3)).toEqual(['Running2', 'Paused1', 'Failed1']);
  expect(listedIds(root).sort()).toEqual(['old-pending', 'old-running']);
  await open(root, 'Paused');
  expect(listedIds(root)).toEqual(['old-paused']);
  await open(root, 'Failed');
  expect(listedIds(root)).toEqual(['old-failed']);
});

test('search asks the server once typing pauses, and finds an older run', async () => {
  const rows = [
    ...endedRuns(50),
    olderRun('old-running', 'running', { item_title: 'Tune the engine' }),
  ];
  const root = await mountOver(() => rows);
  await open(root, 'All');
  expect(listedIds(root)).not.toContain('old-running');
  await search(root, 'tune the');
  expect(listedIds(root)).toEqual(['old-running']);
  const searches = served?.asked.flatMap(query => query.get('search') ?? []);
  expect(searches).toEqual(['tune the']);
});

test('a search with no match in this tab says how many the other tabs hold, and shows them', async () => {
  const rows = [
    ...endedRuns(50),
    olderRun('old-a', 'completed', { user_message: 'rotate the key' }),
    olderRun('old-b', 'failed', { user_message: 'rotate the key' }),
  ];
  const root = await mountOver(() => rows);
  await search(root, 'rotate');
  expect(root.textContent).toContain('No running run matches "rotate". 2 in other tabs.');
  await press([...root.querySelectorAll('button')].find(b => b.textContent === 'Show all'));
  await settle();
  expect(listedIds(root).sort()).toEqual(['old-a', 'old-b']);
});

test('a tab with more than one page offers the rest, and another tab starts at its first', async () => {
  const rows = [...endedRuns(120, 'failed'), ...endedRuns(60)];
  const root = await mountOver(() => rows);
  await open(root, 'Failed');
  expect(pagers(root)).toEqual(['1–50 of 120']);
  for (let page = 0; page < 2; page++) {
    await press(pagerButton(root, 'Older'));
    await settle();
  }
  expect(pagers(root)).toEqual(['101–120 of 120']);
  expect(listedIds(root)).toContain('failed-119');
  expect(pagerButton(root, 'Older')?.hasAttribute('disabled')).toBe(true);
  await press(pagerButton(root, 'Newer'));
  await settle();
  expect(pagers(root)).toEqual(['51–100 of 120']);
  await open(root, 'Completed');
  expect(pagers(root)).toEqual(['1–50 of 60']);
  await open(root, 'Failed');
  expect(pagers(root)).toEqual(['1–50 of 120']);
});

test('a page that no longer exists gives way to the last one', async () => {
  let rows = endedRuns(60, 'failed');
  const root = await mountOver(() => rows);
  await open(root, 'Failed');
  await press(pagerButton(root, 'Older'));
  await settle();
  rows = rows.slice(0, 40);
  await act(async () => invalidate('runs'));
  await settle();
  await settle();
  expect(listedIds(root)).toHaveLength(40);
});

test('the Running tab keeps every run that finished while the page was open, and only those', async () => {
  const live = olderRun('ends-later', 'running');
  let rows: ListedRun[] = [
    ...endedRuns(50),
    live,
    // It started and ended after the page opened, before the first read.
    olderRun('quick', 'completed', { completed_at: new Date(Date.now() + 1000).toISOString() }),
  ];
  const root = await mountOver(() => rows);
  expect(listedIds(root)).toEqual(['ends-later', 'quick']);
  rows = rows.map(run =>
    run === live
      ? { ...live, status: 'cancelled', completed_at: new Date(Date.now() + 1000).toISOString() }
      : run
  );
  await act(async () => invalidate('runs'));
  await settle();
  expect(filterTabs(root)[0]).toBe('Running0');
  expect(root.textContent).toContain('Finished recently');
  expect(listedIds(root).sort()).toEqual(['ends-later', 'quick']);
});

test('the result of an action on a run that stays active is not shown as a closed card', async () => {
  const root = await mountOver(() => [titledRow]);
  await press(detailsSwitch(root));
  const original = { fetch: globalThis.fetch, confirm: globalThis.confirm };
  globalThis.confirm = () => true;
  globalThis.fetch = Object.assign(
    async (input: RequestInfo | URL): Promise<Response> =>
      String(input) === '/api/run/cancel'
        ? Response.json({ runs: [{ stop: 'stopping', cleanupWarnings: [] }] })
        : original.fetch(input),
    { preconnect: original.fetch.preconnect }
  );
  try {
    await press([...root.querySelectorAll('button')].find(b => b.textContent === 'Cancel'));
    await settle();
    await settle();
    expect(root.textContent).toContain('Cancel requested');
    await open(root, 'Completed');
    expect(root.textContent).not.toContain('Cancel requested');
  } finally {
    globalThis.fetch = original.fetch;
    globalThis.confirm = original.confirm;
  }
});

const shownStarts = (root: HTMLElement): (string | null)[] =>
  [...root.querySelectorAll('[data-start-id]')].map(entry => entry.getAttribute('data-start-id'));

test('a start that waits is listed with its reason, and a cue alone makes the same entry its run', async () => {
  const streams: { onmessage: ((event: { data: string }) => void) | null }[] = [];
  const quiet = globalThis.EventSource;
  globalThis.EventSource = class extends quiet {
    constructor(url: string | URL) {
      super(url);
      streams.push(this as (typeof streams)[number]);
    }
  };
  try {
    let rows: ListedRun[] = [];
    let starts = {
      ...NO_STARTS,
      waiting: [listedStart({ id: 'same-id', lines: ['Served reason.'] })],
    };
    const root = await mountOver(
      () => rows,
      '/console',
      () => starts
    );
    expect(shownStarts(root)).toEqual(['same-id']);
    expect(root.querySelector('[data-start-id]')?.textContent).toContain('Served reason.');
    // A start that waits is no run: no counter has it, and nothing links to a page it lacks.
    expect(filterTabs(root)[0]).toBe('Running0');
    expect(root.querySelector('[data-start-id] a')).toBeNull();

    starts = NO_STARTS;
    rows = [olderRun('same-id', 'pending')];
    await act(async () =>
      streams[0]?.onmessage?.({ data: JSON.stringify({ type: 'starts_changed', timestamp: 1 }) })
    );
    await settle();
    await settle();
    expect(shownStarts(root)).toEqual([]);
    expect(listedIds(root)).toEqual(['same-id']);
  } finally {
    globalThis.EventSource = quiet;
  }
});

test('a start that became its run between the two reads is shown once, as the run', async () => {
  const root = await mountOver(
    () => [olderRun('same-id', 'pending')],
    '/console',
    () => ({ ...NO_STARTS, waiting: [listedStart({ id: 'same-id' })] })
  );
  expect(shownStarts(root)).toEqual([]);
  expect(listedIds(root)).toEqual(['same-id']);
});

test('refused starts show with the engine reason: new ones on Running, every open one on Failed', async () => {
  const refused = listedStart({
    id: 'refused-1',
    status: 'refused',
    refusedAt: '2026-10-01T00:00:00.000Z',
    lines: ['Served refusal.'],
  });
  const root = await mountOver(
    () => [],
    '/console',
    query =>
      query.has('refusedAfter')
        ? NO_STARTS
        : { waiting: [], refused: { starts: [refused], total: 1 } }
  );
  expect(shownStarts(root)).toEqual([]);
  await open(root, 'Failed');
  expect(shownStarts(root)).toEqual(['refused-1']);
  expect(root.textContent).toContain('Served refusal.');
});

test('a run whose setup failed shows the error in its row', async () => {
  const root = await mountOver(() => [
    olderRun('no-setup', 'failed', { launch_error: 'postCreate exited 3' }),
  ]);
  await open(root, 'Failed');
  expect(root.querySelector('[data-run-id="no-setup"]')?.textContent).toContain(
    'postCreate exited 3'
  );
});
