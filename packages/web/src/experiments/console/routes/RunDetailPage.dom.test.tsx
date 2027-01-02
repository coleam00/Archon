import { afterEach, expect, test } from 'bun:test';
import { act } from 'react';
import { MemoryRouter, Route, Routes, useNavigate, type NavigateFunction } from 'react-router';
import { installDom } from '../factory/test-dom.test-helpers';
import { shortRunId } from '../lib/format';
import {
  type AttentionEntry,
  type RunsAttention,
  type StuckRun,
  toDetailRun,
} from '../primitives/run';
import {
  abandonAnswer,
  detailFixture,
  detailRun,
  type DetailRun,
} from '../primitives/run.test-fixtures';
import { toRunEvent, type RunEvent } from '../primitives/event';
import { invalidate, reload, set } from '../store/cache';
import type { getRun } from '../skills/runs';
import { K } from '../store/keys';

const { dom, mount, settle } = await installDom();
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
  for (const key of ['run', 'artifacts', 'attention', 'health']) invalidate(key);
});

/** Puts the run of `raw` in the cache, as a read of it would. */
function cacheRun(raw: Partial<DetailRun>, events: RunEvent[] = []): void {
  const sent = detailRun({
    id: 'run-1',
    workflow_name: 'build',
    codebase_id: null,
    status: 'running',
    started_at: '2026-12-07T00:00:00.000Z',
    ...raw,
  });
  const run = toDetailRun(sent);
  set(K.run(run.id), {
    run,
    events,
    nodes: sent.nodes,
    loopRounds: [],
    knownPaths: [],
    subRuns: sent.sub_runs,
  } satisfies Awaited<ReturnType<typeof getRun>>);
  set(K.artifacts(run.id), { files: [], unreadable: [] });
}

let navigate: NavigateFunction | undefined;

/** Hands the test the router's `navigate`, for a jump the page itself has no link for. */
function Navigator(): null {
  navigate = useNavigate();
  return null;
}

/** Opens a run already in the cache, on the page that is mounted. */
async function open(runId: string): Promise<void> {
  await act(async () => navigate?.(`/console/r/${runId}`));
  await settle();
}

/** The page of `raw`, while the install's attention list holds `stuck` and `entries`. */
async function page(
  raw: Partial<DetailRun>,
  stuck: StuckRun[],
  entries: AttentionEntry[] = [],
  events: RunEvent[] = []
): Promise<HTMLElement> {
  cacheRun(raw, events);
  set(K.health, { is_docker: true });
  const attention: RunsAttention = {
    runs: [],
    stuck,
    asks: [],
    entries,
    answerRefusals: {},
    itemIds: new Set(),
    refs: new Set(),
    degraded: [],
    askedAt: 0,
  };
  set(K.attention, attention);
  const mounted = await mount(
    <MemoryRouter initialEntries={['/console/r/run-1']}>
      <Navigator />
      <Routes>
        <Route path="/console/r/:runId" element={<RunDetailPage />} />
      </Routes>
    </MemoryRouter>
  );
  unmount = mounted.unmount;
  return mounted.container;
}

const ABANDON = {
  action: 'abandon',
  via: 'server',
  command: 'archon workflow abandon --run run-1',
} as const;

