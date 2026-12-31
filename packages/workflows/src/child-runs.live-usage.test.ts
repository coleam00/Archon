// @archon-test-isolated
import { makeDeps, makePlatform } from './child-runs/test-utils';
import { InMemoryStore } from './child-runs/test-store';
import { afterEach, expect, it } from 'bun:test';
import { mkdir, mkdtemp, writeFile } from 'node:fs/promises';
import { hostname, tmpdir } from 'node:os';
import { join } from 'node:path';
import { trackTempRoots } from '@archon/paths/test-utils';
import type { WorkflowDeps } from './deps';
import { executeWorkflow } from './executor';
import { hydrateResumableRun } from './run-resume';
import { newNodeInvocation, startNodeExecution } from './node-execution';
import { serializeNodeStateRecord } from './node-record-serialization';
import { readRunEndUsage } from './run-end-usage';
import { readRunUsageReport } from './run-usage-read';
import type { WorkflowRun } from './schemas/workflow-run';
import type { RunUsageReport } from './schemas/run-usage-report';
import { settlingProvider } from './test-settling-provider';
import { discoverWorkflows } from './workflow-discovery';

const roots = trackTempRoots();
const originalHome = process.env.ARCHON_HOME;
afterEach(() => {
  if (originalHome === undefined) delete process.env.ARCHON_HOME;
  else process.env.ARCHON_HOME = originalHome;
});

/**
 * Runs `root` for real, each provider call spending one cent, and keeps what a reader of the
 * root run would have seen as each call began.
 */
async function runRoot(
  workflows: Record<string, string>,
  onPrompt: (prompt: string, store: InMemoryStore) => Promise<void> = async () => {}
) {
  const cwd = roots(await mkdtemp(join(tmpdir(), 'live-usage-')));
  process.env.ARCHON_HOME = join(cwd, 'home');
  const folder = join(cwd, '.archon', 'workflows');
  await mkdir(folder, { recursive: true });
  for (const [name, nodes] of Object.entries(workflows))
    await writeFile(join(folder, `${name}.yaml`), `name: ${name}\ndescription: test\n${nodes}`);
  const store = new InMemoryStore();
  const readRoot = async (): Promise<RunUsageReport> => {
    const run = [...store.runs.values()].find(row => row.workflow_name === 'root');
    if (!run) throw new Error('the root run was not created');
    return readRunUsageReport(store, run);
  };
  const seen: RunUsageReport[] = [];
  let failures = 1;
  const deps: WorkflowDeps = {
    ...makeDeps(store),
    getAgentProvider: () =>
      settlingProvider({
        ...makeDeps(store).getAgentProvider('claude'),
        async *sendQuery(prompt: string) {
          seen.push(await readRoot());
          await onPrompt(prompt, store);
          // A paid call without text fails its attempt.
          if (!(prompt.includes('FLAKY') && failures-- > 0))
            yield { type: 'agent_message_chunk' as const, text: 'done' };
          yield {
            type: 'result' as const,
            sessionId: 's',
            cost: 0.01,
            tokens: { input: 7, output: 3 },
          };
        },
      }),
  };
  const found = await discoverWorkflows(cwd, { loadDefaults: false });
  const root = found.workflows.find(({ workflow }) => workflow.name === 'root');
  if (!root) throw new Error(JSON.stringify(found.errors));
  const complete = store.completeWorkflowRun;
  let last: RunUsageReport | undefined;
  store.completeWorkflowRun = async (id, ...rest) => {
    if (store.runs.get(id)?.workflow_name === 'root') last = await readRoot();
    return complete(id, ...rest);
  };
  await executeWorkflow(deps, makePlatform(), 'test', cwd, root.workflow, 'goal');
  const cents = (report: RunUsageReport) => Math.round((report.totals.usd ?? 0) * 100);
  const byName = (name: string): WorkflowRun[] =>
    [...store.runs.values()].filter(row => row.workflow_name === name);
  return { seen, last, cents, after: await readRoot(), store, readRoot, byName, deps, cwd, root };
}

