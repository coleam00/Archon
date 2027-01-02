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
import { displayItemKey } from '../lib/item-key';
import type {
  AttentionEntry,
  ItemAsk,
  RefusedStartEntry,
  RunFailedEntry,
  StoppedEntry,
} from '../primitives/run';
import {
  abandonAnswer,
  detailFixture,
  detailRun,
  type DetailRun,
} from '../primitives/run.test-fixtures';
import { invalidate, set } from '../store/cache';
import { K } from '../store/keys';

const { mount: mountTree, settle } = await installDom();
// Loaded after the window exists: react-dom reads it when it loads.
const { ProjectNeedsYouPage } = await import('./ProjectNeedsYouPage');
const { NeedsYouPage } = await import('./NeedsYouPage');

function ask(ref: string, key: string): ItemAsk {
  return {
    kind: 'ask',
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
  for (const prefix of ['projects', 'board', 'runs', 'attention', 'forge-titles'])
    invalidate(prefix);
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
    askedAt: 0,
  };
  set(K.projectAttention('web'), listed);
  // The install's page, here with one project's items.
  set(K.attention, listed);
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

/** A stopped item on `key`, with the lines the server sent for it. */
function stopped(
  runId: string,
  key: string,
  workflow: string,
  lines: string[],
  restartable = false,
  resumable = false
): StoppedEntry {
  return {
    ref: `stopped:${runId}`,
    kind: 'stopped',
    project: { key: 'acme/web', codebaseId: 'web', name: 'web' },
    item: { id: `id-${key}`, projectKey: 'acme/web', key },
    pausedAt: null,
    lines,
    stoppedIn: { runId, workflow },
    restartable,
    resumable,
  };
}

/** A failed run no stop shows, with the lines the server sent for it. */
function runFailed(
  runId: string,
  workflow: string,
  resumable: boolean,
  lines: string[],
  restart: RunFailedEntry['restart'] = 'record'
): RunFailedEntry {
  return {
    ref: `run-failed:${runId}`,
    kind: 'run_failed',
    project: { key: 'acme/web', codebaseId: 'web', name: 'web' },
    item: { id: `id-${runId}`, projectKey: 'acme/web', key: 'issue-302' },
    pausedAt: null,
    lines,
    failedIn: { runId, workflow },
    resumable,
    restart,
    timer: undefined,
  };
}

// The CLI's own lines (`attentionItemWithoutRunLines`), as the server sends them.
const failed = stopped(
  'run-1',
  'issue-198',
  'stage-build',
  [
    'stage-build failed: provider stream ended before settled',
    'it cannot be resumed: its worktree or container was removed or is being removed',
    'to clear this, start it again from its record, which runs every step again, the completed ones too, and closes this once it completes: archon workflow restart --run run-1',
  ],
  true
);
const refused = stopped('run-2', 'issue-300', 'link', [
  "link ended as 'waiting'; a start it caused was refused",
  'the start of attend (binding b-1) was refused before launch at 2026-12-01T10:00:00.000Z: no default AI provider is set',
  'set one: archon ai default <provider>',
  'once that is fixed, start it again from its recorded start: archon start retry --start receipt-1 (a start a run caused starts again only while its trigger file is unchanged since the refusal)',
  'see the refusal: archon start inspect receipt-1',
]);
const unfollowed = stopped('run-3', 'issue-301', 'split', [
  "split ended as 'waiting'; no step followed it",
]);
const limited = stopped('run-4', "it's", 'review', [
  "review ended as 'findings'; its start of fix was refused at start limit 'fixes': 3 of 3 starts used",
]);
const unknown = stopped('run-5', 'issue-302', 'land', [
  'land failed: connection lost',
  'the outcome of merge is unknown, so nothing continues it by itself',
]);

const entryLines = (root: HTMLElement, ref: string): string[] =>
  [...root.querySelectorAll(`[data-attention-entry="${ref}"] p`)].map(
    line => line.textContent ?? ''
  );

test("a stopped item prints the server's lines as they came, links its run, and counts", async () => {
  const root = await mount('/console/p/web/needs-you', undefined, [
    failed,
    refused,
    unfollowed,
    limited,
    unknown,
  ]);
  for (const entry of [failed, refused, unfollowed, limited, unknown]) {
    const card = root.querySelector(`[data-attention-entry="${entry.ref}"]`);
    expect(entryLines(root, entry.ref)).toEqual(entry.lines);
    expect(card?.querySelector('a')?.getAttribute('href')).toBe(
      `/console/p/web/r/${entry.stoppedIn.runId}`
    );
  }
  expect(root.querySelector(`[data-attention-entry="${failed.ref}"]`)?.textContent).toContain(
    '#198'
  );
  // Only the stop whose text offers a restart from its record has the button.
  for (const entry of [failed, refused, unfollowed, limited, unknown])
    expect(
      [...root.querySelectorAll(`[data-attention-entry="${entry.ref}"] button`)].map(
        button => button.textContent
      )
    ).toEqual(entry === failed ? ['Restart'] : []);
  // The badge counts what the tab draws: two asks and five stops.
  expect(root.querySelector('[data-needs-count]')?.textContent).toBe('7');
  expect(root.querySelector('[role="status"]')?.textContent).toMatch(/^7\b/);
});

test("a failed run prints the server's lines, links the run and offers what the engine accepts", async () => {
  const resumable = runFailed('run-6', 'inspect', true, [
    "inspect failed: Bash node 'review' failed: the provider refused the request",
    'no stop on the item shows this failure; a later step on it that completes clears it',
    'to clear this, fix what its error names, then resume it; a resume keeps its own workflow files and any installed pack as they were at its start, so a fix in those needs a new start; its completed steps are kept and not repeated, except an always_run step, one whose input changed, one you name with --rerun <step> because what it recorded is out of date, or the steps of a loop round that did not finish: archon workflow resume --run run-6',
    'or start it again from its record, which runs every step again, the completed ones too, and closes this once it completes: archon workflow restart --run run-6',
  ]);
  // A run on a pull request's head: its restart is from its binding, which no button takes.
  const retired = runFailed(
    'run-7',
    'review',
    false,
    ['review failed: launch failed before the first node'],
    'binding'
  );
  const root = await mount('/console/p/web/needs-you', undefined, [resumable, retired]);
  const buttons = (entry: RunFailedEntry) =>
    [...(root.querySelectorAll(`[data-attention-entry="${entry.ref}"] button`) ?? [])].map(
      button => button.textContent
    );
  for (const entry of [resumable, retired]) {
    expect(entryLines(root, entry.ref)).toEqual(entry.lines);
    expect(
      root.querySelector(`[data-attention-entry="${entry.ref}"] a`)?.getAttribute('href')
    ).toBe(`/console/p/web/r/${entry.failedIn.runId}`);
  }
  expect(buttons(resumable)).toEqual(['Resume', 'Restart', 'Abandon']);
  expect(buttons(retired)).toEqual(['Abandon']);
});

test('a timer that failed more than once is one card that says how often', async () => {
  const timer = {
    sourceInstanceId: 'reports',
    bindingId: 'nightly',
    count: 3,
    firstFailedAt: '2026-12-01T10:00:00.000Z',
    lastFailedAt: '2026-12-03T10:00:00.000Z',
  };
  const entry = {
    ...runFailed('run-8', 'nightly', true, ['nightly failed 3 times since 2026-12-01']),
    ref: 'run-failed:timer:reports:nightly',
    item: undefined,
    timer,
  };
  const once = {
    ...runFailed('run-9', 'hourly', true, ['hourly failed']),
    timer: { ...timer, count: 1 },
  };
  const root = await mount('/console/p/web/needs-you', undefined, [entry, once]);
  const heading = (ref: string) =>
    root.querySelector(`[data-attention-entry="${ref}"]`)?.textContent;
  expect(heading(entry.ref)).toContain('Run failed 3 times');
  expect(heading(once.ref)).toStartWith('Run failedhourly');
  expect(entryLines(root, entry.ref)).toEqual(entry.lines);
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
  const withdraw = 'withdraw it: archon start withdraw --start request-1';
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
function serveStalledRun(run: Partial<DetailRun>): { bodies: string[]; restore: () => void } {
  const bodies: string[] = [];
  const originalFetch = globalThis.fetch;
  globalThis.fetch = Object.assign(
    async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = input instanceof Request ? input.url : String(input);
      if (url.endsWith('/end-turn')) {
        bodies.push(String(init?.body));
        return Response.json({
          runs: [{ runId: 'run-9', workflowName: 'review', nodes: ['inspect', 'security'] }],
        });
      }
      return Response.json({
        run: detailRun({
          id: 'run-9',
          workflow_name: 'review',
          codebase_id: 'web',
          status: 'running',
          started_at: minutesAgo(60),
          metadata: { tool_call_attention: STALLED_CALLS },
          ...run,
        }),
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
        run: 'run-9',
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

test.each<[string, Partial<DetailRun>, RegExp]>([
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

/**
 * The project's list as the server sends it, holding the stop `failed` draws, so the page's
 * read after the restart keeps the card and its feedback in view.
 */
const listedStop = {
  runs: [],
  items: [
    {
      kind: 'stopped',
      ref: failed.ref,
      project: failed.project,
      item: failed.item,
      priority: false,
      revision: 1,
      labels: {},
      pausedAt: null,
      stoppedIn: { runId: 'run-1', workflow: 'stage-build', outcome: null },
      summary: null,
      failed: { error: 'provider stream ended before settled', resumeRefusal: null },
      // The server marks a stop whose text offers the restart.
      restartable: true,
    },
  ],
  answerRefusals: {},
  lines: { [failed.ref]: failed.lines },
};

/** The server's answer to a restart that started at once. */
const admittedRestart = {
  runs: [
    {
      runId: 'run-1',
      workflowName: 'stage-build',
      receiptId: 'receipt-1',
      status: 'admitted',
      newRunId: 'run-new-1',
      start: { receiptId: 'receipt-1', outcome: 'matched', bindings: [] },
    },
  ],
};

/** Its answer to one that waits: no run has its `newRunId` yet. */
const queuedRestart = {
  runs: [
    {
      runId: 'run-1',
      workflowName: 'stage-build',
      receiptId: 'receipt-1',
      status: 'queued',
      newRunId: 'queued-1',
      start: {
        receiptId: 'receipt-1',
        outcome: 'matched',
        bindings: [
          {
            bindingId: 'restart',
            hostId: 'host',
            workflow: 'stage-build',
            status: 'complete',
            error: null,
            retryable: false,
            refusal: null,
            disposition: {
              status: 'queued',
              requestId: 'queued-1',
              blocker: { kind: 'run', id: 'holder' },
            },
          },
        ],
      },
    },
  ],
};

/**
 * Serve the restart route with `answer`, each attention read with what `listed` then is, and the
 * read at the click with a failed run that has what `found` says.
 */
function serveRestart(
  answer: Response | Promise<Response>,
  listed: object = listedStop,
  found: Partial<DetailRun> = {}
): { posted: unknown[]; listed: object | Promise<object>; restore: () => void } {
  const originalFetch = globalThis.fetch;
  const posted: unknown[] = [];
  const server = {
    posted,
    listed: listed as object | Promise<object>,
    restore: () => {
      globalThis.fetch = originalFetch;
    },
  };
  globalThis.fetch = Object.assign(
    async (input: RequestInfo | URL, init?: RequestInit) => {
      const path = String(input);
      if (path === '/api/run/restart') {
        posted.push(JSON.parse(String(init?.body)));
        return answer;
      }
      if (path.startsWith('/api/runs/attention')) return Response.json(await server.listed);
      if (path.startsWith('/api/workflows/runs/'))
        return Response.json({ run: detailRun({ status: 'failed', ...found }), events: [] });
      return Response.json({});
    },
    { preconnect: originalFetch.preconnect }
  );
  return server;
}

const restartButton = (root: HTMLElement) =>
  [...root.querySelectorAll(`[data-attention-entry="${failed.ref}"] button`)].find(
    button => button.textContent === 'Restart'
  );

test("the Stopped card's Restart starts the run again from its record and links the new run", async () => {
  const server = serveRestart(Response.json(admittedRestart));
  try {
    const root = await mount('/console/p/web/needs-you', [], [failed]);
    await press(restartButton(root));
    await settle();
    expect(server.posted).toEqual([{ run: 'run-1' }]);
    const card = root.querySelector(`[data-attention-entry="${failed.ref}"]`);
    expect(card?.textContent).toContain('Restarted as run run-new-');
    expect(
      [...(card?.querySelectorAll('a') ?? [])].map(link => link.getAttribute('href'))
    ).toContain('/console/r/run-new-1');
    // The card is still listed, so the page does not show its result a second time.
    expect(root.querySelector('[data-action-result]')).toBeNull();
  } finally {
    server.restore();
  }
});

test("the Stopped card's Restart says a queued start is queued, and links no run", async () => {
  const server = serveRestart(Response.json(queuedRestart));
  try {
    const root = await mount('/console/p/web/needs-you', [], [failed]);
    await press(restartButton(root));
    await settle();
    expect(server.posted).toEqual([{ run: 'run-1' }]);
    const card = root.querySelector(`[data-attention-entry="${failed.ref}"]`);
    expect(card?.textContent).toContain('Restart queued');
    expect(card?.textContent).toContain('archon workflow get queued-1');
    expect(card?.textContent).not.toContain('Restarted as');
    // No run has the id yet, so its page would not load.
    expect(card?.querySelector('a[href*="queued-1"]')).toBeNull();
    // Still offered: the server answers a second click with this restart, and once it is
    // withdrawn the card can restart the run again.
    expect(restartButton(root)).toBeDefined();
  } finally {
    server.restore();
  }
});

/** The attention read once what was listed has closed. */
const nothingListed = { runs: [], items: [], answerRefusals: {}, lines: {} };

/** Presses the only card's Restart, and waits for the list read that follows it. */
async function restartOnlyCard(root: HTMLElement): Promise<void> {
  await pressIn(root.querySelector('[data-attention-entry]') ?? undefined, 'Restart');
  await listRead();
}

const listRead = (): Promise<void> =>
  act(async () => {
    await new Promise(resolve => setTimeout(resolve, 20));
  });

const observed = runFailed('run-1', 'stage-build', true, ['stage-build failed: connection lost']);

test.each([
  ['Stopped', 'admitted', failed, admittedRestart, 'Restarted as run run-new-'],
  ['Stopped', 'queued', failed, queuedRestart, 'Restart queued'],
  ['Run failed', 'admitted', observed, admittedRestart, 'Restarted as run run-new-'],
] as const)(
  'a %s card that closes on its %s restart leaves the result on the page until dismissed',
  async (_card, status, entry, answer, says) => {
    const server = serveRestart(Response.json(answer), nothingListed);
    try {
      const root = await mount('/console/needs-you', [], [entry]);
      await restartOnlyCard(root);
      expect(root.querySelector('[data-attention-entry]')).toBeNull();
      expect(root.querySelector('header [role="status"]')?.textContent).toBe('0 waiting');

      const shown = root.querySelector('[data-action-result]');
      expect(shown?.textContent).toContain(says);
      for (const fact of ['stage-build', displayItemKey(entry.item?.key ?? ''), 'web'])
        expect(shown?.textContent).toContain(fact);
      const links = [...(shown?.querySelectorAll('a') ?? [])].map(a => a.getAttribute('href'));
      // A queued start has no run page yet, so only the run that was restarted is linked.
      expect(links).toEqual([
        '/console/r/run-1',
        ...(status === 'admitted' ? ['/console/r/run-new-1'] : []),
      ]);

      await pressIn(shown ?? undefined, 'Dismiss');
      expect(root.querySelector('[data-action-result]')).toBeNull();
    } finally {
      server.restore();
    }
  }
);

const workDone = 'nothing is left to do for this failure';

test.each([
  ['a superseding run does its work', { repair: { by: 'run', runId: 'run-3' } }, 'run-3'],
  [
    'a superseding start waits to do its work',
    {
      repair: {
        by: 'start',
        start: {
          startId: 'run-3',
          receiptId: 'receipt-1',
          status: 'queued',
          runId: 'run-3',
          withdrawCommand: 'archon start withdraw --start run-3',
        },
      },
    },
    'run-3',
  ],
  ['its work was finished elsewhere', { failure_closed: workDone }, workDone],
] satisfies [string, Partial<DetailRun>, string][])(
  'Restart on a card drawn before %s starts nothing and says why once the card closes',
  async (_case, found, says) => {
    const server = serveRestart(Response.json(admittedRestart), nothingListed, found);
    try {
      const root = await mount('/console/needs-you', [], [observed]);
      await restartOnlyCard(root);
      expect(server.posted).toEqual([]);
      expect(root.querySelector('[data-attention-entry]')).toBeNull();
      expect(root.querySelector('[data-action-result]')?.textContent).toContain(says);
    } finally {
      server.restore();
    }
  }
);

test("Restart on a run whose own restart is open shows the server's answer, that restart", async () => {
  const server = serveRestart(Response.json(admittedRestart), nothingListed, {
    repair: {
      by: 'restart',
      of: 'run-1',
      restart: {
        startId: 'run-new-1',
        receiptId: 'receipt-1',
        status: 'admitted',
        runId: 'run-new-1',
      },
    },
  });
  try {
    const root = await mount('/console/needs-you', [], [observed]);
    await restartOnlyCard(root);
    expect(server.posted).toEqual([{ run: 'run-1' }]);
    expect(root.querySelector('[data-action-result]')?.textContent).toContain('Restarted as');
  } finally {
    server.restore();
  }
});

test('a restart answered after its card closed still shows its result', async () => {
  const answer = Promise.withResolvers<Response>();
  const server = serveRestart(answer.promise, nothingListed);
  try {
    const root = await mount('/console/needs-you', [], [failed]);
    await press(restartButton(root));
    // The attention stream announces the change before the restart request returns.
    invalidate(K.attention);
    await listRead();
    expect(root.querySelector('[data-attention-entry]')).toBeNull();
    answer.resolve(Response.json(admittedRestart));
    await settle();
    expect(root.querySelector('[data-action-result]')?.textContent).toContain('Restarted as');
  } finally {
    server.restore();
  }
});

/** The attention read that still holds the failed run `observed` draws. */
const listedFailure = {
  runs: [],
  items: [
    {
      kind: 'run_failed',
      ref: observed.ref,
      project: observed.project,
      item: observed.item,
      priority: false,
      revision: 1,
      labels: {},
      pausedAt: null,
      failedIn: observed.failedIn,
      failed: { error: 'connection lost', resumeRefusal: null },
      restart: 'record',
    },
  ],
  answerRefusals: {},
  lines: { [observed.ref]: observed.lines },
};

test.each([
  ['queued', () => Response.json(queuedRestart), 'Restart queued'],
  ['refused', () => Response.json({ error: 'over budget' }, { status: 409 }), 'over budget'],
])(
  'a %s restart shown on a card that stays listed does not come back when the card closes later',
  async (_case, answer, says) => {
    const server = serveRestart(answer(), listedFailure);
    try {
      const root = await mount('/console/needs-you', [], [observed]);
      await restartOnlyCard(root);
      expect(root.querySelector('[data-attention-entry]')?.textContent).toContain(says);

      server.listed = nothingListed;
      invalidate(K.attention);
      await listRead();
      expect(root.querySelector('[data-attention-entry]')).toBeNull();
      expect(root.querySelector('[data-action-result]')).toBeNull();
    } finally {
      server.restore();
    }
  }
);

test('a list read sent before the restart was answered does not lose its result', async () => {
  const early = Promise.withResolvers<object>();
  const server = serveRestart(Response.json(admittedRestart), nothingListed);
  server.listed = early.promise;
  try {
    const root = await mount('/console/needs-you', [], [observed]);
    invalidate(K.attention);
    server.listed = nothingListed;
    await pressIn(root.querySelector('[data-attention-entry]') ?? undefined, 'Restart');
    early.resolve(listedFailure);
    await listRead();
    expect(root.querySelector('[data-attention-entry]')).toBeNull();
    expect(root.querySelector('[data-action-result]')?.textContent).toContain('Restarted as');
  } finally {
    server.restore();
  }
});

test('the item filter hides the result of a card on another item, and does not read as its closing', async () => {
  const server = serveRestart(Response.json(admittedRestart));
  try {
    // Two filtered items, so removing the pressed card's from the filter hides a listed card.
    const root = await mount('/console/p/web/needs-you?item=198,200', [], [failed]);
    await restartOnlyCard(root);
    expect(root.querySelector('[data-attention-entry]')?.textContent).toContain('Restarted as');
    await press(root.querySelector('[data-item-filter="198"] a'));
    expect(root.querySelector('[data-attention-entry]')).toBeNull();
    expect(root.querySelector('[data-action-result]')).toBeNull();
  } finally {
    server.restore();
  }
});

test('a stopped card whose run can be resumed offers Resume before Restart, and Resume resumes its run', async () => {
  const failedStop = stopped(
    'run-9',
    'issue-304',
    'stage-build',
    [
      'stage-build failed: exit 1',
      'to clear this, fix what its error names, then resume it; a resume keeps its own workflow files and any installed pack as they were at its start, so a fix in those needs a new start; its completed steps are kept and not repeated, except an always_run step, one whose input changed, one you name with --rerun <step> because what it recorded is out of date, or the steps of a loop round that did not finish: archon workflow resume --run run-9',
      'or start it again from its record, which runs every step again, the completed ones too, and closes this once it completes: archon workflow restart --run run-9',
    ],
    true,
    true
  );
  const originalFetch = globalThis.fetch;
  const resumed: unknown[] = [];
  globalThis.fetch = Object.assign(
    async (input: RequestInfo | URL, init?: RequestInit) => {
      if (String(input) === '/api/workflows/runs/run-9') return Response.json(detailFixture);
      if (String(input) !== '/api/run/resume') return new Promise<Response>(() => {});
      resumed.push(JSON.parse(String(init?.body)));
      return Response.json({ runs: [{ runId: 'run-9', workflowName: 'stage-build' }] });
    },
    { preconnect: originalFetch.preconnect }
  );
  try {
    const root = await mount('/console/p/web/needs-you', [], [failedStop]);
    const card = root.querySelector(`[data-attention-entry="${failedStop.ref}"]`);
    const buttons = [...(card?.querySelectorAll('button') ?? [])];
    expect(buttons.map(button => button.textContent)).toEqual(['Resume', 'Restart']);
    await press(buttons[0]);
    await settle();
    expect(resumed).toEqual([{ run: 'run-9' }]);
    expect(card?.textContent).toContain('Resuming workflow: stage-build');
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("a stopped card of a run on a pull request's head offers Resume where it can, and never Restart", async () => {
  const lines = ['stage-build failed: exit 1'];
  const resumable = stopped('run-7', 'pr-7', 'stage-build', lines, false, true);
  const refused = stopped('run-8', 'pr-8', 'stage-build', lines);
  const root = await mount('/console/p/web/needs-you', [], [resumable, refused]);
  const buttons = ({ ref }: StoppedEntry) =>
    [...root.querySelectorAll(`[data-attention-entry="${ref}"] button`)].map(b => b.textContent);
  expect(buttons(resumable)).toEqual(['Resume']);
  expect(buttons(refused)).toEqual([]);
});

test('a stopped card whose run can be resumed no longer offers Resume once its restart is queued', async () => {
  // The list read after the restart never answers, so only the restart can take the button away.
  const server = serveRestart(Response.json(queuedRestart));
  server.listed = new Promise(() => {});
  try {
    const root = await mount('/console/p/web/needs-you', [], [{ ...failed, resumable: true }]);
    await press(restartButton(root));
    await settle();
    const card = root.querySelector(`[data-attention-entry="${failed.ref}"]`);
    expect(card?.textContent).toContain('Restart queued');
    expect([...(card?.querySelectorAll('button') ?? [])].map(button => button.textContent)).toEqual(
      ['Restart']
    );
  } finally {
    server.restore();
  }
});

test("a refused restart shows the server's reason on the Stopped card", async () => {
  const message = 'Run run-1 is a workflow: sub-run; restart its parent instead.';
  const server = serveRestart(
    Response.json({ error: message, refusal: { code: 'sub_run', message } }, { status: 409 })
  );
  try {
    const root = await mount('/console/p/web/needs-you', [], [failed]);
    await press(restartButton(root));
    await settle();
    expect(server.posted).toEqual([{ run: 'run-1' }]);
    expect(root.querySelector(`[data-attention-entry="${failed.ref}"]`)?.textContent).toContain(
      message
    );
  } finally {
    server.restore();
  }
});

test("a refused restart's card offers that restart again, shows its refusal, and another refused start's offers none", async () => {
  const refusedStart = (receipt: string, restartOf: RefusedStartEntry['restartOf']) => ({
    ref: `refused:${receipt}:restart`,
    kind: 'refused_start' as const,
    project: { key: 'acme/web', codebaseId: 'web', name: 'web' },
    item: { id: 'id-issue-303', projectKey: 'acme/web', key: 'issue-303' },
    pausedAt: null,
    lines: ['the restart was refused'],
    restartOf,
  });
  const restart = refusedStart('receipt-8', { runId: 'run-8', workflow: 'stage-build' });
  const fired = refusedStart('receipt-9', undefined);
  const message = 'The restart of run run-8 was refused. The cause: the workflow is gone';
  // Refused again: the read after it lists the restart under its new receipt.
  const again = {
    kind: 'refused_start',
    ref: 'refused:receipt-10:restart',
    project: restart.project,
    item: restart.item,
    priority: false,
    revision: 1,
    labels: {},
    pausedAt: null,
    start: {
      receiptId: 'receipt-10',
      bindingId: 'restart',
      hostId: null,
      workflow: 'stage-build',
      itemKey: 'issue-303',
      reason: 'launch_preparation_failed',
      reasonText: 'preparing its launch failed',
      restartOf: 'run-8',
      retryable: false,
    },
  };
  const server = serveRestart(
    Response.json({ error: message, refusal: { code: 'refused', message } }, { status: 409 }),
    { runs: [], items: [again], answerRefusals: {}, lines: { [again.ref]: restart.lines } }
  );
  try {
    const root = await mount('/console/p/web/needs-you', [], [restart, fired]);
    const buttons = (ref: string) => [
      ...root.querySelectorAll(`[data-attention-entry="${ref}"] button`),
    ];
    expect(buttons(fired.ref)).toEqual([]);
    await press(buttons(restart.ref).find(button => button.textContent === 'Restart'));
    await settle();
    expect(server.posted).toEqual([{ run: 'run-8' }]);
    // The next read lists it under the new receipt; the card keeps the refusal in view.
    await act(async () => {
      invalidate(K.projectAttention('web'));
      await new Promise(resolve => setTimeout(resolve, 10));
    });
    expect(root.querySelector(`[data-attention-entry="${again.ref}"]`)?.textContent).toContain(
      message
    );
  } finally {
    server.restore();
  }
});

/**
 * Abandons the only card, confirmed, against a server that answers with `left` and then lists
 * nothing; returns the page once that list is read.
 */
async function abandonOnlyCard(left: Parameters<typeof abandonAnswer>[0]): Promise<HTMLElement> {
  const originalFetch = globalThis.fetch;
  const originalConfirm = globalThis.confirm;
  const posted: unknown[] = [];
  globalThis.confirm = () => true;
  globalThis.fetch = Object.assign(
    async (input: RequestInfo | URL, init?: RequestInit) => {
      const path = String(input);
      if (path === '/api/run/abandon') {
        posted.push(JSON.parse(String(init?.body)));
        return Response.json(abandonAnswer(left));
      }
      if (path === '/api/workflows/runs/run-1') return Response.json(detailFixture);
      return Response.json(path.startsWith('/api/runs/attention') ? nothingListed : {});
    },
    { preconnect: originalFetch.preconnect }
  );
  try {
    const root = await mount('/console/needs-you', [], [observed]);
    await pressIn(root.querySelector('[data-attention-entry]') ?? undefined, 'Abandon');
    await listRead();
    expect(posted).toEqual([{ run: 'run-1' }]);
    expect(root.querySelector('[data-attention-entry]')).toBeNull();
    return root;
  } finally {
    globalThis.fetch = originalFetch;
    globalThis.confirm = originalConfirm;
  }
}

test('what an abandon left behind stays on the page after its card closes, until dismissed', async () => {
  const warning = 'Retained checkout for run run-1: descendants could not all be accounted for.';
  const root = await abandonOnlyCard({ cascadeFailures: 2, cleanupWarnings: [warning] });
  const shown = root.querySelector('[data-action-result]');
  expect(shown?.textContent).toContain('2 sub-run(s) could not be stopped');
  expect(shown?.textContent).toContain(warning);
  await pressIn(shown ?? undefined, 'Dismiss');
  expect(root.querySelector('[data-action-result]')).toBeNull();
});

test('an abandon that left a parent paused names it after its card closes', async () => {
  const root = await abandonOnlyCard({ blockedParentRunId: 'parent-99' });
  expect(root.querySelector('[data-action-result]')?.textContent).toContain('Parent run parent-99');
});

test('an abandon that left nothing behind closes its card without a result', async () => {
  const root = await abandonOnlyCard({});
  expect(root.querySelector('[data-action-result]')).toBeNull();
});
