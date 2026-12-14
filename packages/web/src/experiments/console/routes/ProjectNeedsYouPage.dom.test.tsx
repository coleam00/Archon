/**
 * The Needs you tab mounted and pressed: a row opens and closes its ask section as its child, and
 * the filter bar's controls take the filter away, and a row whose asks were all answered stays
 * in place until dismissed. The static renders in
 * `ProjectNeedsYouPage.test.tsx` cover what a first paint shows.
 */
import { afterEach, expect, test } from 'bun:test';
import { act } from 'react';
import { Link, MemoryRouter, Route, Routes } from 'react-router';
import { installDom } from '../factory/test-dom.test-helpers';
import type { AttentionEntry, ItemAsk, StoppedEntry } from '../primitives/run';
import { invalidate, set } from '../store/cache';
import { K } from '../store/keys';

const { mount: mountTree, settle } = await installDom();
// Loaded after the window exists: react-dom reads it when it loads.
const { ProjectNeedsYouPage } = await import('./ProjectNeedsYouPage');
const { NeedsYouPage } = await import('./NeedsYouPage');

function ask(ref: string, key: string): ItemAsk {
  return {
    kind: 'attention',
    ref,
    project: { key: 'acme/web', codebaseId: 'web', name: 'web' },
    item: { id: `id-${key}`, projectKey: 'acme/web', key },
    priority: false,
    revision: 1,
    labels: {},
    pausedAt: null,
    message: `Question on ${key}`,
    form: 'select',
    options: [{ id: 'land', label: 'Land it', does: 'Lands it.', cost: 'Nothing.' }],
    recommendation: { option: 'land', why: 'It fits.' },
  };
}

let unmount: (() => Promise<void>) | undefined;
afterEach(async () => {
  await unmount?.();
  unmount = undefined;
  for (const prefix of ['projects', 'board', 'runs', 'forge-titles']) invalidate(prefix);
});

async function mount(
  path: string,
  asks: ItemAsk[] = [ask('ask:a', 'issue-198'), ask('ask:c', 'issue-200')],
  entries: AttentionEntry[] = []
): Promise<HTMLElement> {
  // The project's list, as the server selects it for `?project=web`.
  const listed = {
    runs: [],
    stuck: [],
    asks,
    entries,
    answerRefusals: {},
    // Every listed item is held open, as the server says, so Dismiss shows only once a refetch
    // has taken an item off the list.
    itemIds: new Set(asks.flatMap(listed => (listed.item === undefined ? [] : [listed.item.id]))),
    refs: new Set<string>(),
    degraded: [],
  };
  set(K.projectAttention('web'), listed);
  // The install's page, here with one project's items.
  set(K.runsAttention, listed);
  set(K.projects, []);
  set(K.boardOrders('web'), []);
  const mounted = await mountTree(
    <MemoryRouter initialEntries={[path]}>
      {/* Another project's tab, reached in the same page as the rail's links reach it. */}
      <Link data-to-docs to="/console/p/docs/needs-you" />
      <Routes>
        <Route path="/console/needs-you" element={<NeedsYouPage />} />
        <Route path="/console/p/:projectId/needs-you" element={<ProjectNeedsYouPage />} />
      </Routes>
    </MemoryRouter>
  );
  unmount = mounted.unmount;
  return mounted.container;
}

async function press(element: Element | null | undefined): Promise<void> {
  expect(element).toBeTruthy();
  await act(async () => (element as HTMLElement).click());
}

const rowsIn = (root: HTMLElement): string[] =>
  [...root.querySelectorAll('[data-needs-row]')]
    .map(row => row.getAttribute('data-item-key') ?? '')
    .sort();

test.each(['/console/needs-you', '/console/p/web/needs-you'])(
  'on %s a row opens its ask with its answer control, and closes it again',
  async path => {
    const root = await mount(path);
    const row = root.querySelector('[data-item-key="issue-198"]');
    const header = row?.querySelector('button[aria-expanded]');
    expect(header?.getAttribute('aria-expanded')).toBe('false');
    expect(row?.querySelector('[data-needs-child]')).toBeNull();

    await press(header);
    expect(header?.getAttribute('aria-expanded')).toBe('true');
    const child = row?.querySelector('[data-needs-child]');
    expect(child?.querySelector('[data-ask-ref="ask:a"] button')).not.toBeNull();
    expect(header?.getAttribute('aria-controls')).toBe(child?.id ?? 'missing');
    // The other row stays closed.
    expect(root.querySelector('[data-item-key="issue-200"] [data-needs-child]')).toBeNull();

    await press(header);
    expect(header?.getAttribute('aria-expanded')).toBe('false');
    // Hidden, not removed: an answer being written in it is still there when the row reopens.
    expect(child?.isConnected).toBe(true);
    expect(child?.hasAttribute('hidden')).toBe(true);
    await press(header);
    expect(child?.isConnected).toBe(true);
    expect(child?.hasAttribute('hidden')).toBe(false);
  }
);