const leaf = `nodes:
  - id: first
    prompt: work
  - id: second
    prompt: work
    depends_on: [first]
`;

const attention = '    wait: { attention: "Go on?", form: approval }\n';
const gated = `nodes:\n  - id: paid\n    prompt: work\n  - id: ask\n    depends_on: [paid]\n${attention}`;
const rootOver = (child: string) => `nodes:
  - id: own
    prompt: work
  - id: next
    depends_on: [own]
    workflow: ${child}
`;

it('counts each round, branch, failed try and child once, and ends on the number last read', async () => {
  const { seen, last, cents, after } = await runRoot({
    leaf,
    middle: 'nodes:\n  - id: down\n    workflow: leaf\n',
    root: `nodes:
  - id: rounds
    loop:
      prompt: work
      until_bash: test -n "$LOOP_PREV_OUTPUT"
      max_iterations: 3
  - id: flaky
    prompt: FLAKY
    retry: { max_attempts: 1, delay_ms: 1000 }
    depends_on: [rounds]
  - id: each
    workflow: leaf
    fan_out: { items: '[1,2]', as: item, max_parallel: 1 }
    depends_on: [flaky]
  - id: sub
    workflow: middle
    depends_on: [each]
`,
  });
  // Two rounds (a plain loop records its rounds when it ends), two tries, two branches of two
  // calls, and a grandchild's two calls.
  expect(seen.map(cents)).toEqual([0, 0, 2, 3, 4, 5, 6, 7, 8, 9]);
  for (const report of seen) expect(report.coverage.usd.state).not.toBe('complete');
  expect(last?.coverage.usd.gaps).toContainEqual({ reason: 'run_not_ended' });
  expect(cents(after)).toBe(10);
  expect(last?.totals.usd).toBeCloseTo(after.totals.usd ?? NaN, 9);
  expect(last?.totals).toMatchObject({ inputTokens: 70, outputTokens: 30 });
  expect(after.totals).toMatchObject({ inputTokens: 70, outputTokens: 30 });
  expect(JSON.stringify(after)).not.toContain('run_not_ended');
});

it.each([
  ['at its own wait', 1],
  ['on a paused child', 2],
])('shows what a run paused %s has spent', async (where, spent) => {
  const { cents, after } = await runRoot({
    gated,
    root: `nodes:
  - id: own
    prompt: work
  - id: next
    depends_on: [own]
${where === 'on a paused child' ? '    workflow: gated\n' : attention}`,
  });
  expect(cents(after)).toBe(spent);
  expect(after.coverage.usd).toEqual({
    state: 'partial',
    recordedNodes: spent,
    expectedNodes: spent,
    gaps: [{ reason: 'run_not_ended' }],
  });
});

/** Cancel as every writer that ends a run nobody executes does: read its spend, then cancel. */
async function cancel(store: InMemoryStore, id: string): Promise<void> {
  const usage = (await readRunEndUsage(store, [id])).get(id);
  expect(await store.cancelWorkflowRun(id, { cancel_reason: 'operator' }, { usage })).toEqual({
    cancelled: true,
  });
}

it.each([
  ['parent first', ['root', 'gated']],
  ['child first', ['gated', 'root']],
])('a parent paused on a child keeps both when they are cancelled, %s', async (_order, names) => {
  const {
    after: live,
    store,
    byName,
    readRoot,
    cents,
  } = await runRoot({
    gated,
    root: rootOver('gated'),
  });
  for (const name of names) await cancel(store, byName(name)[0]!.id);
  const ended = await readRoot();
  expect(cents(ended)).toBe(2);
  expect(ended.totals).toEqual(live.totals);
  expect(ended.coverage.usd).toEqual({
    state: 'complete',
    recordedNodes: 2,
    expectedNodes: 2,
    gaps: [],
  });
});

