import { describe, expect, test } from 'bun:test';
import { activeRuns, done, progressOf, running } from '../components/run-views.test-fixtures';
import type { Run } from '../primitives/run';
import { runActivity, runPosition } from './run-view';
import { runningModels, runsOnlyCommands, stepModelLabel, stepModelName } from './step-model';

const { bareRun, commandRun, parallelRun, quietRun, startingRun, titledRun } = activeRuns();

describe('runPosition', () => {
  test('one running step is its place among the steps', () => {
    expect(runPosition(titledRun)).toEqual({ kind: 'step', index: 3, total: 7, name: 'implement' });
  });

  test('two or more running steps run at once', () => {
    expect(runPosition(parallelRun)).toEqual({
      kind: 'parallel',
      names: ['code', 'tests', 'docs'],
    });
  });

  test('a run with no step started yet is starting, whether it has a graph or not', () => {
    expect(runPosition(startingRun)).toEqual({ kind: 'starting' });
    expect(
      runPosition({
        ...startingRun,
        progress: progressOf({ steps: [{ node_id: 'plan', state: 'pending' }] }),
      })
    ).toEqual({ kind: 'starting' });
  });

  test('a paused run, one waiting to start or one whose owner is gone is not said to be starting', () => {
    expect(runPosition({ ...startingRun, status: 'paused' })).toBeNull();
    expect(runPosition({ ...startingRun, waitingToStart: true })).toBeNull();
    expect(runPosition({ ...startingRun, ownerObservation: 'unreachable' })).toBeNull();
    expect(
      runActivity({ ...startingRun, ownerObservation: 'unreachable' }, Date.now())?.kind
    ).not.toBe('starting');
  });

  test('a run between steps says how many are done', () => {
    expect(
      runPosition({
        ...titledRun,
        progress: progressOf({
          steps: [done('plan', 'opus'), { node_id: 'pr', state: 'pending' }],
        }),
      })
    ).toEqual({ kind: 'between', done: 1, total: 2 });
  });

  test('a run with no progress names its active nodes, or nothing', () => {
    expect(runPosition(bareRun)).toEqual({ kind: 'nodes', names: ['implement'] });
    expect(runPosition({ ...bareRun, activeNodes: [] })).toBeNull();
  });

  test('a node waiting for a provider slot says so wherever the run names it', () => {
    const queuedNodes = [{ node_id: 'implement', provider: 'codex' }];
    const waiting = 'implement (waiting for a codex slot)';
    expect(runPosition({ ...titledRun, queuedNodes })).toMatchObject({ name: waiting });
    expect(runPosition({ ...bareRun, queuedNodes })).toEqual({ kind: 'nodes', names: [waiting] });
    expect(
      runPosition({ ...parallelRun, queuedNodes: [{ node_id: 'tests', provider: 'claude' }] })
    ).toEqual({
      kind: 'parallel',
      names: ['code', 'tests (waiting for a claude slot)', 'docs'],
    });
  });
});

describe('runActivity', () => {
  test('a live run that recorded something lately is active', () => {
    expect(runActivity(titledRun, Date.now())).toEqual({ kind: 'active', label: 'active 4m ago' });
  });

  test('a live run silent past the threshold is quiet', () => {
    expect(runActivity(quietRun, Date.now())).toEqual({ kind: 'quiet', minutes: 13 });
  });

  test('a run in a shell command is running one, however long it has been silent', () => {
    expect(runActivity(commandRun, Date.now())).toEqual({ kind: 'command' });
  });

  test('a child-run wait is silent by design but no shell command, so it reads as active', () => {
    const waiting: Run = {
      ...titledRun,
      progress: progressOf({
        steps: [{ node_id: 'child', state: 'running' }],
        silent_by_design: true,
      }),
    };
    expect(runActivity(waiting, Date.now())).toEqual({ kind: 'active', label: 'active 4m ago' });
  });

  test('a run with no step started is starting', () => {
    expect(runActivity(startingRun, Date.now())).toEqual({ kind: 'starting' });
  });

  test('a paused run, and one without progress, has no activity to show', () => {
    expect(runActivity({ ...titledRun, status: 'paused' }, Date.now())).toBeNull();
    expect(runActivity(bareRun, Date.now())).toBeNull();
  });
});

describe('step models', () => {
  test('the short name is the model as recorded, else the provider', () => {
    expect(stepModelName(running('a', 'claude', 'opus'))).toBe('opus');
    expect(stepModelName({ node_id: 'a', state: 'running', provider: 'pi' })).toBe('pi');
    expect(stepModelName({ node_id: 'a', state: 'running' })).toBeNull();
  });

  test('a step is labelled by its model and tier, or as a command, or not at all', () => {
    expect(stepModelLabel(running('a', 'claude', 'opus'))).toBe('opus ← large');
    expect(stepModelLabel({ node_id: 'a', state: 'running', provider: 'pi' })).toBe('pi');
    expect(stepModelLabel(done('a'))).toBe('command');
    expect(stepModelLabel({ node_id: 'a', state: 'running' })).toBeNull();
  });

  test('running models are distinct by provider and model, in step order', () => {
    const models = runningModels(parallelRun.progress?.steps ?? []);
    expect(models.map(model => model.name)).toEqual(['opus', 'sonnet']);
    expect(models.map(model => model.key)).toEqual(['claude/opus', 'claude/sonnet']);
  });

  test('a run runs only commands when every running step is one', () => {
    expect(runsOnlyCommands(commandRun.progress?.steps ?? [])).toBe(true);
    expect(runsOnlyCommands(titledRun.progress?.steps ?? [])).toBe(false);
    expect(runsOnlyCommands([])).toBe(false);
  });
});
