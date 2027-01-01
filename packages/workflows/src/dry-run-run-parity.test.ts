// @archon-test-isolated
/** The same workflow through the real executor and through the dry run, compared. */
import { describe, expect, test } from 'bun:test';
import { execFileSync } from 'node:child_process';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import {
  createMockDeps,
  createMockStore,
  dagOptions,
  makeWorkflowRun,
  ready,
} from './dag/test-utils';
import { executeDagWorkflow } from './dag-executor';
import { dryRunWorkflow, useDryRunFiles } from './dry-run-test-utils';
import { isExecNode, type WorkflowDefinition } from './schemas';
import { makeTestWorkflow } from './test-utils';

const { temporaryDirectory } = useDryRunFiles();

/** How step `step` ended, and how often its marker says its code ran. */
interface Ending {
  state: string;
  error?: string;
  output?: string;
  ran: number;
}

function checkout(): string {
  const cwd = temporaryDirectory();
  const git = (...args: string[]) => execFileSync('git', ['-C', cwd, ...args]);
  git('init', '-q');
  writeFileSync(join(cwd, 'tracked.txt'), 'before');
  // The run keeps its own files here; the marker is the test's.
  writeFileSync(join(cwd, '.gitignore'), 'ran\nartifacts\nstate\nlogs\n');
  git('add', '-A');
  git('-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-qm', 'init');
  return cwd;
}

const timesRan = (cwd: string): number =>
  existsSync(join(cwd, 'ran')) ? readFileSync(join(cwd, 'ran'), 'utf8').length : 0;

/** The schema's shortest delay is a second, and only the run waits it out. */
function withoutDelay(workflow: WorkflowDefinition): WorkflowDefinition {
  const nodes = workflow.nodes.map(node =>
    isExecNode(node) && node.retry ? { ...node, retry: { ...node.retry, delay_ms: 1 } } : node
  );
  return { ...workflow, nodes };
}

async function inRun(workflow: WorkflowDefinition, cwd: string): Promise<Ending> {
  const store = createMockStore();
  await executeDagWorkflow(
    dagOptions({
      deps: createMockDeps(store),
      cwd,
      workflow: ready(withoutDelay(workflow)),
      workflowRun: makeWorkflowRun('parity'),
    })
  );
  const last = store.createWorkflowEvent.mock.calls
    .map(([event]) => event)
    .filter(
      event => event.step_name === 'step' && /^node_(completed|failed)$/.test(event.event_type)
    )
    .at(-1);
  const failed = last?.event_type === 'node_failed';
  return {
    state: failed ? 'failed' : 'completed',
    ...(failed ? { error: String(last.data?.error) } : { output: String(last?.data?.node_output) }),
    ran: timesRan(cwd),
  };
}

async function inDryRun(workflow: WorkflowDefinition, cwd: string) {
  const result = await dryRunWorkflow({ workflow, cwd, execCode: true });
  const entry = result.trace.filter(({ nodeId }) => nodeId === 'step').at(-1);
  const failed = entry?.state === 'failed';
  const ending: Ending = {
    state: failed ? 'failed' : 'completed',
    ...(failed ? { error: entry.reason } : { output: String(entry?.output) }),
    ran: timesRan(cwd),
  };
  return { ending, entry };
}

async function both(step: Record<string, unknown>) {
  const workflow = makeTestWorkflow({ name: 'parity', nodes: [{ id: 'step', ...step }] as never });
  const runCheckout = checkout();
  const cwd = checkout();
  const run = await inRun(workflow, runCheckout);
  return { run, ...(await inDryRun(workflow, cwd)), cwd };
}

const retry = { max_attempts: 1, on_error: 'all' };

