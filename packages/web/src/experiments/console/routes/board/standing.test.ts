import { expect, test } from 'bun:test';
import type { ItemRead } from '../../skills/items';
import { itemStartWait } from '../../lib/start-wait';
import { CANNOT_CONTINUE_LABEL } from '../../primitives/run';
import { decisionReason, queuedWait, stageAt, startHolderId, stateChip } from './standing';

const STAGES = ['plan', 'build'].map(workflow => ({ name: `acme/flow:${workflow}`, workflow }));

/** An item standing at its one run of `workflow`, recorded in its pack or (null) not. */
function standingOn(workflow: string, recorded: string | null): ItemRead {
  return {
    standing: { runId: 'r1', state: 'waiting', pack: 'flow' },
    runs: [
      {
        id: 'r1',
        workflow,
        pack: recorded === null ? null : { key: 'flow', workflow: recorded },
      },
    ],
  } as unknown as ItemRead;
}

test('a retired workflow places at the stage the view maps it to, recorded or by its name', () => {
  const retired = [{ workflow: 'deliver', stage: 'build' }];
  expect(stageAt(standingOn('acme/flow:deliver', 'deliver'), STAGES, retired)).toBe('build');
  expect(stageAt(standingOn('acme/flow:deliver', null), STAGES, retired)).toBe('build');
});

test('a retired workflow with no stage, or none retired, places nowhere', () => {
  const bare = [{ workflow: 'deliver', stage: null }];
  expect(stageAt(standingOn('acme/flow:deliver', 'deliver'), STAGES, bare)).toBeUndefined();
  expect(stageAt(standingOn('acme/flow:deliver', null), STAGES, bare)).toBeUndefined();
  expect(stageAt(standingOn('acme/flow:deliver', null), STAGES)).toBeUndefined();
  // Another pack's prefix is not this pack's retired workflow.
  const other = standingOn('acme/other:deliver', null);
  expect(stageAt(other, STAGES, [{ workflow: 'deliver', stage: 'build' }])).toBeUndefined();
});

test('a stage of the graph places as before, by record or by published name', () => {
  expect(stageAt(standingOn('acme/flow:plan', 'plan'), STAGES)).toBe('plan');
  expect(stageAt(standingOn('acme/flow:plan', null), STAGES)).toBe('plan');
});

test('an item with several listed failures names the one it stands at', () => {
  // Attention can list them in another order than their runs started.
  const read = {
    standing: { runId: 'r2', state: 'failed', pack: null },
    runs: [
      { id: 'r1', workflow: 'plan', pack: null, outcome: null },
      { id: 'r2', workflow: 'build', pack: null, outcome: null },
    ],
    questions: [
      {
        kind: 'stopped',
        stoppedIn: { runId: 'r1', workflow: 'plan', outcome: null },
        failed: { error: null, resumeRefusal: null },
      },
      {
        kind: 'stopped',
        stoppedIn: { runId: 'r2', workflow: 'build', outcome: null },
        failed: { error: null, resumeRefusal: null },
      },
    ],
  } as unknown as ItemRead;
  const reason = decisionReason(
    read,
    run => run.workflow,
    (_run, outcome) => outcome
  );
  expect(reason).toBe('build failed');
});

test('an item with a lost run and a lost preparation names the lost run it stands at', () => {
  // The engine stands the item at the lost run, though attention lists the preparation first.
  const read = {
    standing: { runId: 'r1', state: 'stopped', pack: null },
    runs: [
      { id: 'r1', workflow: 'build', pack: null, outcome: null },
      { id: 'r2', workflow: 'plan', pack: null, outcome: null },
    ],
    questions: [
      { kind: 'preparation_lost' },
      { kind: 'owner_lost', run: { id: 'r1' }, cause: 'its owner is gone' },
    ],
  } as unknown as ItemRead;
  const reason = decisionReason(
    read,
    run => run.workflow,
    (_run, outcome) => outcome
  );
  expect(reason).toBe('build: its owner is gone');
});

const HOLDER = '11111111-2222-3333-4444-555555555555';
const ON_ITEM = 'start of build on item issue-1 (binding build) was refused';
const held = (waitingFor: string, extra: object = {}) => ({
  checkoutHeld: { runId: HOLDER, waitingFor, ...extra },
});

// Each start carries the typed facts a console could word itself, beside the server's sentence.
test.each([
  ['a plain reason', {}, ': no default AI provider is set'],
  [
    'a limit',
    { limit: { name: 'rounds', starts: 2, granted: 1, used: 3 } },
    " at start limit 'rounds': 3 of 3 starts used",
  ],
  [
    'preparation',
    held('preparation'),
    `: run ${HOLDER} had handed the checkout to a start that was being prepared`,
  ],
  [
    'capacity',
    held('capacity', { requestId: 'q1' }),
    `: run ${HOLDER} had handed the checkout to start request q1, which was queued (archon start withdraw --start q1 releases it)`,
  ],
  [
    'asks',
    held('asks', { itemKey: 'issue-1' }),
    `: run ${HOLDER} had left open asks that will hand the checkout to another start (answer or withdraw them; archon workflow runs --item issue-1 lists them)`,
  ],
  [
    'waits',
    held('waits', { itemKey: 'issue-1' }),
    `: run ${HOLDER} had left open waits that will hand the checkout to another start (archon workflow runs --item issue-1 lists them)`,
  ],
])(
  "an item a refused start stopped says the server's words, and links its holder: %s",
  (_, facts, why) => {
    const start = { workflow: 'build', reasonText: 'the bare reason', ...facts };
    const read = {
      standing: { runId: null, state: 'stopped', pack: null },
      runs: [],
      questions: [{ kind: 'refused_start', start, cause: `the ${ON_ITEM}${why}` }],
    } as unknown as ItemRead;
    const reason = decisionReason(
      read,
      run => run.workflow,
      (_run, outcome) => outcome
    );
    expect(reason).toBe(`The ${ON_ITEM}${why}`);
    expect(startHolderId(read)).toBe('checkoutHeld' in facts ? HOLDER : undefined);
  }
);

