// @archon-test-isolated
import { makeDeps, makePlatform } from './child-runs/test-utils';
import { afterAll, describe, expect, test } from 'bun:test';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { trackTempRoots } from '@archon/paths/test-utils';
import { foldDagResumeSnapshot } from './dag-resume-snapshot';
import type { WorkflowResumeInput } from './engine-port';
import { createFileWorkflowStore } from './file-store';
import { resolveWorkflow } from './graph-plan';
import { InProcessWorkflowEngine } from './in-process-engine';
import { describeExecutionNode, newNodeInvocation, startNodeExecution } from './node-execution';
import { serializeNodeStateRecord } from './node-record-serialization';
import { planRerun, RerunRefusedError } from './rerun';
import { dagNodeSchema, type DagNode } from './schemas';
import { readRerunRequests, type RerunRequest } from './schemas/run-rerun';

const roots = trackTempRoots();
const home = process.env.ARCHON_HOME;
afterAll(() => {
  if (home === undefined) delete process.env.ARCHON_HOME;
  else process.env.ARCHON_HOME = home;
});

const workflowOf = (nodes: unknown[]) =>
  resolveWorkflow({
    name: 'deliver',
    description: 'deliver',
    mutates_checkout: false,
    nodes: nodes.map(node => dagNodeSchema.parse(node)),
  });

const asked = (...steps: string[]): RerunRequest => ({
  steps,
  reason: 'the test passed on a repeat',
  requested: {
    at: '2026-01-01T00:00:00.000Z',
    via: 'cli',
    by: { declared: 'ops' },
    byProof: 'declared',
    fromRun: null,
  },
});

/**
 * A run that failed because its `checks` step read the world red and recorded so, in a world
 * that is green now. Each step writes its name to a file when it runs.
 */
async function failedOnRed() {
  const cwd = roots(mkdtempSync(join(tmpdir(), 'rerun-')));
  process.env.ARCHON_HOME = join(cwd, 'home');
  mkdirSync(join(cwd, 'checkout'));
  const world = join(cwd, 'world');
  const ran = join(cwd, 'ran');
  const store = await createFileWorkflowStore({ root: join(cwd, 'store') });
  const engine = new InProcessWorkflowEngine(makeDeps(store));
  const workflow = workflowOf([
    { id: 'before', bash: `echo before >> '${ran}'` },
    {
      id: 'checks',
      depends_on: ['before'],
      bash: `echo checks >> '${ran}'; if [ -f '${world}' ]; then echo green; else echo red; fi`,
    },
    {
      id: 'verdict',
      depends_on: ['checks'],
      bash: `echo verdict >> '${ran}'; [ $checks.output = green ]`,
    },
  ]);
  const call = {
    platform: makePlatform(),
    conversationId: 'conv',
    cwd: join(cwd, 'checkout'),
    userMessage: '',
  };
  const first = await engine.submit({ ...call, workflow });
  if (first.workflowRunId === undefined) throw new Error('No run was created');
  const runId = first.workflowRunId;
  const read = async () => {
    const run = await store.getWorkflowRun(runId);
    if (!run) throw new Error('Missing run');
    return run;
  };
  expect((await read()).status).toBe('failed');
  writeFileSync(world, '');
  return {
    store,
    read,
    /** The steps that ran since the last call. */
    ranSince: () => {
      const steps = existsSync(ran) ? readFileSync(ran, 'utf8').trim().split('\n') : [];
      writeFileSync(ran, '');
      return steps.filter(step => step !== '');
    },
    resume: async (options: Pick<WorkflowResumeInput, 'rerun' | 'prepareExecution'> = {}) => {
      const run = await read();
      const resumed = await engine.resume({ ...call, run, legacyWorkflow: workflow, ...options });
      await resumed.settled;
      return (await read()).status;
    },
  };
}

test('a step that recorded an outdated red result runs again with what depends on it, and the run finishes', async () => {
  const { resume, ranSince, store, read } = await failedOnRed();
  expect(ranSince()).toEqual(['before', 'checks', 'verdict']);
  expect(await resume()).toBe('failed');
  expect(ranSince()).toEqual(['verdict']);

  expect(await resume({ rerun: asked('checks') })).toBe('completed');
  expect(ranSince()).toEqual(['checks', 'verdict']);
  const events = await store.listWorkflowEvents((await read()).id);
  expect(readRerunRequests(events)).toEqual([asked('checks')]);
});

test('the request holds when the resume stops before its first step', async () => {
  const { resume, ranSince } = await failedOnRed();
  ranSince();
  const stopped = resume({
    rerun: asked('checks'),
    prepareExecution: async () => {
      throw new Error('the container did not start');
    },
  });
  await expect(stopped).rejects.toThrow('the container did not start');
  expect(ranSince()).toEqual([]);

  expect(await resume()).toBe('completed');
  expect(ranSince()).toEqual(['checks', 'verdict']);
});