test('Show all takes the filter away: every item shows and the bar goes', async () => {
  const root = await mount('/console/p/web/needs-you?item=198');
  expect(rowsIn(root)).toEqual(['issue-198']);
  await press(root.querySelector('[data-filter-clear]'));
  expect(rowsIn(root)).toEqual(['issue-198', 'issue-200']);
  expect(root.querySelector('[data-filter-bar]')).toBeNull();
});

test('removing one of two filters leaves the other in the bar', async () => {
  const root = await mount('/console/p/web/needs-you?item=198,200');
  expect(rowsIn(root)).toEqual(['issue-198', 'issue-200']);
  await press(root.querySelector('[data-item-filter="198"] a'));
  expect(rowsIn(root)).toEqual(['issue-200']);
  expect(root.querySelector('[data-item-filter="198"]')).toBeNull();
  expect(root.querySelector('[data-filter-bar] [data-item-filter="200"]')).not.toBeNull();
});

/**
 * Stubs the server for an answer to ask:a: the answer post succeeds, and the attention list it
 * refetches holds only ask:c. Any other request fails the test.
 */
function stubAnswerServer(): { gets: () => number; restore: () => void } {
  const originalFetch = globalThis.fetch;
  let attentionGets = 0;
  globalThis.fetch = Object.assign(
    async (input: RequestInfo | URL) => {
      const path = String(input);
      if (path === '/api/attention/answer')
        return Response.json({ ref: 'ask:a', action: 'answer', unchanged: false, settled: false });
      if (path === '/api/runs/attention?project=web') {
        attentionGets += 1;
        return Response.json({
          runs: [],
          items: [ask('ask:c', 'issue-200')],
          answerRefusals: {},
          lines: {},
        });
      }
      throw new Error(`Unexpected request ${path}`);
    },
    { preconnect: originalFetch.preconnect }
  );
  return {
    gets: () => attentionGets,
    restore: () => {
      globalThis.fetch = originalFetch;
    },
  };
}

/** Answers ask:a from its open row, then waits until the refetched list (without it) is shown. */
async function answerAskA(root: HTMLElement, server: { gets: () => number }): Promise<void> {
  const row = root.querySelector('[data-item-key="issue-198"]');
  const header = row?.querySelector('button[aria-expanded]');
  if (header?.getAttribute('aria-expanded') === 'false') await press(header);
  await press(root.querySelector('[data-ask-ref="ask:a"] button'));
  // Dismiss shows only once the refetched list no longer holds the item.
  const dismissShown = (): boolean =>
    [...root.querySelectorAll('button')].some(button => button.textContent === 'Dismiss');
  for (let tick = 0; tick < 20 && !dismissShown(); tick++)
    await act(async () => {
      await new Promise(resolve => setTimeout(resolve, 0));
    });
  expect(server.gets()).toBeGreaterThan(0);
  expect(dismissShown()).toBe(true);
}

test('answering the only ask in a row keeps the row, open under its #N, until it is dismissed', async () => {
  const server = stubAnswerServer();
  try {
    const root = await mount('/console/p/web/needs-you');
    const header = root.querySelector('[data-item-key="issue-198"] button[aria-expanded]');
    await press(header);
    await answerAskA(root, server);

    expect(rowsIn(root)).toEqual(['issue-198', 'issue-200']);
    // The same header, still mounted and still open: the row was not rebuilt.
    expect(header?.isConnected).toBe(true);
    expect(header?.getAttribute('aria-expanded')).toBe('true');
    expect(header?.textContent).toContain('#198');
    const row = root.querySelector('[data-item-key="issue-198"]');
    expect(row?.querySelector('[data-needs-child] [data-ask-ref="ask:a"]')?.textContent).toContain(
      'Answered: Land it'
    );
    expect(row?.querySelector('[data-suggested]')).toBeNull();
    const sections = [...root.querySelectorAll('[data-item-asks]')];
    expect(sections.every(section => section.closest('[data-needs-row]') !== null)).toBe(true);
    expect(root.querySelector('[role="status"]')?.textContent).toMatch(/^1\b/);

    const dismiss = [...(row?.querySelectorAll('button') ?? [])].find(
      button => button.textContent === 'Dismiss'
    );
    await press(dismiss);
    expect(rowsIn(root)).toEqual(['issue-200']);
  } finally {
    server.restore();
  }
});

