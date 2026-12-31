// @archon-test-isolated
import { makeDeps, makePlatform } from './child-runs/test-utils';
import { InMemoryStore } from './child-runs/test-store';
import { afterEach, beforeEach, expect, test } from 'bun:test';
import { mkdir, mkdtemp, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { removeTempTree } from '@archon/paths/test-utils';
import { executeWorkflow } from './executor';
import {
  buildNodeOutcomes,
  buildTerminalRecord,
  type TerminalRecordEvent,
  terminalReason,
} from './terminal-record';
import type { TerminalRecord } from './schemas/terminal-record';
import type { WorkflowRun } from './schemas/workflow-run';
import { discoverWorkflows } from './workflow-discovery';

let cwd: string;
const originalArchonHome = process.env.ARCHON_HOME;

beforeEach(async () => {
  cwd = await mkdtemp(join(tmpdir(), 'fan-out-failures-'));
  await mkdir(join(cwd, '.archon', 'workflows'), { recursive: true });
  process.env.ARCHON_HOME = join(cwd, 'home');
});

afterEach(async () => {
  await removeTempTree(cwd);
  if (originalArchonHome === undefined) delete process.env.ARCHON_HOME;
  else process.env.ARCHON_HOME = originalArchonHome;
});

const list = (id: string, include: string, join: string): string => `  - id: ${id}
    include: ${include}
    fan_out: { items: '["a","b"]', as: item, join: ${join} }
`;
const last = `  - id: last
    depends_on: [each]
    bash: "echo last-broke >&2; exit 1"
`;

/** The blocks a list runs per item: each fails for item `a` only, but `calls` for both. */
const BLOCKS: Record<string, string> = {
  broken: '  - id: run\n    bash: "echo item-a-broke >&2; exit 1"\n',
  checks: `  - id: check
    bash: "if [ $INPUTS.item = a ]; then echo item-a-broke >&2; exit 1; fi"
`,
  calls: '  - id: check\n    workflow: broken\n',
  nested: list('inner', 'checks', 'all_success'),
};

interface MainRun {
  run: WorkflowRun;
  events: TerminalRecordEvent[];
  record: TerminalRecord;
  /** Resumes the run as if its first pass had recorded only `events`. */
  resumeAfter(events: InMemoryStore['events']): Promise<TerminalRecord>;
  store: InMemoryStore;
}

async function runMain(nodes: string): Promise<MainRun> {
  const write = (name: string, body: string): Promise<void> =>
    writeFile(
      join(cwd, '.archon', 'workflows', `${name}.yaml`),
      `name: ${name}\ndescription: ${name}\nmutates_checkout: false\n${body}`
    );
  for (const [name, body] of Object.entries(BLOCKS)) {
    const inputs = name === 'broken' ? '' : 'inputs:\n  item: { required: true }\n';
    await write(name, `${inputs}nodes:\n${body}`);
  }
  await write('main', `nodes:\n${nodes}`);
  const { workflows, errors } = await discoverWorkflows(cwd, { loadDefaults: false });
  const main = workflows.find(({ workflow }) => workflow.name === 'main')?.workflow;
  if (!main) throw new Error(`main did not load: ${JSON.stringify(errors)}`);
  const store = new InMemoryStore();
  await executeWorkflow(makeDeps(store), makePlatform(), 'conv-plat', cwd, main, 'goal', {
    conversationId: 'conv-db',
  });
  const run = [...store.runs.values()].find(({ workflow_name }) => workflow_name === 'main');
  if (!run) throw new Error('main has no run');
  const eventsOf = () => store.events.filter(({ workflow_run_id }) => workflow_run_id === run.id);
  const resumeAfter = async (events: InMemoryStore['events']): Promise<TerminalRecord> => {
    store.events = events;
    const prior = await store.getDagResumeSnapshot(run.id);
    await executeWorkflow(
      makeDeps(store),
      makePlatform(),
      'conv-plat',
      cwd,
      main,
      'goal',
      undefined,
      {
        preCreatedRun: await store.resumeWorkflowRun(run.id),
        priorCompletedNodes: prior.completedNodeOutputs,
        priorUsage: prior,
      }
    );
    const resumed = await store.getWorkflowRun(run.id);
    if (!resumed) throw new Error('main has no run');
    return recordOf(resumed, eventsOf());
  };
  const events = eventsOf();
  return { run, events, record: recordOf(run, events), resumeAfter, store };
}

const recordOf = (run: WorkflowRun, events: readonly TerminalRecordEvent[]): TerminalRecord =>
  buildTerminalRecord({ run, events, artifacts: { root: null, files: [], limitations: [] } });

for (const [step, block] of [
  ['a command', 'checks'],
  ['a workflow: child', 'calls'],
  ['a list of its own', 'nested'],
]) {
  test(`a join that takes an item's failure leaves the step that failed the run named, when the item fails in ${step}`, async () => {
    const { run, events, record } = await runMain(list('each', block, 'all_done') + last);
    expect(run.status).toBe('failed');
    expect(record.nodes).toContainEqual(
      expect.objectContaining({ node_id: 'each', state: 'completed' })
    );
    expect(record.first_failed_node).toBe('last');
    expect(terminalReason(record)[0]).toContain('last-broke');
    // What a node reads in `$NODE_OUTCOMES_FILE` still starts at the item.
    expect(buildNodeOutcomes(run, events).first_failed_node).toEndWith('__check');
  });

  test(`a list that fails of its items names the item's step, when the item fails in ${step}`, async () => {
    const { run, record } = await runMain(list('each', block, 'all_success') + last);
    expect(run.status).toBe('failed');
    expect(record.first_failed_node).toEndWith('__check');
    expect(terminalReason(record)[0]).toContain('item-a-broke');
  });
}

test("a list inside a loop round is told by its own round's join", async () => {
  const rounds = (join: string): string => `  - id: rounds
    loop_group:
      max_iterations: 2
      until_bash: exit 1
      nodes:
${(list('each', 'checks', join) + last).replace(/^/gm, '      ').trimEnd()}
`;
  expect((await runMain(rounds('all_done'))).record.first_failed_node).toBe('rounds.last');
  expect((await runMain(rounds('all_success'))).record.first_failed_node).toEndWith('__check');
});

test('a run recorded before invocations named their lists still names its first failure', async () => {
  const { run, events } = await runMain(list('each', 'checks', 'all_done') + last);
  const old = events.map(event => {
    const { invocation, ...data } = (event.data ?? {}) as { invocation?: object };
    if (invocation === undefined) return event;
    return { ...event, data: { ...data, invocation: { ...invocation, fanOutPath: undefined } } };
  });
  expect(recordOf(run, old).first_failed_node).toEndWith('__check');
});

test('an item an earlier version left without its list gets it when the run resumes', async () => {
  const { store, resumeAfter } = await runMain(list('each', 'checks', 'all_done') + last);
  const joined = store.events.findIndex(
    ({ step_name, event_type }) => step_name === 'each' && event_type === 'node_completed'
  );
  expect(joined).toBeGreaterThan(0);
  const old = store.events.slice(0, joined).map(event => {
    const { node, invocation, ...data } = (event.data ?? {}) as {
      node?: { kind: string };
      invocation?: object;
    };
    if (node?.kind !== 'compose_fan_out_instance') return event;
    return {
      ...event,
      data: { ...data, node, invocation: { ...invocation, fanOutPath: undefined } },
    };
  });
  expect(old).not.toEqual(store.events.slice(0, joined));
  expect((await resumeAfter(old)).first_failed_node).toBe('last');
});
