import { expect, test } from 'bun:test';
import type { ItemRead } from '../../skills/items';
import { decisionReason, stageAt } from './standing';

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
        start: { workflow: 'stage-ai', reason: 'no_default_provider' },
      },
    ],
  } as unknown as ItemRead;
  const reason = decisionReason(
    read,
    run => run.workflow,
    (_run, outcome) => outcome
  );
  expect(reason).toBe('The start of stage-ai was refused (no_default_provider)');
});