test('the item filter applies to a row whose asks were all answered', async () => {
  const server = stubAnswerServer();
  try {
    const root = await mount('/console/p/web/needs-you?item=198,200');
    await answerAskA(root, server);
    expect(rowsIn(root)).toEqual(['issue-198', 'issue-200']);
    await press(root.querySelector('[data-item-filter="198"] a'));
    expect(rowsIn(root)).toEqual(['issue-200']);
  } finally {
    server.restore();
  }
});

test('after a reload the attention list alone decides the rows', async () => {
  const server = stubAnswerServer();
  try {
    const root = await mount('/console/p/web/needs-you');
    await answerAskA(root, server);
    expect(rowsIn(root)).toEqual(['issue-198', 'issue-200']);
    await unmount?.();
    unmount = undefined;
    const reloaded = await mount('/console/p/web/needs-you', [ask('ask:c', 'issue-200')]);
    expect(rowsIn(reloaded)).toEqual(['issue-200']);
  } finally {
    server.restore();
  }
});

test("moving to another project's tab leaves the asks answered here behind", async () => {
  const server = stubAnswerServer();
  try {
    const root = await mount('/console/p/web/needs-you');
    await answerAskA(root, server);
    expect(rowsIn(root)).toEqual(['issue-198', 'issue-200']);
    // The server lists nothing for docs.
    set(K.projectAttention('docs'), {
      runs: [],
      stuck: [],
      asks: [],
      entries: [],
      answerRefusals: {},
      itemIds: new Set<string>(),
      refs: new Set<string>(),
      degraded: [],
    });
    set(K.boardOrders('docs'), []);
    await press(root.querySelector('[data-to-docs]'));
    expect(rowsIn(root)).toEqual([]);
    expect(root.textContent).toContain('Nothing needs you in this project.');
  } finally {
    server.restore();
  }
});

/** A stopped item on `key`, and what its stop recorded. */
function stopped(
  runId: string,
  key: string,
  stop: Partial<StoppedEntry['stop']> & { workflow: string; outcome?: string }
): StoppedEntry {
  const { workflow, outcome = null, ...facts } = stop;
  return {
    ref: `stopped:${runId}`,
    kind: 'stopped',
    project: { key: 'acme/web', codebaseId: 'web', name: 'web' },
    item: { id: `id-${key}`, projectKey: 'acme/web', key },
    pausedAt: null,
    stop: {
      stoppedIn: { runId, workflow, outcome },
      summary: null,
      checkout: '/work/web',
      ...facts,
    },
  };
}

const failed = stopped('run-1', 'issue-198', {
  workflow: 'stage-build',
  failed: { error: 'provider stream ended before settled' },
});
const refused = stopped('run-2', 'issue-300', {
  workflow: 'link',
  outcome: 'waiting',
  refused: [
    {
      receiptId: 'receipt-1',
      bindingId: 'b-1',
      workflow: 'attend',
      reason: 'launch_preparation_failed',
      refusedAt: '2026-12-01T10:00:00.000Z',
      binding: {
        file: '/home/triggers/attend.json',
        reason: "workflow 'attend' is not in this project",
        fix: 'archon trigger remove b-1',
      },
    },
    {
      receiptId: 'receipt-1',
      bindingId: 'b-3',
      workflow: 'notify',
      reason: 'checkout_refused',
      refusedAt: '2026-12-01T10:00:00.000Z',
    },
  ],
  handOffIncomplete: [
    {
      file: '/home/triggers/broken.json',
      reason: 'not readable JSON',
      fix: 'fix the JSON in /home/triggers/broken.json or delete it',
    },
  ],
});
const unfollowed = stopped('run-3', 'issue-301', { workflow: 'split', outcome: 'waiting' });
const limited = stopped('run-4', "it's", {
  workflow: 'review',
  outcome: 'findings',
  limit: { name: 'fixes', starts: 2, granted: 1, used: 3, bindingId: 'b-2', workflow: 'fix' },
});
const unknown = stopped('run-5', 'issue-302', {
  workflow: 'land',
  failed: { error: 'connection lost', outcomeUnknown: ['merge'] },
});

