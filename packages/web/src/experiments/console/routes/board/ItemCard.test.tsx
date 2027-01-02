import { afterAll, expect, jest, test } from 'bun:test';
import { Window } from 'happy-dom';
import { act, type ReactElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { MemoryRouter, Route, Routes, useLocation, useParams } from 'react-router';
import { NO_ITEM_ASKS } from '../../components/ItemAsksSection';
import type { RunRecord } from '../../factory/api';
import { wordsOf } from '../../factory/lib/graph-view.test-fixtures';
import { CardsContext } from '../../factory/cards-context';
import type { CardPack } from '../../factory/lib/item-card';
import { type ItemAsk, toAttentionRun } from '../../primitives/run';
import { attentionRun } from '../../primitives/run.test-fixtures';
import type { ItemRead } from '../../skills/items';
import { invalidate, set } from '../../store/cache';
import { K } from '../../store/keys';
import { ProjectNeedsYouPage } from '../ProjectNeedsYouPage';
import { CardList } from './ItemCard';

const dom = new Window({ url: 'http://localhost' });
const globals = { window: dom, document: dom.document, IS_REACT_ACT_ENVIRONMENT: true };
const descriptors = new Map(
  Object.keys(globals).map(key => [key, Object.getOwnPropertyDescriptor(globalThis, key)])
);
for (const [key, value] of Object.entries(globals)) {
  Object.defineProperty(globalThis, key, { configurable: true, writable: true, value });
}
const { createRoot } = await import('react-dom/client');

afterAll(async () => {
  await dom.happyDOM.close();
  for (const [key, descriptor] of descriptors) {
    if (descriptor) Object.defineProperty(globalThis, key, descriptor);
    else Reflect.deleteProperty(globalThis, key);
  }
});

const run = (id: string, startedAt: string): ItemRead['runs'][number] => ({
  id,
  workflow: 'acme/flow:check',
  pack: { key: 'flow', workflow: 'check' },
  observes: false,
  status: 'completed',
  outcome: 'ask',
  startedAt,
  completedAt: startedAt,
  cancelledByNode: null,
  cause: null,
  awaitingExecution: null,
  startLimit: null,
  spend: { usd: null, inputTokens: null, outputTokens: null },
  heldBehind: null,
  operatorPause: null,
  hasResult: false,
  resultCommit: null,
  changeSize: null,
  prHead: null,
});

function item(key: string, runs: ItemRead['runs']): ItemRead {
  return {
    item: { id: `id-${key}`, projectKey: 'acme/web', key, title: `Title of ${key}` },
    project: null,
    standing: {
      runId: runs[0]?.id ?? null,
      state: 'waiting',
      pack: runs.length === 0 ? null : 'flow',
    },
    runs,
    queued: [],
    skipped: [],
    withdrawn: [],
    holds: [],
    held: [],
    preparing: [],
    runLimit: null,
    startLimits: [],
    waits: [],
    questions: [],
    answers: [],
    links: [],
    pullRequest: null,
    merged:
      runs.length === 0
        ? null
        : {
            change: 'https://example.test/acme/web/pull/7',
            commit: null,
            at: '2026-11-20T10:00:00.000Z',
            recordedAt: '2026-11-20T10:00:00.000Z',
            via: 'cli',
            fromRun: null,
          },
    landing: null,
    runConfig: null,
    priority: null,
    ended: null,
    workOrder: null,
    dependsOn: [],
    degraded: [],
  } as ItemRead;
}

const ask: ItemAsk = {
  kind: 'ask',
  ref: 'ask:a1',
  project: { key: 'acme/web', codebaseId: 'web', name: 'web' },
  item: { id: 'id-issue-2', projectKey: 'acme/web', key: 'issue-2' },
  priority: false,
  revision: 1,
  labels: {},
  pausedAt: null,
  message: 'Land it?',
  form: 'select',
  options: [
    { id: 'land', label: 'Land it now', does: 'Lands it.', cost: 'Nothing.' },
    { id: 'hold', does: 'Holds it.', cost: 'Time.' },
  ],
  recommendation: { option: 'land', why: 'It is ready.' },
};

function RunLog(): ReactElement {
  return <p data-run-log>{useParams().runId}</p>;
}

/** Stands in for the project's Needs you tab: where a card's Needs you control lands. */
function NeedsYouTab(): ReactElement {
  return <p data-needs-you-tab>{useLocation().search}</p>;
}

/** The board's card list under the cards' shared state, as BoardPage mounts it. */
function Board({
  reads,
  packs = new Map(),
}: {
  reads: ItemRead[];
  packs?: Map<string, CardPack>;
}): ReactElement {
  return (
    <CardsContext.Provider
      value={{
        projectId: 'web',
        packs,
        packsError: false,
        itemAsks: { ...NO_ITEM_ASKS, asks: [ask], itemIds: new Set(['id-issue-2']) },
      }}
    >
      <CardList reads={reads} projectId="web" className="" />
    </CardsContext.Provider>
  );
}

async function mount(reads: ItemRead[], packs?: Map<string, CardPack>) {
  const container = document.createElement('div');
  document.body.append(container);
  const root = createRoot(container);
  await act(async () =>
    root.render(
      <MemoryRouter initialEntries={['/console/p/web/board']}>
        <Routes>
          <Route
            path="/console/p/:projectId/board"
            element={<Board reads={reads} packs={packs} />}
          />
          <Route path="/console/p/:projectId/r/:runId" element={<RunLog />} />
          <Route path="/console/p/:projectId/needs-you" element={<NeedsYouTab />} />
        </Routes>
      </MemoryRouter>
    )
  );
  return {
    container,
    click: async (element: Element | null | undefined) => {
      if (element == null) throw new Error('nothing to click');
      await act(async () => {
        (element as HTMLElement).click();
      });
    },
    unmount: async () => {
      await act(async () => root.unmount());
      container.remove();
    },
  };
}

const READS = [
  item('issue-2', [
    run('run-old', '2026-11-19T10:00:00.000Z'),
    run('run-2', '2026-11-20T10:00:00.000Z'),
  ]),
  item('issue-48', []),
];

test("a card shows the size of the item's change its newest sizing run recorded", async () => {
  const size = (files: number, added: number, removed: number) => ({
    base: 'a'.repeat(40),
    commit: 'b'.repeat(40),
    files,
    added,
    removed,
  });
  const view = await mount([
    item('issue-2', [
      { ...run('run-build', '2026-11-19T10:00:00.000Z'), changeSize: size(2, 40, 1) },
      { ...run('run-merge', '2026-11-20T10:00:00.000Z'), changeSize: size(3, 52, 4) },
      run('run-review', '2026-11-21T10:00:00.000Z'),
    ]),
  ]);
  try {
    const meta = view.container.querySelector('[data-item="issue-2"] [data-card-meta]');
    expect(meta?.textContent).toContain('3 files, +52 -4');
    expect(meta?.textContent).not.toContain('+40');
  } finally {
    await view.unmount();
  }
});

test('a card whose run a signal stopped names the interruption, and its item still stands failed', async () => {
  const interrupted: ItemRead = {
    ...item('issue-3', [
      {
        ...run('run-3', '2026-11-20T10:00:00.000Z'),
        status: 'failed',
        outcome: null,
        stopReason: { reason: 'process_terminated', signal: 'SIGINT' },
      },
    ]),
    standing: { runId: 'run-3', state: 'failed', pack: 'flow' },
    merged: null,
  };
  const view = await mount([interrupted]);
  try {
    const card = view.container.querySelector('[data-item="issue-3"]');
    expect(card?.querySelector('[data-card-meta]')?.textContent).toContain('Interrupted (SIGINT)');
    expect(card?.querySelector('[data-chip]')?.textContent).toBe('Failed');
    expect(card?.querySelector('[data-item-reason]')?.textContent).not.toContain('failed');
  } finally {
    await view.unmount();
  }
});

test('a card with an open ask has one Needs you button, and shows its state label but not the ask', async () => {
  const view = await mount(READS);
  try {
    const card = view.container.querySelector('[data-item="issue-2"]');
    const links = card?.querySelectorAll('[data-needs-you-link]') ?? [];
    expect(links.length).toBe(1);
    expect(links[0]?.textContent).toBe('Needs you · 1');
    // The state chip is a label, not a second way in.
    const chips = card?.querySelectorAll('[data-chip]') ?? [];
    expect(chips.length).toBe(1);
    expect(chips[0]?.closest('a')).toBeNull();
    expect(chips[0]?.textContent).toBe('Waiting');
    // The card shows no ask question, recommendation or count beside it.
    expect(card?.textContent).not.toContain('Land it?');
    expect(card?.textContent).not.toContain('Recommended');
    expect(card?.textContent).not.toContain('open ask');
  } finally {
    await view.unmount();
  }
});

test('an item that waits on a question with no open ask shows its state label, not a control', async () => {
  const base = READS[0]!;
  const read: ItemRead = {
    ...base,
    item: { ...base.item, id: 'id-issue-9', key: 'issue-9' },
    questions: [{ kind: 'ask', id: 'q1', message: 'Which way?' }],
  } as unknown as ItemRead;
  const view = await mount([read]);
  try {
    const card = view.container.querySelector('[data-item="issue-9"]');
    expect(card?.querySelector('[data-needs-you-link]')).toBeNull();
    expect(card?.querySelector('[data-chip]')?.textContent).toBe('Waiting');
  } finally {
    await view.unmount();
  }
});

test('a card says its run waits for an answer only for a run that asks, and links to that run', async () => {
  const base = READS[0]!;
  const card = (key: string, questions: object[]): ItemRead =>
    ({
      ...base,
      item: { ...base.item, id: `id-${key}`, key },
      questions,
    }) as unknown as ItemRead;
  const limited = { kind: 'usage_limit', run: { id: 'limited' } };
  const view = await mount([
    card('issue-14', [limited]),
    card('issue-15', [limited, { kind: 'ask', run: { id: 'asking' } }]),
  ]);
  try {
    expect(view.container.querySelector('[data-item="issue-14"]')?.textContent).not.toContain(
      'waits for an answer'
    );
    const link = [
      ...view.container.querySelectorAll('[data-item="issue-15"] [data-card-actions] a'),
    ].find(action => action.textContent === 'Its run waits for an answer');
    expect(link?.getAttribute('href')).toBe('/console/p/web/r/asking');
  } finally {
    await view.unmount();
  }
});

test('a card whose run lost its owner says so and offers no answer', async () => {
  const base = READS[0]!;
  const runId = base.runs[0]?.id ?? 'run';
  const read: ItemRead = {
    ...base,
    item: { ...base.item, id: 'id-issue-10', key: 'issue-10' },
    standing: { runId, state: 'stopped', pack: base.standing.pack },
    questions: [{ kind: 'owner_lost', ref: runId, run: { id: runId }, cause: 'its owner is gone' }],
  } as unknown as ItemRead;
  const view = await mount([read]);
  try {
    const card = view.container.querySelector('[data-item="issue-10"]');
    expect(card?.textContent).not.toContain('waits for an answer');
    expect(card?.querySelector('[data-item-reason]')?.textContent).toContain('its owner is gone');
  } finally {
    await view.unmount();
  }
});

test('a card whose run is stalled stays Running, links to the stalled run and offers no answer', async () => {
  const base = READS[0]!;
  const read: ItemRead = {
    ...base,
    item: { ...base.item, id: 'id-issue-11', key: 'issue-11' },
    standing: { runId: 'run-2', state: 'running', pack: base.standing.pack },
    questions: [{ kind: 'stalled', ref: 'sub-run:stream', run: { id: 'sub-run' } }],
  } as unknown as ItemRead;
  const view = await mount([read]);
  try {
    const card = view.container.querySelector('[data-item="issue-11"]');
    expect(card?.querySelector('[data-chip]')?.textContent).toBe('Running');
    const link = card?.querySelector('[data-card-actions] [data-stalled-link]');
    expect(link?.textContent).toContain('Stalled');
    // The run the stall is in, which can be a sub-run of the one the item stands at.
    expect(link?.getAttribute('href')).toBe('/console/p/web/r/sub-run');
    expect(card?.textContent).not.toContain('waits for an answer');
  } finally {
    await view.unmount();
  }
});

test('a live stalled sub-run still shows on a card whose run lost its owner', async () => {
  const base = READS[0]!;
  const read: ItemRead = {
    ...base,
    item: { ...base.item, id: 'id-issue-12', key: 'issue-12' },
    standing: { runId: 'parent', state: 'stopped', pack: base.standing.pack },
    questions: [
      { kind: 'owner_lost', ref: 'parent', run: { id: 'parent' }, cause: 'its owner is gone' },
      { kind: 'stalled', ref: 'live-child:stream', run: { id: 'live-child' } },
    ],
  } as unknown as ItemRead;
  const view = await mount([read]);
  try {
    const card = view.container.querySelector('[data-item="issue-12"]');
    expect(card?.querySelector('[data-item-reason]')?.textContent).toContain('its owner is gone');
    expect(card?.querySelector('[data-stalled-link]')?.getAttribute('href')).toBe(
      '/console/p/web/r/live-child'
    );
  } finally {
    await view.unmount();
  }
});

test('a card links to each run nothing moves, a sub-run too, and offers no answer', async () => {
  const base = READS[0]!;
  const read: ItemRead = {
    ...base,
    item: { ...base.item, id: 'id-issue-13', key: 'issue-13' },
    standing: { runId: 'broken', state: 'waiting', pack: base.standing.pack },
    questions: [
      { kind: 'unreadable', reason: 'paused_without_wait', run: { id: 'broken' } },
      { kind: 'unreadable', reason: 'continuation_given_up', run: { id: 'given-up-child' } },
      { kind: 'owner_lost', run: { id: 'lost-child' }, observedStatus: 'running' },
      { kind: 'owner_elsewhere', run: { id: 'far-child' } },
    ],
  } as unknown as ItemRead;
  const view = await mount([read]);
  try {
    const actions = view.container.querySelector('[data-item="issue-13"] [data-card-actions]');
    expect(actions?.textContent).not.toContain('answer');
    for (const [run, label] of [
      ['broken', 'Repair needed'],
      ['given-up-child', 'Cannot continue'],
      ['lost-child', 'Owner gone'],
      ['far-child', 'On another machine'],
    ])
      expect(actions?.querySelector(`a[href="/console/p/web/r/${run}"]`)?.textContent).toContain(
        label
      );
  } finally {
    await view.unmount();
  }
});

test('a failed card shows Failed and names its stage by its display label, not its workflow id (#261)', async () => {
  const base = READS[0]!;
  const failed: ItemRead = {
    ...base,
    item: { ...base.item, id: 'id-issue-5', key: 'issue-5' },
    standing: { ...base.standing, state: 'failed' },
  };
  const packs = new Map<string, CardPack>([
    [
      'flow',
      {
        stages: [{ name: 'acme/flow:check', workflow: 'check', inFlow: true }],
        words: wordsOf({ stages: { check: { label: 'Checks' } } }),
      },
    ],
  ]);
  const view = await mount([failed], packs);
  try {
    const card = view.container.querySelector('[data-item="issue-5"]');
    expect(card?.querySelector('[data-chip]')?.textContent).toBe('Failed');
    expect(card?.querySelector('[data-item-reason]')?.textContent).toBe('Checks failed');
  } finally {
    await view.unmount();
  }
});

/** Pack `flow` whose view words `check` and, when given, its outcomes. */
const worded = (outcomes: Record<string, { label: string }> = {}): Map<string, CardPack> =>
  new Map([
    [
      'flow',
      {
        stages: [{ name: 'acme/flow:check', workflow: 'check', inFlow: true }],
        words: wordsOf({ stages: { check: { label: 'Checks' } }, outcomes }),
      },
    ],
  ]);

/** READS[0] as item `key`, standing `state`, its runs ending `outcome`, with `questions`. */
function ended(
  key: string,
  state: ItemRead['standing']['state'],
  outcome: string,
  questions: ItemRead['questions'] = []
): ItemRead {
  const base = READS[0]!;
  return {
    ...base,
    item: { ...base.item, id: `id-${key}`, key },
    standing: { ...base.standing, state },
    runs: base.runs.map(entry => ({ ...entry, outcome })),
    questions,
    merged: null,
  };
}

/** A stop question naming the older run, ended `outcome`. */
const stoppedIn = (outcome: string): ItemRead['questions'] =>
  [
    {
      kind: 'stopped',
      stoppedIn: { runId: 'run-old', workflow: 'acme/flow:check', outcome },
      summary: 'It asked and nobody answered',
    },
  ] as unknown as ItemRead['questions'];

const cardOf =
  (container: Element) =>
  (key: string): Element | null =>
    container.querySelector(`[data-item="${key}"]`);

test("a card words its run's outcome by its display label in its meta, Done chip and reason (#270)", async () => {
  const reads = [
    ended('issue-10', 'done', 'ask'),
    ended('issue-11', 'stopped', 'ask'),
    ended('issue-12', 'stopped', 'ask', stoppedIn('ask')),
    // Merged with a worded outcome: the merge wins over the outcome's words.
    { ...ended('issue-13', 'done', 'ask'), merged: READS[0]!.merged },
  ];
  const view = await mount(reads, worded({ 'check:ask': { label: 'asked you' } }));
  try {
    const card = cardOf(view.container);
    for (const key of ['issue-10', 'issue-11', 'issue-12']) {
      const meta = card(key)?.querySelector('[data-card-meta]')?.textContent ?? '';
      expect(meta).toContain('asked you');
      expect(meta).not.toContain('ended');
      expect(meta).not.toMatch(/\bask\b/);
    }
    const chip = card('issue-10')?.querySelector('[data-chip]');
    expect(chip?.textContent).toBe('asked you');
    expect(chip?.getAttribute('data-chip')).toBe('done');
    expect(card('issue-13')?.querySelector('[data-chip]')?.textContent).toBe('Merged');
    expect(card('issue-11')?.querySelector('[data-item-reason]')?.textContent).toBe(
      'Checks ended (asked you) and nothing followed'
    );
    expect(card('issue-11')?.querySelector('[data-chip]')?.getAttribute('data-chip')).toBe(
      'stopped'
    );
    expect(card('issue-12')?.querySelector('[data-item-reason]')?.textContent).toBe(
      'Checks ended (asked you) and nothing followed. It asked and nobody answered'
    );
  } finally {
    await view.unmount();
  }
});

test("an outcome the view does not word, and an unplaced run's workflow, read as words (#270)", async () => {
  const base = READS[0]!;
  const unplaced: ItemRead = {
    ...base,
    item: { ...base.item, id: 'id-issue-21', key: 'issue-21' },
    standing: { ...base.standing, state: 'failed', pack: null },
    runs: base.runs.map(entry => ({ ...entry, workflow: 'archon-assist', pack: null })),
    merged: null,
  };
  const reads = [
    ended('issue-20', 'done', 'send-back'),
    ended('issue-22', 'stopped', 'send-back', stoppedIn('send-back')),
    unplaced,
  ];
  const view = await mount(reads, worded());
  try {
    const card = cardOf(view.container);
    expect(card('issue-20')?.querySelector('[data-chip]')?.textContent).toBe('Send back');
    for (const key of ['issue-20', 'issue-22']) {
      expect(card(key)?.querySelector('[data-card-meta]')?.textContent).toContain('Send back');
      expect(card(key)?.textContent).not.toContain('send-back');
    }
    expect(card('issue-22')?.querySelector('[data-item-reason]')?.textContent).toBe(
      'Checks ended (Send back) and nothing followed. It asked and nobody answered'
    );
    expect(card('issue-21')?.querySelector('[data-item-reason]')?.textContent).toBe(
      'Archon assist failed'
    );
    expect(card('issue-21')?.textContent).not.toContain('archon-assist');
  } finally {
    await view.unmount();
  }
});

test("a card's Needs you N is the number the tab its link opens shows, twins and paused runs too (#225)", () => {
  const on = (ref: string, key: string): ItemAsk => ({
    ...ask,
    ref,
    item: { id: `id-${key}`, projectKey: 'acme/web', key },
  });
  // One issue keyed twice (`198` and `issue-198`), an ask on each, and an item of its own.
  const asks = [on('ask:t1', '198'), on('ask:t2', 'issue-198'), on('ask:t3', 'issue-7')];
  const reads = ['198', 'issue-198', 'issue-7'].map(key => ({
    ...item(key, [run(`run-${key}`, '2026-11-20T10:00:00.000Z')]),
    item: { id: `id-${key}`, projectKey: 'acme/web', key, title: `Title of ${key}` },
  }));
  // issue-7 also has a paused run, which the tab lists beside its ask.
  const paused = toAttentionRun(
    attentionRun({
      id: 'paused-7',
      workflow_name: 'build',
      codebase_id: 'web',
      item_key: 'issue-7',
      status: 'paused',
      started_at: '2026-12-01T00:00:00.000Z',
    })
  );
  const attention = {
    runs: [paused],
    stuck: [],
    asks,
    entries: [],
    answerRefusals: {},
    itemIds: new Set(reads.map(read => read.item.id)),
    refs: new Set<string>(),
    degraded: [],
  };
  set(K.projectAttention('web'), attention);
  set(K.projects, []);
  set(K.boardOrders('web'), reads);
  const markup = (path: string, element: ReactElement): Document => {
    const page = new Window().document;
    page.body.innerHTML = renderToStaticMarkup(
      <MemoryRouter initialEntries={[path]}>
        <Routes>
          <Route path="/console/p/:projectId/*" element={element} />
        </Routes>
      </MemoryRouter>
    );
    return page as unknown as Document;
  };
  const cards = markup(
    '/console/p/web/board',
    <CardsContext.Provider
      value={{
        projectId: 'web',
        packs: new Map(),
        packsError: false,
        itemAsks: { ...NO_ITEM_ASKS, asks, others: attention },
      }}
    >
      <CardList reads={reads} projectId="web" className="" />
    </CardsContext.Provider>
  );
  try {
    const counts = reads.map(read => {
      const link = cards.querySelector(`[data-item="${read.item.key}"] [data-needs-you-link]`);
      const tab = markup(link?.getAttribute('href') ?? '', <ProjectNeedsYouPage />);
      const number = (text: string | null | undefined): string | undefined =>
        /\d+/.exec(text ?? '')?.[0];
      return [number(link?.textContent), number(tab.querySelector('[role="status"]')?.textContent)];
    });
    expect(counts).toEqual([
      ['2', '2'],
      ['2', '2'],
      ['2', '2'],
    ]);
  } finally {
    for (const prefix of ['projects', 'board', 'runs', 'attention', 'forge-titles'])
      invalidate(prefix);
  }
});

test('the Needs you control opens the filtered Needs you tab, not the run log', async () => {
  const view = await mount(READS);
  try {
    await view.click(view.container.querySelector('[data-needs-you-link]'));
    expect(view.container.querySelector('[data-run-log]')).toBeNull();
    expect(view.container.querySelector('[data-needs-you-tab]')?.textContent).toBe('?item=issue-2');
  } finally {
    await view.unmount();
  }
});

test('the PR link is not the run log; a press elsewhere on the card opens the run log', async () => {
  const view = await mount(READS);
  try {
    const card = view.container.querySelector('[data-item="issue-2"]');
    // The card-wide link is the card's sibling layer, never an ancestor of its inner controls.
    expect(card?.querySelector('[data-card-pr]')?.closest('a[data-card-link]')).toBeNull();
    await view.click(card?.querySelector('[data-card-link]'));
    // It opens the run the item stands at.
    expect(view.container.querySelector('[data-run-log]')?.textContent).toBe('run-old');
  } finally {
    await view.unmount();
  }
});

test('an item with no run is not a link', async () => {
  const view = await mount(READS);
  try {
    const card = view.container.querySelector('[data-item="issue-48"]');
    expect(card?.querySelector('a')).toBeNull();
  } finally {
    await view.unmount();
  }
});

/** Pack `flow`: each `check` run is one check round, numbered in its result; its judge returns. */
const FLOW: CardPack = {
  stages: [{ name: 'acme/flow:check', workflow: 'check', inFlow: true }],
  words: wordsOf({
    stages: { check: { label: 'Check', blurb: 'x' } },
    words: { rounds: 'check rounds', sentBack: 'sent back' },
    rounds: [{ workflow: 'check', round: '/round', allowance: '/allowance' }],
    returns: [{ workflow: 'check', node: 'judge', outcome: 'return' }],
  }),
};

const record = (id: string, round: number, outcome: string): RunRecord => ({
  id,
  status: 'completed',
  completed_at: null,
  returns: { availability: 'available', node_id: 'end', value: { round, allowance: 3 } },
  node_outcomes: {
    run_id: id,
    first_failed_node: null,
    nodes: [{ node_id: 'judge', state: 'completed', output: { outcome, summary: `Judged ${id}` } }],
  },
  loop_iterations: [],
  running: [],
});

test('a card shows its rounds and returns from the run records its list read', async () => {
  // What `useCardList` asks for: the item's runs of declared workflows (key 'x' names no issue).
  set(K.cardReads('web', ['run-2', 'run-old']), {
    records: [record('run-old', 1, 'return'), record('run-2', 2, 'approve')],
    missing: [],
    unreadable: [],
  });
  const read = { ...READS[0]!, item: { ...READS[0]!.item, key: 'x' } };
  const view = await mount([read], new Map([['flow', FLOW]]));
  try {
    const card = view.container.querySelector('[data-item="x"]');
    expect(card?.querySelector('[data-card-rounds]')?.textContent).toBe('2 of 3 check rounds');
    const returned = card?.querySelector('[data-card-returned]');
    expect(returned?.textContent).toBe('sent back 1x');
    expect(returned?.getAttribute('title')).toBe('Judged run-old');
  } finally {
    await view.unmount();
    invalidate('board');
  }
});

test('a run record the list could not read says so instead of showing no rounds', async () => {
  set(K.cardReads('web', ['run-2', 'run-old']), {
    records: [],
    missing: [],
    unreadable: [{ id: 'run-2', error: 'x' }],
  });
  const read = { ...READS[0]!, item: { ...READS[0]!.item, key: 'x' } };
  const view = await mount([read], new Map([['flow', FLOW]]));
  try {
    const card = view.container.querySelector('[data-item="x"]');
    expect(card?.querySelector('[data-card-unread]')).not.toBeNull();
  } finally {
    await view.unmount();
    invalidate('board');
  }
});

test('an item whose title column is empty shows its issue title from the forge', async () => {
  // What `useCardList` asks the forge for: issue 2, the number `issue-2` names.
  set(K.forgeTitles('web', [2]), {
    issues: [{ number: 2, title: 'Issue title', state: 'open', url: null, pending: false }],
    changes: [],
  });
  const read = { ...READS[0]!, item: { ...READS[0]!.item, title: null } };
  const view = await mount([read]);
  try {
    const card = view.container.querySelector('[data-item="issue-2"]');
    expect(card?.querySelector('[data-item-title]')?.textContent).toBe('Issue title');
    expect(card?.querySelector('[data-item-key]')?.textContent).toBe('#2');
  } finally {
    await view.unmount();
    invalidate('forge-titles');
  }
});

test("a running run shows its stage and step in the view's words", async () => {
  const running: RunRecord = {
    ...record('run-2', 2, 'approve'),
    status: 'running',
    running: ['judge'],
  };
  set(K.cardReads('web', ['run-2', 'run-old']), {
    records: [record('run-old', 1, 'return'), running],
    missing: [],
    unreadable: [],
  });
  const base = READS[0]!;
  const read = {
    ...base,
    item: { ...base.item, key: 'x' },
    runs: base.runs.map(run => (run.id === 'run-2' ? { ...run, status: 'running' as const } : run)),
  };
  const view = await mount([read], new Map([['flow', FLOW]]));
  try {
    const card = view.container.querySelector('[data-item="x"]');
    expect(card?.querySelector('[data-card-running]')?.textContent).toBe('Check · judge');
  } finally {
    await view.unmount();
    invalidate('board');
  }
});

test('a title the forge first answers pending fills in when it is read again', async () => {
  // An item keyed by its bare issue number, as the deliver era keyed them.
  const title = 'A delivery ask shows what the stage offered, above the four answers';
  const answer = (pending: boolean) => ({
    issues: [{ number: 111, title: pending ? null : title, state: 'closed', url: null, pending }],
    changes: [],
  });
  set(K.forgeTitles('web', [111]), answer(true));
  const saved = Object.getOwnPropertyDescriptor(globalThis, 'fetch');
  Object.defineProperty(globalThis, 'fetch', {
    configurable: true,
    writable: true,
    value: () =>
      Promise.resolve(
        new Response(JSON.stringify(answer(false)), {
          headers: { 'Content-Type': 'application/json' },
        })
      ),
  });
  const read = { ...READS[0]!, item: { ...READS[0]!.item, key: '111', title: null } };
  // The re-read waits two seconds on a timer; fake timers run it at once.
  jest.useFakeTimers();
  const view = await mount([read]);
  try {
    const card = (): Element | null => view.container.querySelector('[data-item="111"]');
    expect(card()?.querySelector('[data-item-title]')).toBeNull();
    expect(card()?.querySelector('[data-item-key]')?.textContent).toBe('#111');
    await act(async () => {
      jest.advanceTimersByTime(2000);
    });
    jest.useRealTimers();
    await act(async () => {
      await new Promise(resolve => setTimeout(resolve, 0));
    });
    expect(card()?.querySelector('[data-item-title]')?.textContent).toBe(title);
  } finally {
    jest.useRealTimers();
    await view.unmount();
    if (saved) Object.defineProperty(globalThis, 'fetch', saved);
    invalidate('forge-titles');
  }
});
