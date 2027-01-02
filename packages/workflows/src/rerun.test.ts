// @archon-test-isolated
import { makeDeps, makePlatform, makeProvider } from './child-runs/test-utils';
import { settlingProvider } from './test-settling-provider';
import { afterAll, describe, expect, mock, test } from 'bun:test';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { IAgentProvider } from '@archon/provider-contract';
import { trackTempRoots } from '@archon/paths/test-utils';
import { foldDagResumeSnapshot } from './dag-resume-snapshot';
import type { WorkflowResumeInput } from './engine-port';
import type { WorkflowDeps } from './deps';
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

/** A bash step that writes its id to `file`, then runs `then`. */
const noted = (file: string, id: string, depends_on: string[] = [], then = 'true') => ({
  id,
  depends_on,
  bash: `echo ${id} >> '${file}'; ${then}`,
});

/**
 * A run of the steps `nodesOf` gives, started in a world that is red and green once it stopped.
 * They write their names to `ran` (`noted`), and `world` is a file that exists when it is green.
 */
async function stopped(
  status: 'failed' | 'paused',
  nodesOf: (files: { ran: string; world: string }) => unknown[],
  deps: Partial<WorkflowDeps> = {}
) {
  const cwd = roots(mkdtempSync(join(tmpdir(), 'rerun-')));
  process.env.ARCHON_HOME = join(cwd, 'home');
  mkdirSync(join(cwd, 'checkout'));
  const world = join(cwd, 'world');
  const ran = join(cwd, 'ran');
  const store = await createFileWorkflowStore({ root: join(cwd, 'store') });
  const engine = new InProcessWorkflowEngine({ ...makeDeps(store), ...deps });
  const workflow = workflowOf(nodesOf({ ran, world }));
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
  expect((await read()).status).toBe(status);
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

/** A run that failed because its `checks` step read the world red and recorded so. */
const failedOnRed = () =>
  stopped('failed', ({ ran, world }) => [
    noted(ran, 'before'),
    noted(ran, 'checks', ['before'], `[ -f '${world}' ] && echo green || echo red`),
    noted(ran, 'verdict', ['checks'], '[ $checks.output = green ]'),
  ]);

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

test('a loop that runs again starts fresh: the unfinished steps of its body are forgotten', async () => {
  const nodeOf = (node: object) => workflowOf([node]).nodes[0];
  const started = (path: string, node: DagNode, loops: string[]) => {
    const loopPath = loops.map(groupId => ({ groupId, iteration: 1 }));
    const invocation = newNodeInvocation(loopPath);
    return serializeNodeStateRecord(startNodeExecution({ runId: 'run', path, node, invocation }));
  };
  const settings = {
    until_bash: 'true',
    max_iterations: 2,
    nodes: [{ id: 'draft', prompt: 'Write' }],
  };
  const write = nodeOf({ id: 'write', loop: settings });
  const prep = nodeOf({
    id: 'prep',
    loop: { until_bash: 'true', max_iterations: 2, nodes: [{ id: 'write', loop: settings }] },
  });
  const rows = [
    started('prep', prep, []),
    started('prep.write', write, ['prep']),
    // A step of the run's own graph whose id only looks like one of the body.
    started('prep.note', nodeOf({ id: 'prep.note', loop: settings }), []),
    serializeNodeStateRecord({
      runId: 'run',
      path: 'prep',
      node: describeExecutionNode(prep),
      cache: { action: 'invalidated', invalidatingDeps: [], requestedBy: 'operator' },
    }),
  ].map(row => ({ ...row, created_at: '2026-01-01T00:00:00.000Z' }));
  const { unfinishedInvocations } = await foldDagResumeSnapshot(rows, 'run');
  expect([...(unfinishedInvocations?.values() ?? [])].map(({ path }) => path)).toEqual([
    'prep.note',
  ]);
});

test('a step that failed before the run paused runs again, and the open question stays open', async () => {
  const { resume, ranSince, read } = await stopped('paused', ({ ran, world }) => [
    noted(ran, 'checks', [], `[ -f '${world}' ]`),
    { id: 'ask', wait: { attention: 'Which name?' } },
    noted(ran, 'use', ['ask']),
  ]);
  expect(ranSince()).toEqual(['checks']);
  const question = (await read()).metadata.wait;

  expect(await resume({ rerun: asked('checks') })).toBe('paused');
  expect(ranSince()).toEqual(['checks']);
  expect((await read()).metadata.wait).toEqual(question);

  // A resume that names no step goes on with an empty answer, as before.
  expect(await resume()).toBe('completed');
  expect(ranSince()).toEqual(['use']);
});

test('a later step continues the session of the agent step that ran again', async () => {
  const continued: unknown[] = [];
  const sendQuery = mock(function* (_prompt?: string, _cwd?: string, session?: string) {
    continued.push(session);
    yield { type: 'agent_message_chunk', text: 'done' };
    const tokens = { input: 1, output: 1, cacheRead: 0, cacheWrite: 0 };
    const sessionId = `session-${String(continued.length)}`;
    yield { type: 'result', sessionId, tokens, resumed: session !== undefined };
  });
  const { resume } = await stopped(
    'failed',
    ({ world }) => [
      { id: 'plan', prompt: 'Plan' },
      { id: 'gate', depends_on: ['plan'], bash: `[ -f '${world}' ]` },
      { id: 'build', depends_on: ['gate'], prompt: 'Build', context: { resume: 'plan' } },
    ],
    {
      getAgentProvider: () =>
        settlingProvider({ ...makeProvider(), sendQuery }) as unknown as IAgentProvider,
    }
  );
  expect(await resume({ rerun: asked('plan') })).toBe('completed');
  expect(continued).toEqual([undefined, undefined, 'session-2']);
});

describe('planRerun', () => {
  const body = (nodes: unknown[]) => ({ until_bash: 'exit 0', max_iterations: 2, nodes });
  const workflow = workflowOf([
    { id: 'build', bash: 'true' },
    { id: 'polish', depends_on: ['build'], loop: body([{ id: 'fix', bash: 'true' }]) },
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
    ['a loop', 'polish', 'loop'],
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