const entryLines = (root: HTMLElement, ref: string): string[] =>
  [...root.querySelectorAll(`[data-attention-entry="${ref}"] p`)].map(
    line => line.textContent ?? ''
  );

test('a stopped item says why, links its run and gives what moves it on, and counts', async () => {
  const root = await mount('/console/p/web/needs-you', undefined, [
    failed,
    refused,
    unfollowed,
    limited,
    unknown,
  ]);
  const card = (entry: StoppedEntry) => root.querySelector(`[data-attention-entry="${entry.ref}"]`);
  // The next stage, or the end of the item, each in the item's own project.
  const step = (key: string, workflow = '<workflow>') => [
    `archon workflow run ${workflow} --item '${key}' --cwd '/work/web'`,
    `archon workflow end --item '${key}' --cwd '/work/web' -- <reason>`,
  ];
  for (const [entry, why, commands] of [
    [failed, 'provider stream ended before settled', ['archon workflow run --supersedes run-1']],
    [
      refused,
      "the start of attend was refused (/home/triggers/attend.json: workflow 'attend' is not in this project)",
      [
        'archon trigger inspect receipt-1',
        'archon trigger remove b-1',
        'fix the JSON in /home/triggers/broken.json or delete it',
        // The retry attention names, not a stage started by hand.
        'archon trigger retry --ref stopped:run-2',
        "archon workflow end --item 'issue-300' --cwd '/work/web' -- <reason>",
      ],
    ],
    [unfollowed, 'nothing followed', step('issue-301')],
    [limited, "refused at start limit 'fixes' (3 of 3 starts used)", step("it'\\''s", "'fix'")],
    // Only a resume or an abandon closes it, on the run's page.
    [unknown, 'resume or abandon it on its page', []],
  ] as const) {
    const { runId } = entry.stop.stoppedIn;
    expect(card(entry)?.textContent).toContain(why);
    expect(card(entry)?.querySelector('a')?.getAttribute('href')).toBe(`/console/p/web/r/${runId}`);
    expect([...(card(entry)?.querySelectorAll('code') ?? [])].map(c => c.textContent)).toEqual([
      ...commands,
    ]);
  }
  // A file that does not read may have bound the run's end: a start may be missing.
  expect(card(refused)?.textContent).toContain(
    'its hand-off may be incomplete: /home/triggers/broken.json does not read (not readable JSON)'
  );
  expect(card(failed)?.textContent).toContain('#198');
  // The badge counts what the tab draws: two asks and five stops.
  expect(root.querySelector('[data-needs-count]')?.textContent).toBe('7');
  expect(root.querySelector('[role="status"]')?.textContent).toMatch(/^7\b/);
});

test('a failed run that observes its item says why, offers resume and abandon, and links the run', async () => {
  const {
    stop: _stop,
    kind: _kind,
    ...facts
  } = stopped('run-4', 'issue-302', { workflow: 'inspect' });
  const root = await mount('/console/p/web/needs-you', undefined, [
    {
      ...facts,
      ref: 'run-failed:run-4',
      kind: 'run_failed',
      failure: {
        failedIn: { runId: 'run-4', workflow: 'inspect' },
        failed: { error: "Bash node 'review' failed: the provider refused the request" },
        restart: 'record',
        resumable: true,
      },
    },
  ]);
  const card = root.querySelector('[data-attention-entry="run-failed:run-4"]');
  expect(card?.textContent).toContain('Run failed');
  expect(card?.textContent).toContain(
    "inspect failed: Bash node 'review' failed: the provider refused the request"
  );
  expect(card?.textContent).toContain('No stop on the item shows this failure');
  expect([...(card?.querySelectorAll('button') ?? [])].map(button => button.textContent)).toEqual([
    'Resume',
    'Abandon',
  ]);
  expect([...(card?.querySelectorAll('code') ?? [])].map(code => code.textContent)).toEqual([
    'archon workflow run --supersedes run-4',
  ]);
  expect(card?.querySelector('a')?.getAttribute('href')).toContain('run-4');
});