const stuck = (facts: Partial<StuckRun>): StuckRun => ({
  runId: 'run-1',
  workflow: 'build',
  projectId: null,
  projectName: null,
  itemKey: null,
  label: 'Owner gone',
  reason: 'running but its owner is gone',
  moves: [
    { action: 'resume', via: 'server', command: 'archon workflow resume --run run-1' },
    ABANDON,
  ],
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

test('a run paused with no wait recorded offers Resume and Abandon on its page', async () => {
  const facts = { label: 'Repair needed', reason: 'paused with no durable wait recorded' };
  const root = await page(
    {
      status: 'paused',
      attention: {
        kind: 'unreadable',
        runId: 'run-1',
        reason: 'paused_without_wait',
        detail: facts.reason,
      },
    },
    [stuck(facts)]
  );
  expect(root.querySelector('header')?.textContent).toContain(facts.reason);
  expect(actions(root)).toEqual(['Resume', 'Abandon']);
});

test('an admitted start no process runs is not shown as running, and cannot be resumed', async () => {
  const command = 'archon start execute run-1 --host h1';
  const root = await page({ status: 'pending' }, [
    stuck({ moves: [{ action: 'execute', via: 'terminal', command }, ABANDON] }),
  ]);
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
      } as unknown as DetailRun['metadata'],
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

test('sub-runs that could not be read are not shown as none', async () => {
  const unread = await page({ sub_runs: null }, []);
  expect(unread.textContent).toContain('sub-runs');
  await unmount();
  const { nodes } = detailFixture.run;
  const none = await page({ sub_runs: [], nodes }, [], [], detailFixture.events.map(toRunEvent));
  expect(none.querySelector('#node-transition-outcome')).not.toBeNull();
  expect(none.textContent).not.toContain('sub-runs');
});

test('the step a run was cancelled in reads as not finished, and as running once it runs again', async () => {
  const started = detailFixture.events
    .map(toRunEvent)
    .filter(event => event.kind === 'node_transition' && event.nodeId === 'outcome')
    .slice(0, 1);
  const nodes: DetailRun['nodes'] = [{ node_id: 'outcome', state: 'running' }];
  const root = await page({ status: 'cancelled', nodes }, [], [], started);
  const row = (): string | null | undefined =>
    root.querySelector('#node-transition-outcome')?.textContent;
  expect(row()).toContain('not finished');
  expect(row()).not.toContain('running');

  await act(async () => cacheRun({ status: 'running', nodes }, started));
  expect(row()).toContain('running');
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
      } as unknown as DetailRun['metadata'],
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

/** The entry of sub-run `id`, whose process on another machine went quiet. */
const quietSubRun = (id: string): AttentionEntry => ({
  kind: 'owner_elsewhere',
  ref: id,
  project: null,
  item: undefined,
  pausedAt: null,
  lines: ['its process ran on far-host', `on far-host: archon workflow resume --run ${id}`],
  run: { id, workflow: 'item' },
});

test("a sub-run whose process on another machine went quiet says so on its page and its parent's", async () => {
  const call = {
    streamId: 's',
    toolCallId: 'c',
    nodeId: 'build',
    provider: 'claude',
    name: 'Bash',
    startedAt: '2026-12-07T00:01:00.000Z',
    lastProgressAt: '2026-12-07T00:01:00.000Z',
    raisedAt: '2026-12-07T00:31:00.000Z',
  };
  const child = await page(
    {
      owner_observation: 'unknown',
      metadata: { tool_call_attention: [call] } as unknown as DetailRun['metadata'],
    },
    [],
    [quietSubRun('run-1')]
  );
  expect(child.textContent).toContain('on far-host: archon workflow resume --run run-1');
  expect(child.textContent).not.toContain('cannot observe');
  // The call its process left open is no stall, as in the list: nobody may be left to end it.
  expect(child.textContent).not.toMatch(/stalled/i);
  await unmount();

  const parent = await page(
    {
      status: 'paused',
      attention: {
        kind: 'blocked_on_children',
        runId: 'run-1',
        nodeId: 'fan',
        childRunIds: ['healthy', 'far-child'],
      },
    },
    [],
    [quietSubRun('far-child')]
  );
  const block = parent.querySelector('[data-sub-runs]')?.textContent;
  expect(block).toContain('may wait until someone acts');
  expect(block).not.toContain('continues by itself');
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
      } as unknown as DetailRun['metadata'],
    },
    [stuck({})]
  );
  expect(root.textContent).not.toContain('Ship it?');
  await act(() => reload(K.attention, () => Promise.reject(new Error('offline'))));
  expect(root.querySelector('header')?.textContent).not.toContain('Owner gone');
  expect(root.textContent).toContain('Ship it?');
});

test("a refused cancel stays on its own run's page when the operator opens another run", async () => {
  set(K.run('child-one'), {
    run: toDetailRun(
      detailRun({
        id: 'child-one',
        workflow_name: 'build',
        codebase_id: null,
        status: 'paused',
        started_at: '2026-12-07T00:00:00.000Z',
      })
    ),
    events: [],
    nodes: [],
    loopRounds: [],
    knownPaths: [],
    subRuns: [],
  } satisfies Awaited<ReturnType<typeof getRun>>);
  set(K.artifacts('child-one'), { files: [], unreadable: [] });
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

/** A run paused at the question `pauseId`. */
const asking = (runId: string, pauseId: string, message: string): Partial<DetailRun> => ({
  id: runId,
  status: 'paused',
  attention: {
    kind: 'attention',
    runId,
    nodeId: 'review',
    message,
    occurrence: pauseId,
    ref: `${runId}:${pauseId}`,
    form: 'approval',
    options: [{ id: 'approve' }, { id: 'reject' }],
  },
});

const answerBox = (root: HTMLElement): HTMLTextAreaElement => {
  const box = root.querySelector('textarea');
  if (box === null) throw new Error('the page shows no answer box');
  return box;
};

async function draft(root: HTMLElement, text: string): Promise<void> {
  const box = answerBox(root);
  // React tracks the value through the prototype setter, so typing goes through it.
  const setValue = Object.getOwnPropertyDescriptor(dom.HTMLTextAreaElement.prototype, 'value')?.set;
  await act(async () => {
    setValue?.call(box, text);
    box.dispatchEvent(new window.Event('input', { bubbles: true }));
  });
  expect(answerBox(root).value).toBe(text);
}

const click = async (root: HTMLElement, label: string): Promise<void> => {
  const button = [...root.querySelectorAll('button')].find(b => b.textContent === label);
  if (button === undefined) throw new Error(`the page offers no ${label}`);
  await act(async () => button.click());
  await settle();
};

test("a draft answer to one run's question is not shown on, or sent with, another run's", async () => {
  cacheRun(asking('run-2', 'p1', 'Delete it?'));
  const root = await page(asking('run-1', 'p1', 'Ship it?'), []);
  await draft(root, 'draft for run-1');

  await open('run-2');
  expect(root.textContent).toContain('Delete it?');
  expect(answerBox(root).value).toBe('');

  const originalFetch = globalThis.fetch;
  const posted: unknown[] = [];
  globalThis.fetch = Object.assign(
    async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
      if (String(input).endsWith('/api/attention/answer'))
        posted.push(JSON.parse(String(init?.body)));
      return Response.json({ error: 'refused by the test' }, { status: 409 });
    },
    { preconnect: originalFetch.preconnect }
  );
  try {
    await click(root, 'approve');
  } finally {
    globalThis.fetch = originalFetch;
  }
  expect(posted).toEqual([{ ref: 'run-2:p1', choose: ['approve'] }]);
});

test("a draft answer does not carry over to the same run's next question", async () => {
  const root = await page(asking('run-1', 'p1', 'Ship it?'), []);
  await draft(root, 'draft for p1');
  await act(async () => cacheRun(asking('run-1', 'p2', 'Delete the branch?')));
  expect(root.textContent).toContain('Delete the branch?');
  expect(answerBox(root).value).toBe('');
});

test('reading the same question again keeps the draft answer', async () => {
  const root = await page(asking('run-1', 'p1', 'Ship it?'), []);
  await draft(root, 'still typing');
  await act(async () => cacheRun(asking('run-1', 'p1', 'Ship it?')));
  expect(answerBox(root).value).toBe('still typing');
});

test("a refused resume stays on its own stuck run's page", async () => {
  cacheRun({ id: 'run-2' });
  const root = await page({}, [stuck({}), stuck({ runId: 'run-2' })]);
  const message = 'Run run-1 cannot be resumed now.';
  const runningRun1 = {
    ...detailFixture,
    run: { ...detailFixture.run, id: 'run-1', status: 'running' },
  };
  const originalFetch = globalThis.fetch;
  globalThis.fetch = Object.assign(
    // Only the resume and the read before it are answered: a failed read of the list would hide
    // that the runs are stuck.
    (input: RequestInfo | URL): Promise<Response> => {
      const path = String(input);
      if (path.endsWith('/resume'))
        return Promise.resolve(Response.json({ error: message }, { status: 409 }));
      if (path === '/api/workflows/runs/run-1') return Promise.resolve(Response.json(runningRun1));
      return new Promise(() => undefined);
    },
    { preconnect: originalFetch.preconnect }
  );
  try {
    await click(root, 'Resume');
    expect(root.textContent).toContain(message);
    await open('run-2');
  } finally {
    globalThis.fetch = originalFetch;
  }
  expect(root.querySelector('header')?.textContent).toContain(shortRunId('run-2'));
  expect(actions(root)).toEqual(['Resume', 'Abandon']);
  expect(root.textContent).not.toContain(message);
});

/** Runs `body` with `answer` serving every request and `asked` collecting refused questions. */
async function askedWith(
  answer: (path: string) => Response | Promise<Response>,
  body: (asked: string[]) => Promise<void>
): Promise<void> {
  const original = { fetch: globalThis.fetch, confirm: globalThis.confirm };
  const asked: string[] = [];
  globalThis.confirm = question => {
    asked.push(question ?? '');
    return false;
  };
  globalThis.fetch = Object.assign(
    async (input: RequestInfo | URL): Promise<Response> => answer(String(input)),
    { preconnect: original.fetch.preconnect }
  );
  try {
    await body(asked);
  } finally {
    globalThis.fetch = original.fetch;
    globalThis.confirm = original.confirm;
  }
}

const detailWith = (open_restart: DetailRun['open_restart']): Response =>
  Response.json({
    ...detailFixture,
    run: { ...detailFixture.run, status: 'failed', open_restart },
  });

test("abandon asks with the run's restart as it stands at the click, whatever the page loaded", async () => {
  const today = 'Abandon the build run? It is cancelled and cannot be resumed.';
  const receiptId = 'receipt-1';
  const withdraw = 'archon start withdraw --start';
  // The page reads the run once, before any restart; nothing refreshes it afterwards.
  const root = await page({ status: 'failed' }, []);
  let answer = (): Response => detailWith(undefined);
  await askedWith(
    () => answer(),
    async asked => {
      await click(root, 'Abandon');
      answer = () =>
        detailWith({
          startId: 'run-2',
          receiptId,
          status: 'pending',
          runId: null,
          withdrawCommand: `${withdraw} run-2`,
        });
      await click(root, 'Abandon');
      answer = () =>
        detailWith({
          startId: 'run-2',
          receiptId,
          status: 'queued',
          runId: 'run-2',
          withdrawCommand: `${withdraw} run-2`,
        });
      await click(root, 'Abandon');
      answer = () =>
        detailWith({ startId: 'run-2', receiptId, status: 'admitted', runId: 'run-2' });
      await click(root, 'Abandon');
      answer = () => Response.json({ error: 'database is locked' }, { status: 500 });
      await click(root, 'Abandon');
      expect(asked.slice(0, 4)).toEqual([
        today,
        `${today} Its restart (run-2) still waits to start and will run. To drop it: ${withdraw} run-2`,
        `${today} Its restart (run-2) still waits to start and will run. To drop it: ${withdraw} run-2`,
        `${today} Its restart run-2 keeps running.`,
      ]);
      // A read that failed never asks as if no restart were open.
      expect(asked[4]).toStartWith(`${today} The console could not check whether a restart`);
      expect(asked[4]).toContain('database is locked');
      expect(actions(root)).toEqual(['Resume', 'Abandon']);
    }
  );
});

const admittedRestart = {
  startId: 'run-2',
  receiptId: 'receipt-1',
  status: 'admitted',
  runId: 'run-2',
} as const;
const queuedRestart = {
  ...admittedRestart,
  status: 'queued',
  withdrawCommand: 'archon start withdraw --start run-2',
} as const;

/** The failed run as a read answers it, without events: the page reads provider events from here too. */
const failedAs = (over: Partial<DetailRun>): Response =>
  Response.json({ run: detailRun({ status: 'failed', ...over }), events: [] });
const closed = 'nothing is left to do for this failure';

test.each([
  [
    'its restart was made',
    { by: 'restart', of: 'run-1', restart: admittedRestart },
    "Not resumed. Its restart (run-2) is already doing this run's work again",
    'Its restart, run-2, is under way.',
  ],
  [
    'its restart was queued',
    { by: 'restart', of: 'run-1', restart: queuedRestart },
    'Not resumed. Its restart (run-2) is open and waits to start',
    'Its restart (run-2) waits to start.',
  ],
  [
    'a superseding run started',
    { by: 'run', runId: 'run-3' },
    "Not resumed. Run run-3 is already doing this run's work again",
    "Run run-3 is doing this run's work again.",
  ],
  [
    'a superseding start was queued',
    { by: 'start', start: queuedRestart },
    'Not resumed. A superseding start (run-2) waits to start',
    'A superseding start (run-2) waits to start.',
  ],
] as const)(
  'Resume on a page read before %s starts nothing, and the page then names it',
  async (_case, repair, refusal, note) => {
    const root = await page({ status: 'failed' }, []);
    expect(actions(root)).toEqual(['Resume', 'Abandon']);
    const paths: string[] = [];
    await askedWith(
      path => {
        paths.push(path);
        return failedAs({ repair });
      },
      async () => {
        await click(root, 'Resume');
        await settle();
      }
    );
    expect(paths).toContain('/api/workflows/runs/run-1');
    expect(paths).not.toContain('/api/run/resume');
    expect(root.textContent).toContain(refusal);
    expect(root.textContent).toContain(note);
    expect(actions(root)).toEqual(['Abandon']);
  }
);

test('Resume on a page read before the work was finished elsewhere starts nothing and says why', async () => {
  const root = await page({ status: 'failed' }, []);
  expect(actions(root)).toEqual(['Resume', 'Abandon']);
  const paths: string[] = [];
  await askedWith(
    path => {
      paths.push(path);
      return failedAs({ failure_closed: closed });
    },
    async () => {
      await click(root, 'Resume');
      await settle();
    }
  );
  expect(paths).toContain('/api/workflows/runs/run-1');
  expect(paths).not.toContain('/api/run/resume');
  expect(root.textContent).toContain(`Not resumed: ${closed}`);
  expect(actions(root)).toEqual(['Abandon']);
});

test('Resume starts nothing when the console cannot check what does its work again', async () => {
  const root = await page({ status: 'failed' }, []);
  const paths: string[] = [];
  await askedWith(
    path => {
      paths.push(path);
      return Response.json({ error: 'database is locked' }, { status: 500 });
    },
    () => click(root, 'Resume')
  );
  expect(paths).toContain('/api/workflows/runs/run-1');
  expect(paths).not.toContain('/api/run/resume');
  expect(root.textContent).toContain('Not resumed: the console could not check');
  expect(root.textContent).toContain('database is locked');
});

/** What the page shows of a failed run that `repair` repaired, once its own heartbeat reads `next`. */
async function afterRepair(
  repair: DetailRun['repair'],
  next: Partial<DetailRun>
): Promise<Awaited<ReturnType<typeof page>>> {
  // Only the page's own heartbeat is kept, so the test beats it instead of waiting 30s.
  const beats: (() => void)[] = [];
  const original = globalThis.setInterval;
  globalThis.setInterval = Object.assign((handler: () => void, ms?: number) => {
    if (ms === 30000) beats.push(handler);
    return original(() => undefined, 2 ** 30);
  }, original) as typeof setInterval;
  try {
    const root = await page({ status: 'failed', repair }, []);
    expect(actions(root)).toEqual(['Abandon']);
    await askedWith(
      () => failedAs(next),
      async () => {
        await act(async () => beats.forEach(beat => beat()));
        await settle();
      }
    );
    return root;
  } finally {
    globalThis.setInterval = original;
  }
}

test.each([
  [
    'its restart is cancelled',
    { by: 'restart', of: 'run-1', restart: admittedRestart },
    { run_failed: true },
  ],
  ['a superseding run is cancelled', { by: 'run', runId: 'run-3' }, { run_failed: true }],
  // This run's own failure ended with that, and its work is still to do.
  ['a superseding run fails', { by: 'run', runId: 'run-3' }, { run_failed: false }],
] as const)(
  "a failed run's page offers Resume again by itself once %s",
  async (_case, repair, metadata) => {
    expect(actions(await afterRepair(repair, { metadata }))).toEqual(['Resume', 'Abandon']);
  }
);

test("a failed run's page says by itself that nothing is left once a superseding run completes", async () => {
  const root = await afterRepair({ by: 'run', runId: 'run-3' }, { failure_closed: closed });
  expect(root.textContent).toContain(closed);
  expect(root.textContent).not.toContain('run-3');
  expect(actions(root)).toEqual(['Abandon']);
});

test('abandon asks nothing about a run whose page was left before the server answered', async () => {
  cacheRun({ id: 'run-2', status: 'failed' });
  const root = await page({ status: 'failed' }, []);
  let answered: (response: Response) => void = () => undefined;
  await askedWith(
    path =>
      new Promise(resolve => {
        if (path === '/api/workflows/runs/run-1') answered = resolve;
      }),
    async asked => {
      await click(root, 'Abandon');
      await open('run-2');
      answered(detailWith(undefined));
      await settle();
      expect(asked).toEqual([]);
    }
  );
});

test("what an abandon left behind stays on an owner-gone run's page once it reads cancelled, until dismissed", async () => {
  const warning = 'Retained checkout for run run-1: descendants could not all be accounted for.';
  const root = await page({}, [stuck({})]);
  const original = { fetch: globalThis.fetch, confirm: globalThis.confirm };
  let status: DetailRun['status'] = 'running';
  globalThis.confirm = () => true;
  globalThis.fetch = Object.assign(
    async (input: RequestInfo | URL): Promise<Response> => {
      const path = String(input);
      if (path === '/api/run/abandon') {
        status = 'cancelled';
        return Response.json(abandonAnswer({ cascadeFailures: 2, cleanupWarnings: [warning] }));
      }
      if (path === '/api/workflows/runs/run-1')
        return Response.json({ ...detailFixture, run: { ...detailFixture.run, status } });
      if (path.startsWith('/api/runs/attention'))
        return Response.json({ runs: [], items: [], answerRefusals: {}, lines: {} });
      return new Promise(() => undefined);
    },
    { preconnect: original.fetch.preconnect }
  );
  try {
    await click(root, 'Abandon');
    await settle();
    expect(root.querySelector('header')?.textContent).toContain('Cancelled');
    expect(actions(root)).toEqual([]);
    expect(root.textContent).toContain('2 sub-run(s) could not be stopped');
    expect(root.textContent).toContain(warning);
    await click(root, 'Dismiss');
    expect(root.textContent).not.toContain(warning);
  } finally {
    globalThis.fetch = original.fetch;
    globalThis.confirm = original.confirm;
  }
});
