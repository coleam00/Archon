// @archon-test-isolated
import { makeDeps, makePlatform } from './child-runs/test-utils';
import { InMemoryStore } from './child-runs/test-store';
import { afterEach, expect, it } from 'bun:test';
import { mkdir, mkdtemp, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { trackTempRoots } from '@archon/paths/test-utils';
import type { WorkflowDeps } from './deps';
import { executeWorkflow } from './executor';
import { readRunUsageReport } from './run-usage-read';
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
async function runRoot(workflows: Record<string, string>) {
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
  return { seen, last, cents, after: await readRoot() };
}

const leaf = `nodes:
  - id: first
    prompt: work
  - id: second
    prompt: work
    depends_on: [first]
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
  const wait = '    wait: { attention: "Go on?", form: approval }\n';
  const { cents, after } = await runRoot({
    gated: `nodes:\n  - id: paid\n    prompt: work\n  - id: ask\n    depends_on: [paid]\n${wait}`,
    root: `nodes:
  - id: own
    prompt: work
  - id: next
    depends_on: [own]
${where === 'on a paused child' ? '    workflow: gated\n' : wait}`,
  });
  expect(cents(after)).toBe(spent);
  expect(after.coverage.usd).toEqual({
    state: 'partial',
    recordedNodes: spent,
    expectedNodes: spent,
    gaps: [{ reason: 'run_not_ended' }],
  });
});