test("a launch failure on a pull request's head offers only what the engine accepts", async () => {
  const {
    stop: _stop,
    kind: _kind,
    ...facts
  } = stopped('run-6', 'issue-304', { workflow: 'review' });
  const root = await mount('/console/p/web/needs-you', undefined, [
    {
      ...facts,
      ref: 'run-failed:run-6',
      kind: 'run_failed',
      failure: {
        failedIn: { runId: 'run-6', workflow: 'review' },
        failed: { error: 'launch failed before the first node' },
        restart: 'binding',
        resumable: false,
      },
    },
  ]);
  const card = root.querySelector('[data-attention-entry="run-failed:run-6"]');
  expect(card?.textContent).toContain('a new event its binding matches');
  expect([...(card?.querySelectorAll('button') ?? [])].map(button => button.textContent)).toEqual([
    'Abandon',
  ]);
  expect(card?.querySelectorAll('code')).toHaveLength(0);
});

test('a failed run on no item says nothing else shows it', async () => {
  const {
    stop: _stop,
    kind: _kind,
    item: _item,
    ...facts
  } = stopped('run-5', 'issue-303', { workflow: 'nightly' });
  const root = await mount('/console/p/web/needs-you', undefined, [
    {
      ...facts,
      item: undefined,
      ref: 'run-failed:run-5',
      kind: 'run_failed',
      failure: {
        failedIn: { runId: 'run-5', workflow: 'nightly' },
        failed: { error: "Script node 'sync' failed: exit 1" },
        restart: 'record',
        resumable: true,
      },
    },
  ]);
  const card = root.querySelector('[data-attention-entry="run-failed:run-5"]');
  expect(card?.textContent).toContain("nightly failed: Script node 'sync' failed: exit 1");
  expect(card?.textContent).toContain('It ran on no item');
  expect(card?.textContent).not.toContain('No stop on the item');
});

test('the item filter applies to stopped items, and a stop alone is not nothing open', async () => {
  const root = await mount('/console/p/web/needs-you?item=300', undefined, [failed, refused]);
  expect(
    [...root.querySelectorAll('[data-attention-entry]')].map(card =>
      card.getAttribute('data-attention-entry')
    )
  ).toEqual(['stopped:run-2']);
  expect(rowsIn(root)).toEqual([]);
  expect(root.querySelector('[data-item-filter="300"]')?.textContent).not.toContain('nothing open');
  expect(root.querySelector('[role="status"]')?.textContent).toMatch(/^1\b/);
});

