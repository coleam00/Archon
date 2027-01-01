// @archon-test-isolated
import { makeDeps, makePlatform } from './child-runs/test-utils';
import { InMemoryStore } from './child-runs/test-store';
import { afterEach, beforeEach, expect, test } from 'bun:test';
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { removeTempTree } from '@archon/paths/test-utils';
import { executeWorkflow } from './executor';
import { FAILED_RUN_EVENT_TYPES, readFailedResume } from './failed-run-resume';
import { hydrateResumableRun } from './run-resume';
import { discoverWorkflows } from './workflow-discovery';
import { captureWorkflowSource } from './workflow-source';

/** Whether a resume is offered for a run that failed over a sub-run, by the real executor. */

const home = process.env.ARCHON_HOME;
let cwd: string;
let store: InMemoryStore;

beforeEach(() => {
  cwd = mkdtempSync(join(tmpdir(), 'failed-run-resume-'));
  mkdirSync(join(cwd, '.archon', 'workflows'), { recursive: true });
  process.env.ARCHON_HOME = join(cwd, 'home');
  store = new InMemoryStore();
  store.readCheckoutRefusal = async () => undefined;
  write('kid', '  - id: work\n    bash: exit 1\n');
});

afterEach(async () => {
  await removeTempTree(cwd);
  if (home === undefined) delete process.env.ARCHON_HOME;
  else process.env.ARCHON_HOME = home;
});

function write(name: string, nodes: string): void {
  writeFileSync(
    join(cwd, '.archon', 'workflows', `${name}.yaml`),
    `name: ${name}\ndescription: ${name}\nmutates_checkout: false\nnodes:\n${nodes}`
  );
}

const overKid = '  - id: hand-off\n    workflow: kid\n';
const fanOut = (join: string) =>
  `${overKid}    fan_out: { items: '["a"]', as: ARGUMENTS, join: ${join} }\n`;

const runOf = (workflow: string) => {
  const run = [...store.runs.values()].find(each => each.workflow_name === workflow);
  if (run === undefined) throw new Error(`No run of ${workflow}`);
  return run;
};

/** Run `parent`, or resume the failed run of it, and expect it to fail. */
async function parentFails(resumed = false): Promise<void> {
  const deps = makeDeps(store);
  const { workflows, errors } = await discoverWorkflows(cwd, { loadDefaults: false });
  const found = workflows.find(({ workflow }) => workflow.name === 'parent');
  if (found === undefined) throw new Error(JSON.stringify(errors));
  const resume = resumed
    ? ((await hydrateResumableRun(deps, runOf('parent'))) ?? {
        preCreatedRun: await store.resumeWorkflowRun(runOf('parent').id),
      })
    : undefined;
  const origin = { conversationId: 'conv' };
  const platform = makePlatform();
  await executeWorkflow(deps, platform, 'conv', cwd, found.workflow, 'goal', origin, resume);
  expect(runOf('parent').status).toBe('failed');
}

async function resumeRefusal(): Promise<string | null> {
  const run = runOf('parent');
  const events = await store.listEventsForRuns([run.id], FAILED_RUN_EVENT_TYPES);
  return (await readFailedResume(store, run, events.get(run.id) ?? [])).resumeRefusal;
}

test.each([
  ['a workflow: node', overKid],
  ['a fan-out that needs every item', fanOut('all_success')],
  ['a sub-run one level down', '  - id: down\n    workflow: middle\n'],
])('a cancelled sub-run refuses the resume: %s', async (_shape, nodes) => {
  write('middle', overKid);
  write('parent', nodes);
  await parentFails();
  // Its sub-run failed, and a resume runs that again.
  expect(await resumeRefusal()).toBeNull();

  await store.cancelWorkflowRun(runOf('kid').id);
  expect(await resumeRefusal()).toBe('child_cancelled');
  await parentFails(true);
  expect(runOf('kid').status).toBe('cancelled');
  expect(await resumeRefusal()).toBe('child_cancelled');
});

test.each([
  ['a workflow: node', overKid],
  ['a sub-run one level down', '  - id: down\n    workflow: middle\n'],
])('a sub-run that cancelled on its first run refuses the resume: %s', async (_shape, nodes) => {
  write('kid', '  - id: stop\n    cancel: nothing to do\n');
  write('middle', overKid);
  write('parent', nodes);
  await parentFails();
  expect(runOf('kid').status).toBe('cancelled');
  // No node names the sub-run as a failed one: what it records for a cancelled one is enough.
  const naming = store.events.filter(
    ({ event_type, data }) =>
      event_type === 'node_failed' && JSON.stringify(data).includes(runOf('kid').id)
  );
  expect(naming.map(({ data }) => data?.failure_kind)).toEqual(['cancelled']);
  expect(await resumeRefusal()).toBe('child_cancelled');
});

test.each([
  ['a captured workflow that no longer loads', 'loop_group', 'workflow_not_loadable', {}],
  ['one that loads', 'loop', null, {}],
  // Its files can be readable here, but that home may have a version that loads them.
  ["another home's", 'loop_group', 'other_home', { home_id: 'another' }],
])('the resume of a failed run: %s', async (_case, key, refusal, home) => {
  write('parent', '  - id: last\n    bash: exit 1\n');
  await parentFails();
  // What the run started from, by the version that started it: its loop ended before the failure.
  write(
    'parent',
    `  - id: rounds\n    ${key}:\n      max_iterations: 1\n      until_bash: 'true'\n` +
      "      nodes: [{ id: step, bash: 'true' }]\n" +
      '  - id: last\n    depends_on: [rounds]\n    bash: exit 1\n'
  );
  const captureRoot = join(cwd, 'capture');
  const { manifest } = await captureWorkflowSource({ sourceRoot: cwd, captureRoot });
  runOf('parent').metadata.workflow_source = {
    ...manifest,
    ...home,
    version: 1,
    root: captureRoot,
  };
  expect(await resumeRefusal()).toBe(refusal);
});

test('a fan-out child the engine cancelled itself keeps the resume, which runs it again', async () => {
  write('parent', fanOut('all_success'));
  await parentFails();
  await store.cancelFanOutRun(runOf('kid').id, 'fan_out_orphan');
  expect(await resumeRefusal()).toBeNull();
  await parentFails(true);
  expect(runOf('kid').status).toBe('failed');
});

test('a cancelled item its join accepted keeps the resume of a later failure', async () => {
  write(
    'parent',
    `${fanOut('all_done')}  - id: later\n    depends_on: [hand-off]\n    bash: exit 1\n`
  );
  await parentFails();
  await store.cancelWorkflowRun(runOf('kid').id);
  expect(await resumeRefusal()).toBeNull();
});