describe('a step ends in a dry run as it does in a run', () => {
  test('a step that works on its second attempt completes', async () => {
    const bash = 'printf x >> ran; test "$(cat ran)" = xx && echo done';
    const { run, ending, entry } = await both({ bash, retry });
    expect(run).toEqual({ state: 'completed', output: 'done', ran: 2 });
    expect(ending).toEqual(run);
    expect(entry?.attempts).toBe(2);
  });

  test('a step that fails all its attempts reports the last failure', async () => {
    const bash = 'printf x >> ran; echo "failure $(cat ran)" >&2; exit 3';
    const { run, ending, entry } = await both({ bash, retry });
    expect(run).toMatchObject({ state: 'failed', ran: 2 });
    expect(run.error).toEndWith('failure xx');
    expect(ending).toEqual(run);
    expect(entry?.attempts).toBe(2);
  });

  test.each([
    ['a new file', 'touch stray.txt', 'stray.txt'],
    ['a tracked file', 'printf after > tracked.txt', 'tracked.txt'],
  ])('a guarded step that changes %s fails, and is not retried', async (_what, change, path) => {
    const bash = `printf x >> ran; ${change}`;
    const { run, ending, cwd } = await both({ bash, retry, mutates_checkout: false });
    expect(run).toMatchObject({ state: 'failed', ran: 1 });
    expect(run.error).toStartWith(
      `The checkout changed while node \`step\` ran: \`${path}\`. The node declared \`mutates_checkout: false\`.`
    );
    expect(ending).toEqual(run);
    // The checkout is the operator's: nothing is moved out of it.
    expect(existsSync(join(cwd, path))).toBe(true);
  });

  test('a guarded step that changes nothing completes in a checkout that was already dirty', async () => {
    const workflow = makeTestWorkflow({
      name: 'parity',
      nodes: [{ id: 'step', bash: 'echo read', mutates_checkout: false }],
    });
    const cwd = checkout();
    writeFileSync(join(cwd, 'tracked.txt'), 'dirty');
    writeFileSync(join(cwd, 'untracked.txt'), 'dirty');
    expect((await inDryRun(workflow, cwd)).ending).toMatchObject({
      state: 'completed',
      output: 'read',
    });
  });

  test.each([
    [
      'an output that breaks its output_format',
      { bash: 'printf x >> ran; echo no-json', output_format: { type: 'object' } },
      1,
    ],
    ['a named script that does not exist', { script: 'no-such-script', runtime: 'bun' }, 0],
  ])('%s is not retried', async (_what, step, ran) => {
    const { run, ending, entry } = await both({ ...step, retry });
    expect(run).toMatchObject({ state: 'failed', ran });
    expect(ending).toEqual(run);
    expect(entry?.attempts).toBe(1);
  });
});

describe('a loop ends in a dry run as it does in a run', () => {
  const posixOnly = process.platform === 'win32' ? [] : undefined;
  test.each([
    ['passes in a later round', { until_bash: 'test "$(cat ran)" = xx' }, 'completed', 2],
    ['never passes', { until_bash: 'exit 7' }, 'failed', 3],
    [
      'never passes under on_exhausted: complete',
      { until_bash: 'exit 7', on_exhausted: 'complete' },
      'completed',
      3,
    ],
    ...(posixOnly ?? [
      ['is killed', { until_bash: 'echo probing; kill -KILL $$' }, 'failed', 1] as const,
      ['times out', { until_bash: 'while :; do :; done' }, 'failed', 1] as const,
      [
        'catches the timeout signal and exits 3',
        { until_bash: "trap 'exit 3' TERM; while :; do :; done" },
        'failed',
        3,
      ] as const,
    ]),
  ] as const)('when its check %s', async (_what, control, state, rounds) => {
    const { run, ending } = await both({
      timeout: 300,
      loop_group: {
        max_iterations: 3,
        ...control,
        nodes: [{ id: 'body', bash: 'printf x >> ran; cat ran' }],
      },
    });
    expect(run).toMatchObject({ state, ran: rounds });
    const { error, ...ended } = run;
    expect(ending).toMatchObject(ended);
    // Out of rounds, the dry run also says how the last check exited.
    if (error !== undefined) expect(ending.error).toStartWith(error);
  });

  test('reports a failing loop-group body before a slower failing sibling in both run and dry run', async () => {
    const workflow = makeTestWorkflow({
      name: 'parity-first-failed-loop-peer',
      nodes: [
        // Waits for the marker `mark` leaves once `work` has failed, or gives up.
        {
          id: 'slow',
          bash: 'while ! [ -e failed ] && [ $SECONDS -lt 10 ]; do sleep 0.05; done; exit 1',
        },
        {
          id: 'rounds',
          loop_group: {
            max_iterations: 1,
            until_bash: 'true',
            nodes: [
              { id: 'work', bash: 'exit 1' },
              {
                id: 'mark',
                depends_on: ['work'],
                trigger_rule: 'all_done',
                bash: 'touch failed',
              },
            ],
          },
        },
        {
          id: 'step',
          depends_on: ['slow', 'rounds'],
          trigger_rule: 'all_done',
          runtime: 'bun',
          script:
            "import { outcomes } from 'archon:script';\nconsole.log(outcomes().first_failed_node);",
        },
      ],
    });
    const run = await inRun(workflow, checkout());
    const { ending } = await inDryRun(workflow, checkout());
    expect(run).toMatchObject({ state: 'completed', output: 'rounds.work' });
    expect(ending).toEqual(run);
  });
});
