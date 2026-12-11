import { expect, test } from 'bun:test';
import type { ItemRead } from '../../skills/items';
import { itemStartWait } from '../../lib/start-wait';
import { decisionReason, stageAt, startHolder, stateChip } from './standing';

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

test('a failed item names the run its stop names, not a later run that completed', () => {
  // An unknown-outcome failure stays listed after a later run on the item ended.
  const read = {
    standing: { runId: 'r2', state: 'failed', pack: null },
    runs: [
      { id: 'r1', workflow: 'build', pack: null, outcome: null },
      { id: 'r2', workflow: 'plan', pack: null, outcome: 'planned' },
    ],
    questions: [
      {
        kind: 'stopped',
        stoppedIn: { runId: 'r1', workflow: 'build', outcome: null },
        failed: { error: null, outcomeUnknown: ['write'] },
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
    questions: [{ kind: 'preparation_lost' }, { kind: 'owner_lost', run: { id: 'r1' } }],
  } as unknown as ItemRead;
  const reason = decisionReason(
    read,
    run => run.workflow,
    (_run, outcome) => outcome
  );
  expect(reason).toBe('build lost the process running it');
});

test('an item a refused start stopped names that start, not a run that ended', () => {
  const read = {
    standing: { runId: null, state: 'stopped', pack: null },
    runs: [],
    questions: [
      {
        kind: 'refused_start',
        start: {
          workflow: 'stage-ai',
          reason: 'no_default_provider',
          reasonText: 'no default AI provider is set',
        },
      },
    ],
  } as unknown as ItemRead;
  const reason = decisionReason(
    read,
    run => run.workflow,
    (_run, outcome) => outcome
  );
  expect(reason).toBe('The start of stage-ai was refused: no default AI provider is set');
});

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

test('a stop names the limit or the refusal that caused it', () => {
  const stop = { kind: 'stopped', stoppedIn: { runId: 'r1', workflow: 'build', outcome: 'ready' } };
  const limited = reasonFor({
    ...stop,
    summary: 'Two findings are open.',
    limit: { name: 'fix', starts: 2, granted: 1, used: 3, bindingId: 'b', workflow: 'plan' },
  });
  for (const fact of ['plan', "'fix'", '3 of 3', 'Two findings are open.'])
    expect(limited).toContain(fact);
  const refused = reasonFor({
    ...stop,
    summary: null,
    refused: [
      { workflow: 'land', reason: 'run_as_user_failed' },
      {
        workflow: 'attend',
        reason: 'file_setting_missing',
        fileSetting: { setting: 'policy', path: 'docs/policy.md', origin: 'project' },
      },
    ],
  });
  for (const fact of ['land', 'run as user failed', 'attend', 'policy', 'docs/policy.md'])
    expect(refused).toContain(fact);
  for (const reason of [limited, refused]) expect(reason).not.toContain('nothing followed');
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
  const detail = 'the worktree it runs in was removed. Abandon it, then start it again.';
  expect(
    reasonFor({ kind: 'unreadable', reason: 'continuation_given_up', detail, run: { id: 'r1' } })
  ).toContain(detail);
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
  expect(startHolder(beside)).not.toBeNull();
  expect(startHolder(beside)).toEqual(itemStartWait(beside));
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
  expect(startHolder(watched)?.text).toBe('Being prepared');
  // Its preparer is gone: the engine stands it stopped, and the card says why.
  expect(stateChip(read({ standing: { runId: 'r1', state: 'stopped', pack: null } }))).toBe(
    'stopped'
  );
});