it.each(['running', 'failed'] as const)(
  'a %s run whose process died before it stored a total keeps what its nodes recorded',
  async status => {
    const {
      after: live,
      store,
      byName,
      readRoot,
    } = await runRoot({
      root: gated,
    });
    const [run] = byName('root');
    const row = store.runs.get(run!.id)!;
    row.status = status;
    row.metadata = {};
    await cancel(store, row.id);
    const ended = await readRoot();
    expect(ended.totals).toEqual(live.totals);
    expect(ended.totals.usd).toBe(0.01);
    expect(ended.coverage.usd.state).toBe('complete');
  }
);

it('a cancelled parent counts its finished, running and paused children once each', async () => {
  const { store, byName, readRoot, cents } = await runRoot({
    some: `nodes:
  - id: paid
    prompt: work
  - id: which
    depends_on: [paid]
    bash: echo "$INPUTS_ITEM"
  - id: ask
    depends_on: [which]
    when: "$which.output != '1'"
${attention}`,
    root: `${rootOver('some')}    fan_out: { items: '[1,2,3]', as: item, max_parallel: all }\n`,
  });
  const [paused, interrupted] = byName('some').filter(run => run.status === 'paused');
  expect(
    byName('some')
      .map(run => run.status)
      .sort()
  ).toEqual(['completed', 'paused', 'paused']);
  // Its process died while an agent worked.
  store.runs.get(interrupted!.id)!.status = 'running';
  store.events.push(
    serializeNodeStateRecord(
      startNodeExecution({
        runId: interrupted!.id,
        path: 'late',
        node: { id: 'late', kind: 'agent', source: { kind: 'inline', prompt: 'work' } },
        invocation: newNodeInvocation(),
        provider: 'claude',
      })
    )
  );
  const live = await readRoot();
  await cancel(store, byName('root')[0]!.id);
  for (const child of [interrupted, paused]) await cancel(store, child!.id);
  const ended = await readRoot();
  expect(cents(ended)).toBe(4);
  expect(ended.totals).toEqual(live.totals);
  expect(ended.coverage.usd).toMatchObject({
    state: 'partial',
    gaps: [{ runId: interrupted!.id, path: 'late', reason: 'unfinished_execution' }],
  });
});

it('counts a grandchild once when its ended fan-out parent is driven again', async () => {
  const { store, byName, readRoot, cents, deps, cwd, root } = await runRoot({
    gated,
    middle: 'nodes:\n  - id: down\n    workflow: gated\n',
    root: `${rootOver('middle')}    fan_out: { items: '["a"]', as: item, max_parallel: 1 }\n`,
  });
  const middle = byName('middle')[0]!.id;
  const usage = (await readRunEndUsage(store, [middle])).get(middle);
  await store.cancelFanOutRun(middle, 'fan_out_orphan', { usage });
  await cancel(store, byName('gated')[0]!.id);
  // As a crash leaves it: only a recovery, not a continued pause, drives an ended child again.
  const rootId = byName('root')[0]!.id;
  store.runs.get(rootId)!.status = 'failed';
  store.events = store.events.filter(
    row => row.workflow_run_id !== rootId || row.event_type !== 'node_suspended'
  );
  const resumed = await hydrateResumableRun(deps, byName('root')[0]!);
  await executeWorkflow(deps, makePlatform(), 'test', cwd, root.workflow, 'goal', undefined, {
    ...resumed,
  });
  expect(store.events).toContainEqual(
    expect.objectContaining({ workflow_run_id: middle, event_type: 'workflow_resumed' })
  );
  expect(store.runs.get(middle)?.metadata.total_cost_usd).toBe(0.01);
  expect(cents(await readRoot())).toBe(2);
});