/** Why an item stopped at its one run needs a decision, for the question attention lists. */
function reasonFor(question: object): string {
  const read = {
    standing: { runId: 'r1', state: 'stopped', pack: null },
    runs: [{ id: 'r1', workflow: 'build', pack: null, outcome: 'ready' }],
    questions: [question],
  } as unknown as ItemRead;
  return decisionReason(
    read,
    run => run.workflow,
    (_run, outcome) => outcome
  );
}

test("a stop appends the engine's cause, and its summary", () => {
  const stop = { kind: 'stopped', stoppedIn: { runId: 'r1', workflow: 'build', outcome: 'ready' } };
  const cause = 'the start of attend was refused: no default AI provider is set';
  expect(reasonFor({ ...stop, summary: 'Two findings are open.', cause })).toBe(
    'build ended (ready), but the start of attend was refused: no default AI provider is set. Two findings are open.'
  );
  // A cause that already ends its sentence gets no second full stop.
  expect(reasonFor({ ...stop, summary: 'Two findings are open.', cause: `${cause}.` })).toBe(
    'build ended (ready), but the start of attend was refused: no default AI provider is set. Two findings are open.'
  );
  expect(reasonFor({ ...stop, summary: null })).toBe('build ended (ready) and nothing followed');
});

test('a cancelled run says it was cancelled, not that it ended', () => {
  const reason = reasonFor({
    kind: 'stopped',
    stoppedIn: { runId: 'r1', workflow: 'build', outcome: null },
    summary: null,
    cancelled: true,
  });
  expect(reason).toBe('build was cancelled and nothing followed');
});

test('an item whose run no host continues says what the server says about it', () => {
  const cause = 'the worktree it runs in was removed';
  for (const reason of Object.keys(CANNOT_CONTINUE_LABEL))
    expect(reasonFor({ kind: 'unreadable', reason, cause, run: { id: 'r1' } })).toBe(
      `build cannot continue: ${cause}`
    );
  expect(reasonFor({ kind: 'owner_lost', cause, run: { id: 'r1' } })).toBe(`build: ${cause}`);
});

test('a queued item reads as preparing only while nothing else of it waits to start', () => {
  const read = (facts: object) =>
    ({
      standing: { runId: 'r1', state: 'queued', pack: null },
      runs: [{ id: 'r1', status: 'completed', observes: false }],
      queued: [],
      held: [],
      preparing: [{ receiptId: 'receipt' }],
      questions: [],
      holds: [],
      ...facts,
    }) as unknown as ItemRead;
  expect(stateChip(read({}))).toBe('preparing');
  expect(stateChip(read({ preparing: [] }))).toBe('queued');
  expect(stateChip(read({ queued: [{ requestId: 'q', movesItem: true }] }))).toBe('queued');
  // An observer's queued start moves the item nowhere, so its step being prepared still shows,
  // and the card shows what that step waits for.
  const beside = read({ queued: [{ requestId: 'obs', movesItem: false }] });
  expect(stateChip(beside)).toBe('preparing');
  expect(queuedWait(beside)).not.toBeNull();
  expect(queuedWait(beside)).toEqual(itemStartWait(beside));
  expect(stateChip(read({ runs: [{ id: 'r1', status: 'pending', observes: false }] }))).toBe(
    'queued'
  );
  // A pending run that observes the item moves it nowhere either: the step still reads as
  // being prepared, not as the observer's own wait.
  const watched = read({
    runs: [
      { id: 'r1', status: 'completed', observes: false },
      {
        id: 'o1',
        status: 'pending',
        observes: true,
        heldBehind: null,
        awaitingExecution: { hostId: 'mini' },
      },
    ],
  });
  expect(stateChip(watched)).toBe('preparing');
  expect(queuedWait(watched)?.text).toBe('Being prepared');
  // Its preparer is gone: the engine stands it stopped, and the card says why.
  expect(stateChip(read({ standing: { runId: 'r1', state: 'stopped', pack: null } }))).toBe(
    'stopped'
  );
});

test('a stopped item names the refused start its stop shows, and the run that held its checkout', () => {
  const read = {
    standing: { runId: 'r1', state: 'stopped', pack: null },
    runs: [{ id: 'r1', workflow: 'build', pack: null, outcome: 'ready' }],
    questions: [
      {
        kind: 'stopped',
        stoppedIn: { runId: 'r1', workflow: 'build', outcome: 'ready' },
        refusedStarts: [
          {
            workflow: 'review',
            reason: 'checkout_refused',
            reasonText: 'the checkout could not be handed on',
            checkoutHeld: { runId: 'r0000000-held', itemKey: 'pr-1' },
          },
        ],
      },
    ],
  } as unknown as ItemRead;
  expect(startHolderId(read)).toBe('r0000000-held');
});