test('the tab and its badge show what the server lists for the project, a key-only one too', async () => {
  // Shaped as the queue builds an unreadable queued start: the project by its key alone, no
  // codebase id. Only the server's project rule places it, so the tab must not filter again.
  const unreadable = {
    kind: 'unreadable_start',
    ref: 'unreadable-start:request-1',
    project: { key: '_cwd/scratch', codebaseId: null, name: 'scratch' },
    priority: false,
    revision: 1,
    labels: {},
    pausedAt: null,
    start: { requestId: 'request-1', resource: 'build', hostId: 'host-1', behind: 1 },
  };
  const withdraw = 'withdraw it: archon trigger withdraw request-1';
  const originalFetch = globalThis.fetch;
  const asked: string[] = [];
  globalThis.fetch = Object.assign(
    async (input: RequestInfo | URL) => {
      const path = String(input);
      asked.push(path);
      if (path === '/api/runs/attention?project=web')
        return Response.json({
          runs: [],
          items: [unreadable],
          answerRefusals: {},
          lines: { [unreadable.ref]: [withdraw] },
        });
      throw new Error(`Unexpected request ${path}`);
    },
    { preconnect: originalFetch.preconnect }
  );
  try {
    const root = await mount('/console/p/web/needs-you', []);
    await act(async () => {
      invalidate(K.projectAttention('web'));
      await new Promise(resolve => setTimeout(resolve, 10));
    });
    expect(asked).toContain('/api/runs/attention?project=web');
    expect(entryLines(root, unreadable.ref)).toEqual([withdraw]);
    expect(root.querySelector('[data-needs-count]')?.textContent).toBe('1');
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test('a project with only a stopped item is not empty', async () => {
  const root = await mount('/console/p/web/needs-you', [], [unfollowed]);
  expect(root.textContent).not.toContain('Nothing needs you');
  expect(root.querySelector('[data-attention-entry="stopped:run-3"]')).not.toBeNull();
});

const minutesAgo = (minutes: number): string =>
  new Date(Date.now() - minutes * 60_000).toISOString();
const stalledCall = (stream: string, title: string) => ({
  streamId: stream,
  nodeId: stream,
  provider: 'codex',
  toolCallId: `call-${stream}`,
  name: 'shell',
  title,
  startedAt: minutesAgo(50),
  lastProgressAt: minutesAgo(45),
  raisedAt: minutesAgo(15),
  thresholdMs: 1_800_000,
});
const STALLED_CALLS = [stalledCall('inspect', 'bun test'), stalledCall('security', 'bun audit')];
const STALLED_ENTRIES = STALLED_CALLS.map(
  (open): AttentionEntry => ({
    ref: `run-9:${open.streamId}`,
    kind: 'stalled',
    project: { key: 'acme/web', codebaseId: 'web', name: 'web' },
    item: undefined,
    pausedAt: open.raisedAt,
    stall: {
      run: {
        id: 'run-9',
        workflow: 'review',
        parentRunId: null,
        fanOut: null,
        context: { artifactsDir: null, transcript: null, workingPath: null, branch: null },
        node: open.nodeId,
      },
      quietSince: open.lastProgressAt,
      calls: [open],
    },
  })
);
/** Answers a read of the stalled run as `run` has it, and keeps the body of each end-turn request. */
function serveStalledRun(run: object): { bodies: string[]; restore: () => void } {
  const bodies: string[] = [];
  const originalFetch = globalThis.fetch;
  globalThis.fetch = Object.assign(
    async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = input instanceof Request ? input.url : String(input);
      if (url.endsWith('/end-turn')) {
        bodies.push(String(init?.body));
        return Response.json({ success: true, message: 'Recorded for inspect, security.' });
      }
      return Response.json({
        run: {
          id: 'run-9',
          workflow_name: 'review',
          codebase_id: 'web',
          status: 'running',
          started_at: minutesAgo(60),
          metadata: { tool_call_attention: STALLED_CALLS },
          ...run,
          nodes: [],
          known_paths: [],
        },
        events: [],
      });
    },
    { preconnect: originalFetch.preconnect }
  );
  return {
    bodies,
    restore: () => {
      globalThis.fetch = originalFetch;
    },
  };
}

const pressIn = async (card: Element | undefined, text: string): Promise<void> => {
  await press([...(card?.querySelectorAll('button') ?? [])].find(b => b.textContent === text));
  await settle();
};

test("each stalled stream is a card with its open calls, and its action ends all of the run's stalled turns", async () => {
  const { bodies, restore } = serveStalledRun({});
  try {
    const root = await mount('/console/p/web/needs-you', [], STALLED_ENTRIES);
    const cards = [...root.querySelectorAll('[data-attention-entry]')];
    expect(cards.length).toBe(2);
    const [inspect] = cards;
    for (const fact of ['inspect', '45 min', 'shell: bun test', 'running 50 min'])
      expect(inspect?.textContent).toContain(fact);
    expect(root.textContent).not.toContain('archon workflow');
    expect(root.textContent).not.toMatch(/\d{4}-\d{2}-\d{2}T/);

    await pressIn(inspect, "End the run's stalled turns…");
    // The confirmation names the other card's node too, because it ends that turn as well.
    expect(inspect?.textContent).toContain('inspect, security');
    expect(bodies).toEqual([]);
    await pressIn(inspect, 'Record end-turn request');
    expect(bodies.map(body => JSON.parse(body))).toEqual([
      {
        stalls: STALLED_CALLS.map(({ streamId, toolCallId, raisedAt }) => ({
          streamId,
          toolCallId,
          raisedAt,
        })),
      },
    ]);
  } finally {
    restore();
  }
});

test.each([
  ['cleared', { metadata: { tool_call_attention: [] } }, /cleared/],
  ['was left by an owner that is gone', { owner_observation: 'unreachable' }, /owner is gone/],
])(
  'a card whose stall %s since it was drawn says so and sends nothing',
  async (_case, run, says) => {
    const { bodies, restore } = serveStalledRun(run);
    try {
      const root = await mount('/console/p/web/needs-you', [], STALLED_ENTRIES);
      const card = root.querySelector('[data-attention-entry]') ?? undefined;
      const buttons = card?.querySelectorAll('button').length;
      await pressIn(card, "End the run's stalled turns…");
      expect(card?.querySelector('[role="status"]')?.textContent).toMatch(says);
      // No confirmation opened, so there is nothing to press that would send a request.
      expect(card?.querySelectorAll('button').length).toBe(buttons);
      expect(bodies).toEqual([]);
    } finally {
      restore();
    }
  }
);