it('an unreadable history ends the run with an unknown total, not the one it had stored', async () => {
  const { store, byName, readRoot } = await runRoot({ root: gated });
  const listed = store.listUsageHistories;
  store.listUsageHistories = async () => {
    throw new Error('disk gone');
  };
  await cancel(store, byName('root')[0]!.id);
  store.listUsageHistories = listed;
  const ended = await readRoot();
  expect(ended.totals).toEqual({ usd: null, inputTokens: null, outputTokens: null });
  expect(ended.coverage.usd).toMatchObject({
    state: 'unknown',
    gaps: [{ reason: 'total_unavailable' }],
  });
});

it('a run stopped by its own process counts a child that had paused and left it', async () => {
  const { store, byName, after, cents } = await runRoot(
    {
      gated,
      root: `${rootOver('gated')}  - id: beside\n    prompt: STOP\n    depends_on: [own]\n`,
    },
    async (prompt, store) => {
      if (!prompt.includes('STOP')) return;
      while (![...store.runs.values()].some(run => run.status === 'paused'))
        await new Promise(resolve => setTimeout(resolve, 5));
      // The real stores record who claims a run; this process executes both.
      for (const run of store.runs.values())
        run.metadata.execution_owner = { host: hostname(), pid: process.pid };
      const root = [...store.runs.values()].find(run => run.workflow_name === 'root');
      await store.requestRunStop(root!.id, { at: new Date().toISOString(), by: null });
    }
  );
  expect([...byName('root'), ...byName('gated')].map(run => run.status)).toEqual([
    'cancelled',
    'cancelled',
  ]);
  expect(store.runs.get(byName('gated')[0]!.id)?.metadata.total_cost_usd).toBe(0.01);
  // The call the stop interrupted never reported what it cost, and the report says so.
  expect(cents(after)).toBe(2);
  expect(after.coverage.usd.gaps).toEqual([{ path: 'beside', reason: 'not_reported' }]);
});

it.each(['root', 'child'] as const)(
  'a resumed %s that failed without a new total ends with what its rows recorded since',
  async where => {
    const steps = `nodes:
  - id: before
    prompt: work
  - id: flaky
    depends_on: [before]
    bash: test -e "$ARTIFACTS_DIR/../resumed" || { touch "$ARTIFACTS_DIR/../resumed"; exit 1; }
  - id: since
    depends_on: [flaky]
    prompt: work
`;
    const { store, byName, readRoot, cents, deps, cwd, root } = await runRoot(
      where === 'root' ? { root: steps } : { steps, root: rootOver('steps') }
    );
    const name = where === 'root' ? 'root' : 'steps';
    const { id, metadata } = byName(name)[0]!;
    const first = metadata.total_cost_usd;
    expect(first).toBe(0.01);
    const resumed = await hydrateResumableRun(deps, byName('root')[0]!);
    await executeWorkflow(deps, makePlatform(), 'test', cwd, root.workflow, 'goal', undefined, {
      ...resumed,
    });
    expect(store.runs.get(id)?.metadata.total_cost_usd).toBe(0.02);
    // As if a signal ended the process before it stored the second total and settled its node.
    const row = store.runs.get(id)!;
    row.status = 'failed';
    row.metadata = {
      ...row.metadata,
      total_cost_usd: first,
      total_tokens_in: 7,
      total_tokens_out: 3,
    };
    if (where === 'child') {
      const parent = store.runs.get(byName('root')[0]!.id)!;
      parent.status = 'running';
      parent.metadata = { total_cost_usd: 0.02 };
      store.events = store.events.filter(
        event =>
          event.workflow_run_id !== parent.id ||
          event.step_name !== 'next' ||
          event.event_type === 'node_started'
      );
      await cancel(store, parent.id);
    }
    await cancel(store, id);
    const ended = await readRoot();
    expect(cents(ended)).toBe(where === 'root' ? 2 : 3);
    expect(store.runs.get(id)?.metadata.total_tokens_in).toBe(14);
    expect(ended.coverage.usd.state).toBe('complete');
  }
);