test('a refused request leaves the run as it was', async () => {
  const { resume, store, read } = await failedOnRed();
  const before = await read();
  const events = await store.listWorkflowEvents(before.id);
  await expect(resume({ rerun: asked('checks', 'nope') })).rejects.toBeInstanceOf(
    RerunRefusedError
  );
  expect(await read()).toEqual(before);
  expect(await store.listWorkflowEvents(before.id)).toEqual(events);
});

test('a loop group that runs again starts fresh: the unfinished steps of its body are forgotten', async () => {
  const nodeOf = (node: object) => workflowOf([node]).nodes[0];
  const started = (path: string, node: DagNode, groups: string[]) => {
    const loopPath = groups.map(groupId => ({ groupId, iteration: 1 }));
    const invocation = newNodeInvocation(loopPath);
    return serializeNodeStateRecord(startNodeExecution({ runId: 'run', path, node, invocation }));
  };
  const loop = { prompt: 'Write', until_bash: 'true', max_iterations: 2 };
  const write = nodeOf({ id: 'write', loop });
  const group = nodeOf({
    id: 'prep',
    loop_group: { until_bash: 'true', max_iterations: 2, nodes: [{ id: 'write', loop }] },
  });
  const rows = [
    started('prep', group, []),
    started('prep.write', write, ['prep']),
    // A step of the run's own graph whose id only looks like one of the body.
    started('prep.note', nodeOf({ id: 'prep.note', loop }), []),
    serializeNodeStateRecord({
      runId: 'run',
      path: 'prep',
      node: describeExecutionNode(group),
      cache: { action: 'invalidated', invalidatingDeps: [], requestedBy: 'operator' },
    }),
  ].map(row => ({ ...row, created_at: '2026-01-01T00:00:00.000Z' }));
  const { unfinishedInvocations } = await foldDagResumeSnapshot(rows, 'run');
  expect([...(unfinishedInvocations?.values() ?? [])].map(({ path }) => path)).toEqual([
    'prep.note',
  ]);
});

describe('planRerun', () => {
  const body = (nodes: unknown[]) => ({ until_bash: 'exit 0', max_iterations: 2, nodes });
  const workflow = workflowOf([
    { id: 'build', bash: 'true' },
    { id: 'polish', depends_on: ['build'], loop_group: body([{ id: 'fix', bash: 'true' }]) },
    { id: 'ask', depends_on: ['polish'], wait: { attention: 'Go on?' } },
    { id: 'notify', depends_on: ['ask', 'build'], bash: 'true' },
    { id: 'before-child', bash: 'true' },
    { id: 'between', depends_on: ['before-child'], bash: 'true' },
    { id: 'child', depends_on: ['between'], workflow: 'kid' },
    { id: 'before-list', bash: 'true' },
    {
      id: 'list',
      depends_on: ['before-list'],
      workflow: 'kid',
      fan_out: { items: '["a"]', as: 'ARGUMENTS' },
    },
    { id: 'retry', loop: { prompt: 'Try', until_bash: 'true', max_iterations: 2 } },
  ]);

  test('takes the named steps once and everything after them, loops and waits included', () => {
    const plan = planRerun(workflow, asked('notify', 'build', 'notify'));
    expect(plan.request.steps).toEqual(['notify', 'build']);
    expect(plan.steps.map(({ node, invalidatingDeps }) => [node.id, invalidatingDeps])).toEqual([
      ['build', []],
      ['polish', ['build']],
      ['ask', ['polish']],
      ['notify', ['ask', 'build']],
    ]);
  });

  test.each([
    ['an unknown step', 'nope', 'deliver'],
    ['a step inside a loop', 'fix', 'polish'],
    ['a step inside a loop by its step name', 'polish.fix', 'polish'],
    ['a loop group', 'polish', 'loop'],
    ['a loop', 'retry', 'loop'],
    ['a wait', 'ask', 'wait'],
    ['a sub-run', 'child', 'sub-run'],
    ['a fan-out', 'list', 'fan-out'],
    ['a step with a sub-run after it', 'before-child', "'child'"],
    ['a step with a fan-out after it', 'before-list', "'list'"],
  ])('refuses %s, naming it and why', (_case, step, why) => {
    let refusal: unknown;
    try {
      planRerun(workflow, asked('build', step));
    } catch (error) {
      refusal = error;
    }
    if (!(refusal instanceof RerunRefusedError)) throw new Error('expected a refusal');
    expect(refusal.step).toBe(step);
    expect(refusal.message).toContain(why);
  });
});
