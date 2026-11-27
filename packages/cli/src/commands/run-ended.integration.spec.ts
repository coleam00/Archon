// @archon-test-isolated
/**
 * A run's end starts the stage a run-ended binding names and admits the work its slot
 * held back, with no other command: real SQLite, every run in its own CLI process.
 */
import { afterEach, describe, expect, test } from 'bun:test';
import { Database } from 'bun:sqlite';
import {
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, join, resolve, sep } from 'node:path';
import { removeTempTree } from '@archon/paths/test-utils';
import { itemReadSchema } from '@archon/workflows/item-read';
import { packGraphSchema } from '@archon/workflows/pack-graph';

const CLI_PATH = resolve(import.meta.dir, '..', 'cli.ts');
const HOST = 'factory-host';
const DEADLINE_MS = 30_000;
const tempRoots: string[] = [];

afterEach(async () => {
  for (const root of tempRoots.splice(0)) await removeTempTree(root);
});

interface Fixture {
  root: string;
  projectRoot: string;
  archonHome: string;
  cli: (args: string[], env?: Record<string, string>) => Promise<string>;
  /** Run the CLI and return its exit code and output, whether or not it succeeded. */
  attempt: (args: string[]) => Promise<{ exitCode: number; stdout: string; stderr: string }>;
  /** Start the CLI without waiting for it; the caller awaits `exited`. */
  start: (args: string[]) => { exited: Promise<number> };
  rows: <T>(sql: string) => T[];
  /**
   * Write a fire-only trigger config and return its path: outside the triggers directory
   * by default, so it names no host this install serves; inside it with `installed`.
   */
  fireConfig: (
    name: string,
    workflowName: string,
    resource: string,
    capacity?: number,
    hostId?: string,
    installed?: boolean
  ) => string;
  /**
   * Write a run-ended binding where the ending process reads it; by default it starts
   * `stage-b` in the project.
   */
  bind: (
    name: string,
    file: Record<string, unknown>,
    launch?: { workflowName?: string; cwd?: string },
    /** More binding fields, such as `limit` or `grants`. */
    binding?: Record<string, unknown>
  ) => void;
}

// Stage A returns a named outcome and a plan derived from its input, so B's `plan` (read
// from the result) differs from A's `plan` input; no node fires anything.
const STAGE_A = `name: stage-a
description: Plan an item.
mutates_checkout: false
inputs:
  plan: { required: true }
  issue: { required: true }
returns: { node: decide, outcome: outcome }
nodes:
  - id: decide
    bash: |
      printf '{"outcome": "planned", "plan": "planned: %s"}' "$INPUTS_PLAN"
    output_format:
      type: object
      properties:
        outcome: { type: string, enum: [planned, blocked] }
        plan: { type: string }
      required: [outcome, plan]
`;

const STAGE_B = `name: stage-b
description: Build what stage A planned.
mutates_checkout: false
inputs:
  plan: { required: true }
  issue: { required: true }
nodes:
  - id: build
    bash: echo "building $INPUTS_PLAN"
`;

// Leaves two asks on its item and a summary of where it got to.
const ASK_PLAN = `name: ask-plan
description: Plan an item, asking what it cannot decide.
mutates_checkout: false
inputs:
  issue: { required: true }
returns: { node: decide, asks: asks }
nodes:
  - id: decide
    bash: |
      echo '${JSON.stringify({
        summary: 'half planned',
        asks: ['Keep the flag?', 'Rename it?'].map(question => ({
          question,
          context: 'The issue reads two ways.',
          options: [
            { id: 'keep', does: 'Keep it.', cost: 'More to maintain.' },
            { id: 'drop', does: 'Drop it.', cost: 'Configs break.' },
          ],
          recommendation: { option: 'keep', why: 'Nothing needs it gone.' },
          artifacts: [],
        })),
      })}'
    output_format:
      type: object
      properties:
        summary: { type: string }
      required: [summary]
`;

const BUILD_ANSWERS = `name: build-answers
description: Build with the answers the plan asked for.
mutates_checkout: false
inputs:
  decisions: { required: true }
  issue: { required: true }
  progress: { required: true }
nodes:
  - id: build
    bash: echo "building"
`;

// Holds a slot of resource 'pool' until the test writes \`release\`.
const HELD = `name: held
description: Hold the pool slot until released.
resource: pool
mutates_checkout: false
nodes:
  - id: hold
    bash: touch held-started; while [ ! -f release ]; do sleep 0.1; done
`;

const QUICK = `name: quick
description: Take a pool slot briefly.
resource: pool
mutates_checkout: false
nodes:
  - id: work
    bash: echo ran >> quick-ran
`;

const POOL = `name: pool-work
description: Hold one slot of a capacity-2 resource for a second.
mutates_checkout: false
nodes:
  - id: hold
    bash: sleep 1
`;

async function makeFixture(label: string): Promise<Fixture> {
  const root = realpathSync(mkdtempSync(join(tmpdir(), `archon-run-ended-${label}-`)));
  tempRoots.push(root);
  const projectRoot = join(root, 'project');
  const archonHome = join(root, 'home');
  const workflows = join(projectRoot, '.archon', 'workflows');
  mkdirSync(workflows, { recursive: true });
  writeFileSync(join(workflows, 'stage-a.yaml'), STAGE_A);
  writeFileSync(join(workflows, 'stage-b.yaml'), STAGE_B);
  writeFileSync(join(workflows, 'pool-work.yaml'), POOL);
  writeFileSync(join(workflows, 'held.yaml'), HELD);
  writeFileSync(join(workflows, 'quick.yaml'), QUICK);
  writeFileSync(join(workflows, 'ask-plan.yaml'), ASK_PLAN);
  writeFileSync(join(workflows, 'build-answers.yaml'), BUILD_ANSWERS);
  expect(await Bun.spawn(['git', 'init', '-q'], { cwd: projectRoot }).exited).toBe(0);

  const spawnCli = (args: string[], env: Record<string, string> = {}) =>
    Bun.spawn([process.execPath, CLI_PATH, ...args], {
      cwd: projectRoot,
      env: {
        ...process.env,
        WORKFLOW_ID: '',
        ARCHON_NODE_EXECUTION: '',
        ARCHON_TRIGGER_HOST: '',
        DATABASE_URL: '',
        // A shell inside an Archon run exports its own provider and webhook sources.
        DEFAULT_AI_ASSISTANT: '',
        ARCHON_WEBHOOK_SOURCES: '',
        ARCHON_HOME: archonHome,
        GITHUB_TOKEN: '',
        GH_TOKEN: '',
        GITHUB_APP_ID: '',
        ...env,
      },
      stdin: 'ignore',
      stdout: 'pipe',
      stderr: 'pipe',
    });
  const attempt = async (
    args: string[],
    env: Record<string, string> = {}
  ): Promise<{ exitCode: number; stdout: string; stderr: string }> => {
    const child = spawnCli(args, env);
    const [exitCode, stdout, stderr] = await Promise.all([
      child.exited,
      new Response(child.stdout).text(),
      new Response(child.stderr).text(),
    ]);
    return { exitCode, stdout, stderr };
  };
  const cli = async (args: string[], env: Record<string, string> = {}): Promise<string> => {
    const { exitCode, stdout, stderr } = await attempt(args, env);
    if (exitCode !== 0)
      throw new Error(`archon ${args.join(' ')} failed (${String(exitCode)}): ${stderr || stdout}`);
    return stdout;
  };
  const databasePath = join(archonHome, 'archon.db');
  const rows = <T>(sql: string): T[] => {
    if (!existsSync(databasePath)) return [];
    const database = new Database(databasePath, { readonly: true });
    try {
      database.run('PRAGMA busy_timeout = 5000');
      return database.query<T, []>(sql).all();
    } finally {
      database.close();
    }
  };
  // The first database command creates the scratch schema and the CLI's own user.
  const { runAsUserId: userId } = JSON.parse(await cli(['trigger', 'whoami'])) as {
    runAsUserId: string;
  };
  const binding = (
    bindingId: string,
    workflowName: string,
    resource: string,
    capacity?: number,
    hostId = HOST
  ) => ({
    bindingId,
    bindingRevision: null,
    hostId,
    runAsUserId: userId,
    resource,
    ...(capacity === undefined ? {} : { capacity }),
    overlap: 'queue',
    launch: { cwd: projectRoot, workflowName, inputs: {}, isolation: { kind: 'in-place' } },
  });
  return {
    root,
    projectRoot,
    archonHome,
    cli,
    attempt,
    start: args => {
      const child = spawnCli(args);
      return { exited: child.exited };
    },
    rows,
    fireConfig: (name, workflowName, resource, capacity, hostId, installed = false) => {
      const directory = installed ? join(archonHome, 'triggers') : root;
      mkdirSync(directory, { recursive: true });
      const path = join(directory, `${name}.json`);
      writeFileSync(
        path,
        JSON.stringify({
          version: 1,
          sourceInstanceId: name,
          binding: binding(name, workflowName, resource, capacity, hostId),
        })
      );
      return path;
    },
    bind: (name, on, launch = {}, extra = {}) => {
      mkdirSync(join(archonHome, 'triggers'), { recursive: true });
      const base = binding(name, 'stage-b', 'stage-b');
      writeFileSync(
        join(archonHome, 'triggers', `${name}.json`),
        JSON.stringify({
          version: 1,
          sourceInstanceId: name,
          binding: { ...base, ...extra, launch: { ...base.launch, ...launch } },
          on,
        })
      );
    },
  };
}

async function waitFor<T>(read: () => T | undefined, label: string): Promise<T> {
  const deadline = Date.now() + DEADLINE_MS;
  while (Date.now() < deadline) {
    const value = read();
    if (value !== undefined) return value;
    await Bun.sleep(50);
  }
  throw new Error(`Timed out waiting for ${label}`);
}

interface RunRow {
  id: string;
  workflow_name: string;
  status: string;
  metadata: string;
}

// The order `workflow runs --item` reads: start time, then the order the rows were written.
const RUNS_SQL =
  'SELECT id, workflow_name, status, metadata FROM remote_agent_workflow_runs ORDER BY started_at, rowid';

function completedRuns(fixture: Fixture, count: number): RunRow[] | undefined {
  const runs = fixture.rows<RunRow>(RUNS_SQL);
  return runs.length === count && runs.every(run => run.status === 'completed') ? runs : undefined;
}

const RUN_ENDED = {
  runEnded: {
    workflowName: 'stage-a',
    outcome: 'planned',
    inputs: { plan: { result: '/plan' }, issue: { input: 'issue' } },
  },
};

describe('a run-ended binding', () => {
  test('starts the bound stage on the same item with the ended run result, each time it ends', async () => {
    const fixture = await makeFixture('chain');
    fixture.bind('build-after-plan', RUN_ENDED);
    const listed = JSON.parse(await fixture.cli(['trigger', 'check'])) as {
      runEnded: { file: string; problems: string[] }[];
    };
    expect(listed.runEnded).toMatchObject([{ problems: [] }]);

    const fireA = fixture.fireConfig('plan', 'stage-a', 'stage-a');
    const startA = async (plan: string): Promise<void> => {
      const inputs = join(fixture.root, `inputs-${plan}.json`);
      writeFileSync(inputs, JSON.stringify({ plan, issue: 'Fix the login page' }));
      await fixture.cli([
        'trigger',
        'fire',
        '--binding',
        fireA,
        '--item',
        'issue-1',
        '--inputs',
        inputs,
      ]);
    };
    // Nothing but the end of each A starts its B.
    await startA('first plan');
    await waitFor(() => completedRuns(fixture, 2), 'A and the B its end started');
    await startA('second plan');
    const runs = await waitFor(() => completedRuns(fixture, 4), 'the second A and its B');

    expect(runs.map(run => run.workflow_name)).toEqual([
      'stage-a',
      'stage-b',
      'stage-a',
      'stage-b',
    ]);
    const inputsOf = (run: RunRow | undefined) =>
      (JSON.parse(run?.metadata ?? '{}') as { inputs?: Record<string, string> }).inputs;
    expect(inputsOf(runs[1])).toEqual({ plan: 'planned: first plan', issue: 'Fix the login page' });
    expect(inputsOf(runs[3])).toEqual({
      plan: 'planned: second plan',
      issue: 'Fix the login page',
    });

    const read = itemReadSchema.parse(
      JSON.parse(await fixture.cli(['workflow', 'runs', '--item', 'issue-1', '--json']))
    );
    expect(read.runs.map(run => run.id)).toEqual(runs.map(run => run.id));
    expect(read.runs.map(run => run.cause)).toEqual([
      { kind: 'receipt', receiptId: expect.any(String), sourceInstanceId: 'plan' },
      { kind: 'run_ended', runId: runs[0]?.id, sourceInstanceId: 'build-after-plan' },
      { kind: 'receipt', receiptId: expect.any(String), sourceInstanceId: 'plan' },
      { kind: 'run_ended', runId: runs[2]?.id, sourceInstanceId: 'build-after-plan' },
    ]);
    expect(read.runs.map(run => run.outcome)).toEqual(['planned', null, 'planned', null]);
    expect(await fixture.cli(['workflow', 'runs', '--item', 'issue-1'])).toContain(
      `after run ${runs[2]?.id.slice(0, 8)} ended`
    );
  }, 90_000);

  test('a pack declares it, `pack bindings` writes it inactive, and once copied into the triggers directory the end of a run starts it', async () => {
    const fixture = await makeFixture('pack');
    const pack = join(fixture.projectRoot, '.archon', 'workflows', 'chain');
    for (const [name, body] of [
      ['chain-plan', STAGE_A.replace('name: stage-a', 'name: chain-plan')],
      ['chain-build', STAGE_B.replace('name: stage-b', 'name: chain-build')],
    ] as const) {
      mkdirSync(join(pack, name), { recursive: true });
      writeFileSync(join(pack, name, `${name}.yaml`), body);
    }
    mkdirSync(join(pack, '.pack'), { recursive: true });
    writeFileSync(
      join(pack, '.pack', 'pack.yaml'),
      `inputs:
  greeting: { default: hi, description: How the pack greets. }
  farewell: { default: bye }
bindings:
  build:
    workflow: chain-build
    resource: build
    overlap: queue
    isolation: { kind: in-place }
    run_ended: { workflow: chain-plan, outcome: planned }
    inputs:
      plan: { result: /plan }
      issue: { input: issue }
`
    );
    const { runAsUserId } = JSON.parse(await fixture.cli(['trigger', 'whoami'])) as {
      runAsUserId: string;
    };
    await fixture.cli([
      'pack',
      'bindings',
      'chain',
      '--repo',
      'github.com/acme/widgets',
      '--host',
      HOST,
      '--run-as',
      runAsUserId,
      '--cwd',
      fixture.projectRoot,
      '--out',
      join(fixture.root, 'bindings'),
      '--json',
    ]);
    const written = JSON.parse(await fixture.cli(['trigger', 'check'])) as { runEnded: unknown[] };
    expect(written.runEnded).toEqual([]);
    const graph = async () =>
      packGraphSchema.parse(JSON.parse(await fixture.cli(['pack', 'graph', 'chain', '--json'])));
    // The project sets one of the pack's two settings.
    mkdirSync(join(fixture.projectRoot, '.archon', 'packs'), { recursive: true });
    writeFileSync(
      join(fixture.projectRoot, '.archon', 'packs', 'chain.yaml'),
      'settings:\n  greeting: hello\n'
    );
    const declared = await graph();
    expect(declared.stages.map(stage => stage.name).sort()).toEqual(['chain-build', 'chain-plan']);
    expect(
      declared.settings.map(({ name, default: fallback, value }) => [name, fallback, value])
    ).toEqual([
      ['greeting', 'hi', 'hello'],
      ['farewell', 'bye', null],
    ]);
    expect(declared.settingsFile).toEqual({
      path: join('.archon', 'packs', 'chain.yaml'),
      problems: [],
    });
    expect(declared.arrows).toEqual([
      {
        from: { stage: 'chain-plan', outcome: 'planned' },
        to: 'chain-build',
        linked: null,
        active: false,
        declared: { binding: 'build', problems: [] },
        installed: null,
      },
    ]);
    mkdirSync(join(fixture.archonHome, 'triggers'), { recursive: true });
    for (const file of readdirSync(join(fixture.root, 'bindings')))
      copyFileSync(
        join(fixture.root, 'bindings', file),
        join(fixture.archonHome, 'triggers', file)
      );
    const listed = JSON.parse(await fixture.cli(['trigger', 'check'])) as {
      runEnded: { workflowName: string; problems: string[] }[];
    };
    expect(listed.runEnded).toMatchObject([{ workflowName: 'chain-build', problems: [] }]);
    // The registered binding's resource is listed with the stage it starts; nothing runs yet.
    expect((await graph()).capacity.map(slot => [slot.stages, slot.held, slot.limit])).toEqual([
      [['chain-build'], 0, null],
    ]);
    const [arrow] = (await graph()).arrows;
    expect(arrow).toMatchObject({ active: true, declared: { binding: 'build', problems: [] } });
    if (!arrow?.active) throw new Error('the copied file did not activate the arrow');
    const arrowId = arrow.installed.sourceInstanceId;

    await fixture.cli([
      'workflow',
      'run',
      'chain-plan',
      '--no-worktree',
      '--item',
      'issue-1',
      '--input',
      'plan=p1',
      '--input',
      'issue=i1',
    ]);
    const runs = await waitFor(
      () => completedRuns(fixture, 2),
      'the plan and the build its end started'
    );
    expect(runs.map(run => run.workflow_name)).toEqual(['chain-plan', 'chain-build']);
    expect(JSON.parse(runs[1]?.metadata ?? '{}')).toMatchObject({
      inputs: { plan: 'planned: p1', issue: 'i1' },
    });
    const read = itemReadSchema.parse(
      JSON.parse(await fixture.cli(['workflow', 'runs', '--item', 'issue-1', '--json']))
    );
    // The item's path: the build was started by the plan's end, through the graph's arrow.
    expect(read.runs[1]?.cause).toEqual({
      kind: 'run_ended',
      runId: runs[0]?.id,
      sourceInstanceId: arrowId,
    });
    // The build's start recorded its slot's capacity, and the ended run holds it no longer.
    expect((await graph()).capacity.map(slot => [slot.held, slot.limit])).toEqual([[0, 1]]);
  }, 90_000);

  test('a linked binding starts the stage on the order each time a member ends, naming the member', async () => {
    const fixture = await makeFixture('order');
    fixture.bind('build-order', {
      runEnded: {
        workflowName: 'stage-a',
        outcome: 'planned',
        linked: { kind: 'part_of', holder: 'to' },
        inputs: { plan: { result: '/plan' }, issue: { item: 'key' } },
      },
    });
    // A link names items of a registered project, and the first run registers it.
    await fixture.cli([
      'workflow',
      'run',
      'stage-b',
      '--no-worktree',
      '--input',
      'plan=p',
      '--input',
      'issue=i',
    ]);
    for (const member of ['m1', 'm2'])
      await fixture.cli([
        'workflow',
        'link',
        '--item',
        member,
        '--kind',
        'part_of',
        '--to',
        'order-1',
      ]);
    const plan = async (member: string, count: number): Promise<RunRow[]> => {
      await fixture.cli([
        'workflow',
        'run',
        'stage-a',
        '--no-worktree',
        '--item',
        member,
        '--input',
        `plan=${member}`,
        '--input',
        'issue=i1',
      ]);
      return waitFor(() => completedRuns(fixture, count), `${member} and the start its end caused`);
    };
    await plan('m1', 3);
    const runs = await plan('m2', 5);
    expect(runs.map(run => run.workflow_name)).toEqual([
      'stage-b',
      'stage-a',
      'stage-b',
      'stage-a',
      'stage-b',
    ]);

    const order = itemReadSchema.parse(
      JSON.parse(await fixture.cli(['workflow', 'runs', '--item', 'order-1', '--json']))
    );
    expect(order.runs.map(run => [run.id, run.cause])).toEqual([
      [runs[2]?.id, { kind: 'run_ended', runId: runs[1]?.id, sourceInstanceId: 'build-order' }],
      [runs[4]?.id, { kind: 'run_ended', runId: runs[3]?.id, sourceInstanceId: 'build-order' }],
    ]);
    const inputsOf = (run: RunRow | undefined) =>
      (JSON.parse(run?.metadata ?? '{}') as { inputs?: Record<string, string> }).inputs;
    expect(inputsOf(runs[2])).toEqual({ plan: 'planned: m1', issue: 'm1' });
    expect(inputsOf(runs[4])).toEqual({ plan: 'planned: m2', issue: 'm2' });
  }, 90_000);

  test('a hand run with no trigger host starts the stage its end caused, with no other command', async () => {
    const fixture = await makeFixture('hand');
    fixture.bind('build-after-plan', RUN_ENDED);
    await fixture.cli([
      'workflow',
      'run',
      'stage-a',
      '--no-worktree',
      '--item',
      'issue-1',
      '--input',
      'plan=p1',
      '--input',
      'issue=i1',
    ]);
    const runs = await waitFor(() => completedRuns(fixture, 2), 'A and the B its end started');
    expect(runs.map(run => run.workflow_name)).toEqual(['stage-a', 'stage-b']);
  }, 90_000);

  test('the end of a step that starts only an observing stage stops its item; one that starts a step does not', async () => {
    const fixture = await makeFixture('observer-only');
    writeFileSync(
      join(fixture.projectRoot, '.archon', 'workflows', 'shadow-b.yaml'),
      STAGE_B.replace('name: stage-b', 'name: shadow-b\nobserves: true')
    );
    fixture.bind('shadow-after-plan', RUN_ENDED, { workflowName: 'shadow-b' });
    const stopped = async () =>
      (
        JSON.parse(await fixture.cli(['workflow', 'attention', '--json'])) as {
          items: { kind: string; item?: { key: string }; stoppedIn?: { workflow: string } }[];
        }
      ).items
        .filter(item => item.kind === 'stopped')
        .map(item => [item.item?.key ?? '', item.stoppedIn?.workflow ?? ''])
        // Attention orders ties by ref, which holds a random run id; the item key does not.
        .sort(([a], [b]) => a.localeCompare(b));
    const runA = (issue: string) =>
      fixture.cli([
        ...['workflow', 'run', 'stage-a', '--no-worktree', '--item', issue],
        ...['--input', 'plan=p1', '--input', `issue=${issue}`],
      ]);

    await runA('issue-1');
    await waitFor(() => completedRuns(fixture, 2), 'A and the observing stage its end started');
    expect(await stopped()).toEqual([['issue-1', 'stage-a']]);

    // Bound to a step instead, the started stage moves the item on. That stage declares no
    // outcome and starts nothing, so it stops the item in its turn.
    fixture.bind('shadow-after-plan', RUN_ENDED);
    await runA('issue-2');
    await waitFor(() => completedRuns(fixture, 4), 'A and the step its end started');
    expect(await stopped()).toEqual([
      ['issue-1', 'stage-a'],
      ['issue-2', 'stage-b'],
    ]);
  }, 90_000);

  test('a hand run starts the stage its end caused even behind a page of older pending work on the host', async () => {
    const fixture = await makeFixture('backlog');
    fixture.bind('build-after-plan', RUN_ENDED);
    // More older pending bindings on the binding's host than one page of the host-wide
    // list holds; the ending process must still find the start its own end wrote.
    const database = new Database(join(fixture.archonHome, 'archon.db'));
    try {
      database.run('PRAGMA busy_timeout = 5000');
      for (let index = 0; index < 101; index++) {
        const receiptId = crypto.randomUUID();
        database.run(
          "INSERT INTO remote_agent_start_receipts (id, source_instance_id, delivery_id, content_digest, received_at, outcome) VALUES (?, 'backlog', ?, 'digest', '2026-01-01T00:00:00.000Z', 'matched')",
          [receiptId, receiptId]
        );
        database.run(
          "INSERT INTO remote_agent_start_receipt_bindings (receipt_id, binding_id, host_id, preparation_status, created_at) VALUES (?, 'old', ?, 'pending', '2026-01-01 00:00:00')",
          [receiptId, HOST]
        );
      }
    } finally {
      database.close();
    }
    await fixture.cli([
      'workflow',
      'run',
      'stage-a',
      '--no-worktree',
      '--item',
      'issue-1',
      '--input',
      'plan=p1',
      '--input',
      'issue=i1',
    ]);
    const runs = await waitFor(() => completedRuns(fixture, 2), 'A and the B its end started');
    expect(runs.map(run => run.workflow_name)).toEqual(['stage-a', 'stage-b']);
    // The older work is the host's own drain's to prepare, not the ending process's.
    expect(
      fixture.rows<{ count: number }>(
        "SELECT COUNT(*) AS count FROM remote_agent_start_receipt_bindings WHERE binding_id = 'old' AND preparation_status = 'pending'"
      )
    ).toEqual([{ count: 101 }]);
  }, 90_000);

  test('a start admitted by a process that died before spawning it is shown, and runs once by hand', async () => {
    const fixture = await makeFixture('stranded');
    fixture.bind('build-after-plan', RUN_ENDED);
    // The ending process admits B, then cannot spawn B's executor because its log
    // directory is a file: the state a process killed between admission and spawn leaves.
    const logs = join(fixture.archonHome, 'logs');
    writeFileSync(logs, '');
    await fixture.cli([
      'workflow',
      'run',
      'stage-a',
      '--no-worktree',
      '--item',
      'issue-1',
      '--input',
      'plan=p1',
      '--input',
      'issue=i1',
    ]);
    const stageB = () =>
      fixture.rows<RunRow>(RUNS_SQL).filter(run => run.workflow_name === 'stage-b');
    const [stranded] = stageB();
    expect(stageB().map(run => run.status)).toEqual(['pending']);
    if (!stranded) throw new Error('stage B was not admitted');

    // A drain does not guess that the admitting process is gone.
    await fixture.cli(['trigger', 'drain', '--host', HOST]);
    expect(stageB().map(run => run.status)).toEqual(['pending']);

    // Where an operator looks, the start is shown as nobody's, with the command that runs it.
    const waiting = {
      requestId: stranded.id,
      hostId: HOST,
      state: 'unowned' as const,
      executor: null,
    };
    const read = itemReadSchema.parse(
      JSON.parse(await fixture.cli(['workflow', 'runs', '--item', 'issue-1', '--json']))
    );
    expect(read.runs.map(run => run.awaitingExecution)).toEqual([null, waiting]);
    expect(await fixture.cli(['workflow', 'runs', '--item', 'issue-1'])).toContain(
      `archon trigger execute ${stranded.id} --host ${HOST}`
    );
    const listed = JSON.parse(await fixture.cli(['trigger', 'list'])) as {
      awaitingExecution: unknown[];
    }[];
    expect(listed.flatMap(receipt => receipt.awaitingExecution)).toEqual([waiting]);

    rmSync(logs);
    await fixture.cli(['trigger', 'execute', stranded.id, '--host', HOST]);
    expect(
      (await fixture.attempt(['trigger', 'execute', stranded.id, '--host', HOST])).exitCode
    ).not.toBe(0);
    expect(fixture.rows<RunRow>(RUNS_SQL).map(run => [run.workflow_name, run.status])).toEqual([
      ['stage-a', 'completed'],
      ['stage-b', 'completed'],
    ]);
  }, 90_000);

  test('a result pointer that does not resolve is reported where the run ends and in trigger list', async () => {
    const fixture = await makeFixture('pointer');
    fixture.bind('build-after-plan', {
      runEnded: {
        ...RUN_ENDED.runEnded,
        inputs: { plan: { result: '/missing' }, issue: { input: 'issue' } },
      },
    });
    const ended = await fixture.cli([
      'workflow',
      'run',
      'stage-a',
      '--no-worktree',
      '--item',
      'issue-1',
      '--input',
      'plan=p1',
      '--input',
      'issue=i1',
    ]);
    expect(ended).toContain('/missing');
    expect(ended).toContain('not started');
    const [receipt, ...rest] = JSON.parse(await fixture.cli(['trigger', 'list'])) as {
      outcome: string;
      reason: string | null;
    }[];
    expect(rest).toEqual([]);
    expect(receipt?.outcome).toBe('unmatched');
    expect(receipt?.reason).toContain('/missing');
    expect(fixture.rows<RunRow>(RUNS_SQL).map(run => run.workflow_name)).toEqual(['stage-a']);
  }, 90_000);

  test('a binding that names a missing stage is refused before the stage feeding it runs', async () => {
    const fixture = await makeFixture('missing');
    fixture.bind('build-after-plan', RUN_ENDED);
    const file = join(fixture.archonHome, 'triggers', 'build-after-plan.json');
    const config = JSON.parse(readFileSync(file, 'utf8')) as {
      binding: { launch: { workflowName: string } };
    };
    config.binding.launch.workflowName = 'missing-stage';
    writeFileSync(file, JSON.stringify(config));

    const checked = await fixture.attempt(['trigger', 'check']);
    expect(checked.exitCode).not.toBe(0);
    expect(checked.stdout).toContain("workflow 'missing-stage' is not in this project");

    const launch = [
      'workflow',
      'run',
      'stage-a',
      '--no-worktree',
      '--item',
      'issue-1',
      '--input',
      'plan=p',
      '--input',
      'issue=i',
    ];
    const started = await fixture.attempt(launch);
    expect(started.exitCode).not.toBe(0);
    expect(started.stdout + started.stderr).toContain(
      "workflow 'missing-stage' is not in this project"
    );
    // A detached launch is refused in the result it prints, not later in its child.
    const detached = await fixture.attempt([...launch, '--detach', '--json']);
    expect(detached.exitCode).not.toBe(0);
    const refused = JSON.parse(detached.stdout) as { ok: boolean; error: string };
    expect(refused.ok).toBe(false);
    expect(refused.error).toContain("workflow 'missing-stage' is not in this project");
    const runs = fixture.rows<{ status: string; events: number }>(
      `SELECT r.status, (SELECT COUNT(*) FROM remote_agent_workflow_events e
         WHERE e.workflow_run_id = r.id AND e.event_type = 'node_started') AS events
         FROM remote_agent_workflow_runs r`
    );
    expect(runs).toEqual([
      { status: 'cancelled', events: 0 },
      { status: 'cancelled', events: 0 },
    ]);
  }, 90_000);
});

const ASKS_SETTLED = {
  asksSettled: {
    workflowName: 'ask-plan',
    settled: 'answered',
    inputs: {
      decisions: { answers: true },
      issue: { input: 'issue' },
      progress: { result: '/summary' },
    },
  },
};

describe('an asks-settled binding', () => {
  test('starts the bound stage on the item once the last ask is answered, with every answer', async () => {
    const fixture = await makeFixture('asks');
    fixture.bind('build-after-answers', ASKS_SETTLED, { workflowName: 'build-answers' });
    await fixture.cli([
      'workflow',
      'run',
      'ask-plan',
      '--no-worktree',
      '--item',
      'issue-1',
      '--input',
      'issue=Fix the login page',
    ]);
    const { items } = JSON.parse(
      await fixture.cli(['workflow', 'attention', '--all', '--json'])
    ) as { items: { ref: string; message: string }[] };
    const refOf = (message: string): string =>
      items.find(item => item.message === message)?.ref ?? '';

    await fixture.cli(['workflow', 'answer', '--ref', refOf('Keep the flag?'), '--recommended']);
    const last = ['workflow', 'answer', '--ref', refOf('Rename it?'), '--choose', 'drop'];
    await fixture.cli([...last, '--as', 'reviewer']);
    await fixture.cli([...last, '--as', 'reviewer']);
    const runs = await waitFor(
      () => completedRuns(fixture, 2),
      'the plan and the build it started'
    );
    expect(runs.map(run => run.workflow_name)).toEqual(['ask-plan', 'build-answers']);
    const values = (
      JSON.parse(runs[1]?.metadata ?? '{}') as { inputs_values?: Record<string, unknown> }
    ).inputs_values;
    expect(values).toMatchObject({
      issue: 'Fix the login page',
      progress: 'half planned',
      decisions: [
        { question: 'Keep the flag?', closedAs: 'answered', answer: { decision: 'keep' } },
        {
          question: 'Rename it?',
          closedAs: 'answered',
          answer: { decision: 'drop' },
          by: { declared: 'reviewer' },
          via: 'cli',
        },
      ],
    });

    const read = itemReadSchema.parse(
      JSON.parse(await fixture.cli(['workflow', 'runs', '--item', 'issue-1', '--json']))
    );
    expect(read.runs.map(run => run.cause)).toEqual([
      null,
      { kind: 'asks_settled', runId: runs[0]?.id },
    ]);
    // The human view names the asking run on the started run's line.
    const startedLine = (await fixture.cli(['workflow', 'runs', '--item', 'issue-1']))
      .split('\n')
      .find(line => line.includes(runs[1]?.id.slice(0, 8) ?? '-'));
    expect(startedLine).toContain(runs[0]?.id.slice(0, 8));
  }, 90_000);

  test('a settlement recorded by a process that does not prepare it is shown waiting, and the next wake pass starts it once', async () => {
    const fixture = await makeFixture('asks-recorded-elsewhere');
    fixture.bind('build-after-answers', ASKS_SETTLED, { workflowName: 'build-answers' });
    await fixture.cli([
      'workflow',
      'run',
      'ask-plan',
      '--no-worktree',
      '--item',
      'issue-1',
      '--input',
      'issue=Fix the login page',
    ]);
    const { items } = JSON.parse(
      await fixture.cli(['workflow', 'attention', '--all', '--json'])
    ) as { items: { ref: string }[] };
    // Records both answers through the store every surface shares, as the server does for an
    // answer on a host it does not serve, or a CLI that dies right after its commit: nothing
    // follows the commit.
    const answerer = join(fixture.root, 'answer-elsewhere.ts');
    const core = resolve(import.meta.dir, '..', '..', '..', 'core', 'src');
    writeFileSync(
      answerer,
      `const { createWorkflowStore } = await import(${JSON.stringify(join(core, 'workflows', 'store-adapter.ts'))});
const { attentionQueueSource } = await import(${JSON.stringify(join(core, 'operations', 'attention-queue.ts'))});
const { answerAttentionItem } = await import(${JSON.stringify(join(core, 'operations', 'attention-items.ts'))});
const { closeDatabase } = await import(${JSON.stringify(join(core, 'db', 'connection.ts'))});
const notUsed = async () => { throw new Error('not used for an ask'); };
const deps = {
  queue: attentionQueueSource(createWorkflowStore(), { findLatestByCodebaseAndWorkingPath: async () => null }),
  operations: { answerWorkflow: notUsed, respondToWorkflow: notUsed, assertRunActionAllowed: async () => undefined },
};
for (const ref of process.argv.slice(2))
  await answerAttentionItem(deps, ref, { recommended: true }, { kind: 'operator', declared: 'reviewer' }, 'api');
await closeDatabase();
`
    );
    const answered = Bun.spawn([process.execPath, answerer, ...items.map(item => item.ref)], {
      cwd: fixture.projectRoot,
      env: { ...process.env, DATABASE_URL: '', ARCHON_HOME: fixture.archonHome },
      stdout: 'pipe',
      stderr: 'pipe',
    });
    expect(await answered.exited).toBe(0);
    const pending = () =>
      fixture.rows<{ host_id: string }>(
        "SELECT host_id FROM remote_agent_start_receipt_bindings WHERE preparation_status = 'pending'"
      );
    expect(pending()).toEqual([{ host_id: HOST }]);
    expect(fixture.rows<RunRow>(RUNS_SQL).map(run => run.workflow_name)).toEqual(['ask-plan']);

    // Until a pass admits it, the item read names the start and what will admit it.
    const text = await fixture.cli(['workflow', 'runs', '--item', 'issue-1']);
    expect(text).toContain(`waits to be prepared on host ${HOST}`);
    expect(text).toContain('wake watcher');
    expect(text).toContain(`archon trigger drain --host ${HOST}`);

    await fixture.cli(['workflow', 'wake']);
    await fixture.cli(['workflow', 'wake']);
    const runs = await waitFor(() => completedRuns(fixture, 2), 'the build the wake pass started');
    expect(runs.map(run => run.workflow_name)).toEqual(['ask-plan', 'build-answers']);
    expect(pending()).toEqual([]);
  }, 90_000);

  test('an answer whose bound stage cannot be prepared succeeds and reports the stage as not started', async () => {
    const fixture = await makeFixture('asks-unprepared');
    fixture.bind('build-after-answers', ASKS_SETTLED, { workflowName: 'build-answers' });
    await fixture.cli([
      'workflow',
      'run',
      'ask-plan',
      '--no-worktree',
      '--item',
      'issue-1',
      '--input',
      'issue=Fix the login page',
    ]);
    const { items } = JSON.parse(
      await fixture.cli(['workflow', 'attention', '--all', '--json'])
    ) as { items: { ref: string }[] };
    // The stage the binding names is gone by the time the asks are answered.
    rmSync(join(fixture.projectRoot, '.archon', 'workflows', 'build-answers.yaml'));
    await fixture.cli(['workflow', 'answer', '--ref', items[0]?.ref ?? '', '--recommended']);
    const last = JSON.parse(
      await fixture.cli([
        'workflow',
        'answer',
        '--ref',
        items[1]?.ref ?? '',
        '--recommended',
        '--json',
      ])
    ) as { ok: boolean; settled: boolean; notStarted?: { receiptId: string }[] };
    expect(last).toMatchObject({ ok: true, settled: true });
    expect(last.notStarted).toHaveLength(1);
    expect(fixture.rows<RunRow>(RUNS_SQL).map(run => run.workflow_name)).toEqual(['ask-plan']);
    // The asking run declares no outcome; the refused start still stops the item on it.
    const read = itemReadSchema.parse(
      JSON.parse(await fixture.cli(['workflow', 'runs', '--item', 'issue-1', '--json']))
    );
    const attention = JSON.parse(
      await fixture.cli(['workflow', 'attention', '--all', '--json'])
    ) as { items: { kind: string }[] };
    for (const queue of [read.questions, attention.items])
      expect(queue.filter(item => item.kind === 'stopped')).toEqual([
        expect.objectContaining({
          stoppedIn: expect.objectContaining({ workflow: 'ask-plan', outcome: null }),
          refused: [
            expect.objectContaining({
              bindingId: 'build-after-answers',
              workflow: 'build-answers',
            }),
          ],
        }),
      ]);
  }, 90_000);

  test('trigger check reports a binding on a workflow with no asks, not one that starts its own', async () => {
    const fixture = await makeFixture('asks-check');
    fixture.bind('no-asks', {
      asksSettled: {
        workflowName: 'stage-a',
        settled: 'any',
        inputs: { plan: { input: 'plan' }, issue: { input: 'issue' } },
      },
    });
    fixture.bind(
      'again',
      {
        asksSettled: {
          workflowName: 'ask-plan',
          settled: 'answered',
          inputs: { issue: { input: 'issue' } },
        },
      },
      {
        workflowName: 'ask-plan',
      }
    );
    const checked = await fixture.attempt(['trigger', 'check']);
    expect(checked.exitCode).not.toBe(0);
    const problems = new Map(
      (
        JSON.parse(checked.stdout) as { asksSettled: { file: string; problems: string[] }[] }
      ).asksSettled.map(entry => [basename(entry.file, '.json'), entry.problems])
    );
    expect(problems.get('no-asks')).toEqual(["workflow 'stage-a' declares no returns.asks"]);
    expect(problems.get('again')).toEqual([]);
  }, 90_000);
});

describe('trigger check', () => {
  test('reports a duplicate stage, a stage bound to itself and a missing launch.cwd', async () => {
    const fixture = await makeFixture('check');
    fixture.bind('build-after-plan', RUN_ENDED);
    fixture.bind('build-after-plan-copy', RUN_ENDED);
    fixture.bind('plan-again', RUN_ENDED, { workflowName: 'stage-a' });
    const gone = join(fixture.root, 'deleted-checkout');
    fixture.bind('stale', RUN_ENDED, { cwd: gone });
    const linked = { kind: 'part_of', holder: 'to' };
    // A linked binding starts the stage on other items: no duplicate of a same-item one.
    fixture.bind('order-after-plan', { runEnded: { ...RUN_ENDED.runEnded, linked } });
    fixture.bind('order-typo', {
      runEnded: { ...RUN_ENDED.runEnded, outcome: 'plannned', linked },
    });
    fixture.bind('order-missing', {
      runEnded: { ...RUN_ENDED.runEnded, workflowName: 'stage-z', outcome: 'x', linked },
    });
    // Naming the items in the result does not part it from a file over the same link.
    fixture.bind('order-named', {
      runEnded: { ...RUN_ENDED.runEnded, linked: { ...linked, items: '/start' } },
    });

    const checked = await fixture.attempt(['trigger', 'check']);
    expect(checked.exitCode).not.toBe(0);
    const problems = new Map(
      (
        JSON.parse(checked.stdout) as { runEnded: { file: string; problems: string[] }[] }
      ).runEnded.map(entry => [basename(entry.file, '.json'), entry.problems])
    );
    const duplicate = (other: string): string =>
      `binds the same outcome to the same stage as ${join(fixture.archonHome, 'triggers', `${other}.json`)}: the stage starts once per file on the item`;
    expect(problems.get('build-after-plan')).toEqual([duplicate('build-after-plan-copy')]);
    expect(problems.get('build-after-plan-copy')).toEqual([duplicate('build-after-plan')]);
    expect(problems.get('plan-again')).toEqual([
      "binding starts 'stage-a', the workflow whose end fires it: each run that completes with 'planned' starts another on the same item",
    ]);
    expect(problems.get('order-after-plan')).toEqual([duplicate('order-named')]);
    expect(problems.get('order-named')).toEqual([duplicate('order-after-plan')]);
    expect(problems.get('order-typo')).toEqual([
      "outcome 'plannned' is not one 'stage-a' completes with ('planned', 'blocked')",
    ]);
    expect(problems.get('order-missing')).toEqual(["workflow 'stage-z' is not in this project"]);
    expect(problems.get('stale')).toEqual([
      `binding.launch.cwd '${gone}' does not exist, so this binding never starts; fix the path or remove the file`,
    ]);
  }, 90_000);
});

describe("an item's later starts", () => {
  const runConfig = (run: RunRow | undefined): { source?: { label: string }; keys?: string[] } =>
    (JSON.parse(run?.metadata ?? '{}') as { run_config?: object }).run_config ?? {};
  const inputsFile = (fixture: Fixture): string => {
    const path = join(fixture.root, 'inputs.json');
    writeFileSync(path, JSON.stringify({ plan: 'p', issue: 'i' }));
    return path;
  };

  /** A fire-only binding file for `stage-b` that launches with its own `configSource`. */
  const configuredBinding = (fixture: Fixture, name: string, config: string): string => {
    const path = fixture.fireConfig(name, 'stage-b', 'stage-b');
    const file = JSON.parse(readFileSync(path, 'utf8'));
    file.binding.launch.configSource = config;
    writeFileSync(path, JSON.stringify(file));
    return path;
  };

  test('run on the config the item was started with, through a run end, a hand start, a fire and a rerun', async () => {
    const fixture = await makeFixture('item-config');
    fixture.bind('build-after-plan', RUN_ENDED);
    const config = join(fixture.root, 'a.yaml');
    writeFileSync(config, 'env:\n  CONFIG_PROOF: a\n');
    await fixture.cli([
      'workflow',
      'run',
      'stage-a',
      '--no-worktree',
      '--config',
      config,
      '--item',
      'issue-1',
      '--input',
      'plan=p1',
      '--input',
      'issue=i1',
    ]);
    const [a, b] = await waitFor(() => completedRuns(fixture, 2), 'A and the B its end started');
    // A detached hand start on the item naming no config, as the SDLC pack's re-triage
    // launches intake.
    await fixture.cli([
      'workflow',
      'run',
      'stage-b',
      '--no-worktree',
      '--item',
      'issue-1',
      '--input',
      'plan=p2',
      '--input',
      'issue=i1',
      '--detach',
      '--json',
    ]);
    const [, , c] = await waitFor(() => completedRuns(fixture, 3), 'the hand start');
    // A binding file whose own config is the install's: the item's config wins over it.
    const other = join(fixture.root, 'b.yaml');
    writeFileSync(other, 'env:\n  OTHER_PROOF: b\n');
    await fixture.cli([
      'trigger',
      'fire',
      '--binding',
      configuredBinding(fixture, 'again', other),
      '--item',
      'issue-1',
      '--inputs',
      inputsFile(fixture),
    ]);
    const [, , , d] = await waitFor(() => completedRuns(fixture, 4), 'the fired round');
    // A rerun that names no item inherits the one of the run it supersedes, and its config,
    // also when it names that run by a short prefix.
    await fixture.cli([
      'workflow',
      'run',
      'stage-b',
      '--no-worktree',
      '--supersedes',
      String(d?.id).slice(0, 8),
      '--input',
      'plan=p3',
      '--input',
      'issue=i1',
    ]);
    const runs = await waitFor(() => completedRuns(fixture, 5), 'the rerun');

    const carried = (label: string) => ({ source: { label }, keys: ['env.CONFIG_PROOF'] });
    expect(runConfig(a)).toMatchObject(carried('a.yaml'));
    expect(runConfig(b)).toMatchObject(carried(`run ${a?.id} (a.yaml)`));
    expect(runConfig(c)).toMatchObject(carried(`run ${b?.id} (run ${a?.id} (a.yaml))`));
    expect(runConfig(d)).toMatchObject(
      carried(`run ${c?.id} (run ${b?.id} (run ${a?.id} (a.yaml)))`)
    );
    expect(runConfig(runs[4]).source?.label).toBe(`run ${d?.id} (${runConfig(d).source?.label})`);
    expect(runConfig(runs[4]).keys).toEqual(['env.CONFIG_PROOF']);
  }, 90_000);

  test('a start on an item whose latest run cannot be read is rejected, not run on defaults', async () => {
    const fixture = await makeFixture('item-unreadable');
    const config = join(fixture.root, 'a.yaml');
    writeFileSync(config, 'env:\n  CONFIG_PROOF: a\n');
    await fixture.cli([
      'workflow',
      'run',
      'stage-b',
      '--no-worktree',
      '--config',
      config,
      '--item',
      'issue-1',
      '--input',
      'plan=p1',
      '--input',
      'issue=i1',
    ]);
    const [first] = await waitFor(() => completedRuns(fixture, 1), 'the first run');
    const database = new Database(join(fixture.archonHome, 'archon.db'));
    try {
      database
        .query('UPDATE remote_agent_workflow_runs SET metadata = ? WHERE id = ?')
        .run('{', String(first?.id));
    } finally {
      database.close();
    }

    const fired = await fixture.attempt([
      'trigger',
      'fire',
      '--binding',
      fixture.fireConfig('again', 'stage-b', 'stage-b'),
      '--item',
      'issue-1',
      '--inputs',
      inputsFile(fixture),
    ]);
    expect(fired.exitCode).not.toBe(0);
    expect(
      fixture.rows<{ preparation_status: string; preparation_error: string }>(
        'SELECT preparation_status, preparation_error FROM remote_agent_start_receipt_bindings'
      )
    ).toEqual([{ preparation_status: 'rejected', preparation_error: 'run_configuration_failed' }]);
    // A hand start is refused the same way.
    const hand = await fixture.attempt([
      'workflow',
      'run',
      'stage-b',
      '--no-worktree',
      '--item',
      'issue-1',
      '--input',
      'plan=p2',
      '--input',
      'issue=i1',
    ]);
    expect(hand.exitCode).not.toBe(0);
    expect(hand.stderr + hand.stdout).toContain(
      `Run ${first?.id}, the most recent on item 'issue-1'`
    );
    expect(fixture.rows(RUNS_SQL)).toHaveLength(1);
  }, 90_000);

  test('a fire runs its starts on the config and models it names, and records both with the start', async () => {
    const fixture = await makeFixture('fire-overrides');
    const declared = join(fixture.root, 'declared.yaml');
    writeFileSync(declared, 'env:\n  CONFIG_PROOF: declared\n');
    const oneOff = join(fixture.root, 'one-off.yaml');
    writeFileSync(oneOff, 'env:\n  CONFIG_PROOF: one-off\n');
    const binding = configuredBinding(fixture, 'override', declared);
    // A model rebinding needs a provider to resolve against; the start's node is a bash one,
    // so no agent is ever spawned for it.
    writeFileSync(join(fixture.root, 'project', '.archon', 'config.yaml'), 'assistant: codex\n');
    const fire = (extra: string[]) =>
      fixture.attempt([
        'trigger',
        'fire',
        '--binding',
        binding,
        '--item',
        'issue-1',
        '--inputs',
        inputsFile(fixture),
        ...extra,
      ]);

    // The binding's own config starts the item the first time, as it always did.
    expect((await fire([])).exitCode).toBe(0);
    const [first] = await waitFor(() => completedRuns(fixture, 1), 'the first fire');
    expect(runConfig(first)).toMatchObject({ source: { label: 'declared.yaml' } });

    // Fired with a layer of its own, the start runs on that instead of the item's config.
    const configured = await fire(['--config', oneOff, '--model', '@reviewer=large']);
    expect(configured.exitCode).toBe(0);
    const second = (await waitFor(() => completedRuns(fixture, 2), 'the configured fire'))?.[1];
    expect(runConfig(second)).toMatchObject({
      source: { label: 'one-off.yaml' },
      keys: ['env.CONFIG_PROOF'],
    });
    // Both choices are stored beside the intent, so a retry needs no flags.
    expect(
      fixture
        .rows<{ start_overrides: string | null }>(
          'SELECT start_overrides FROM remote_agent_start_receipt_bindings WHERE start_overrides IS NOT NULL'
        )
        .map(row => JSON.parse(row.start_overrides ?? 'null'))
    ).toEqual([
      {
        config: { path: oneOff },
        models: { aliases: { '@reviewer': 'large' } },
      },
    ]);

    // A binding whose configSource has gone still starts when the fire names a layer: the
    // file a start does not use cannot fail it.
    rmSync(declared);
    const withoutDeclared = await fire(['--config', oneOff]);
    expect(withoutDeclared.exitCode).toBe(0);
    await waitFor(() => completedRuns(fixture, 3), 'the fire whose binding config is gone');

    // An unreadable layer, and a mapping that is not name=spec, fail the fire before it
    // records anything.
    const missing = await fire(['--config', join(fixture.root, 'gone.yaml')]);
    expect(missing.exitCode).not.toBe(0);
    expect(missing.stderr + missing.stdout).toContain('Unable to read run config');
    const malformed = await fire(['--model', 'large']);
    expect(malformed.exitCode).not.toBe(0);
    expect(malformed.stderr + malformed.stdout).toContain("Invalid --model 'large'");
    expect(
      fixture.rows<{ count: number }>('SELECT COUNT(*) AS count FROM remote_agent_start_receipts')
    ).toEqual([{ count: 3 }]);
  }, 90_000);

  test('a recorded delivery replays after its layer file is gone', async () => {
    const fixture = await makeFixture('replay-gone-layer');
    const declared = join(fixture.root, 'declared.yaml');
    writeFileSync(declared, 'env:\n  CONFIG_PROOF: declared\n');
    const oneOff = join(fixture.root, 'one-off.yaml');
    writeFileSync(oneOff, 'env:\n  CONFIG_PROOF: one-off\n');
    const binding = configuredBinding(fixture, 'replay', declared);
    const fire = (extra: string[]) =>
      fixture.attempt([
        'trigger',
        'fire',
        '--binding',
        binding,
        '--item',
        'issue-1',
        '--inputs',
        inputsFile(fixture),
        ...extra,
      ]);

    expect((await fire(['--config', oneOff, '--delivery-id', 'delivery-1'])).exitCode).toBe(0);
    await waitFor(() => completedRuns(fixture, 1), 'the accepted fire');
    // The layer was read once, when it was still there. A retry of an accepted delivery must
    // not read it again: the receipt it kept is the answer, whatever the flags say now.
    rmSync(oneOff);
    const replay = await fire(['--config', oneOff, '--delivery-id', 'delivery-1']);
    expect(replay.exitCode).toBe(0);
    expect(
      fixture.rows<{ count: number }>('SELECT COUNT(*) AS count FROM remote_agent_start_receipts')
    ).toEqual([{ count: 1 }]);
  }, 90_000);

  test('a timer written with --config still names its binding file', async () => {
    const fixture = await makeFixture('timer-alias');
    const declared = join(fixture.root, 'declared.yaml');
    writeFileSync(declared, 'env:\n  CONFIG_PROOF: declared\n');
    const binding = configuredBinding(fixture, 'alias', declared);
    // The spelling an installed timer's job carries, unchanged by the rename.
    const fired = await fixture.attempt([
      'trigger',
      'fire',
      '--config',
      binding,
      '--item',
      'issue-1',
      '--inputs',
      inputsFile(fixture),
    ]);
    expect(fired.exitCode).toBe(0);
    expect(fired.stderr).toContain('as the binding file, as an installed timer writes it');
    const [run] = await waitFor(() => completedRuns(fixture, 1), 'the timer-spelled fire');
    expect(runConfig(run)).toMatchObject({ source: { label: 'declared.yaml' } });
  }, 90_000);

  test('a start naming another project with --project takes the config of the item in that project', async () => {
    const fixture = await makeFixture('item-other-project');
    // A second repository, registered by a start from inside it, with its own item-1.
    const other = join(fixture.root, 'other');
    mkdirSync(join(other, '.archon', 'workflows'), { recursive: true });
    writeFileSync(join(other, '.archon', 'workflows', 'stage-b.yaml'), STAGE_B);
    expect(await Bun.spawn(['git', 'init', '-q'], { cwd: other }).exited).toBe(0);
    const start = async (config: string, cwd: string[], item: string) => {
      writeFileSync(config, 'env:\n  CONFIG_PROOF: x\n');
      await fixture.cli([
        'workflow',
        'run',
        'stage-b',
        '--no-worktree',
        ...cwd,
        '--config',
        config,
        '--item',
        item,
        '--input',
        'plan=p',
        '--input',
        'issue=i',
      ]);
    };
    await start(join(fixture.root, 'other.yaml'), ['--cwd', other], 'issue-1');
    // The invocation's own project holds the same key, and a key the other project lacks.
    await start(join(fixture.root, 'own.yaml'), [], 'issue-1');
    await start(join(fixture.root, 'own.yaml'), [], 'issue-2');
    const [otherRun] = await waitFor(() => completedRuns(fixture, 3), 'the three configured runs');
    const [{ id: otherProject }] = fixture.rows<{ id: string }>(
      `SELECT codebase_id AS id FROM remote_agent_workflow_runs WHERE id = '${otherRun?.id}'`
    );

    const startInOther = (args: string[]) =>
      fixture.cli([
        'workflow',
        'run',
        'stage-b',
        '--no-worktree',
        '--project',
        otherProject,
        ...args,
        '--input',
        'plan=p',
        '--input',
        'issue=i',
      ]);
    await startInOther(['--item', 'issue-1']);
    await startInOther(['--item', 'issue-2']);
    await startInOther(['--supersedes', String(otherRun?.id).slice(0, 8)]);
    const runs = await waitFor(() => completedRuns(fixture, 6), 'the starts in the other project');

    const otherKey = `SELECT project_key FROM remote_agent_items i JOIN remote_agent_workflow_runs r ON r.item_id = i.id WHERE r.id = '${otherRun?.id}'`;
    const written = fixture.rows<{ key: string; inOther: number }>(
      `SELECT i.key, i.project_key = (${otherKey}) AS inOther FROM remote_agent_workflow_runs r JOIN remote_agent_items i ON r.item_id = i.id ORDER BY r.started_at, r.rowid`
    );
    expect(written.slice(3)).toEqual([
      { key: 'issue-1', inOther: 1 },
      { key: 'issue-2', inOther: 1 },
      { key: 'issue-1', inOther: 1 },
    ]);
    expect(runConfig(runs[3]).source?.label).toBe(`run ${otherRun?.id} (other.yaml)`);
    expect(runConfig(runs[4])).toEqual({});
    // The supersession resolves its short prefix in the other project too, and takes the
    // config of that item's latest run.
    expect(runConfig(runs[5]).source?.label).toBe(
      `run ${runs[3]?.id} (${runConfig(runs[3]).source?.label})`
    );
  }, 90_000);

  test("an item started on no config keeps none, and a binding's config applies while it has none", async () => {
    const fixture = await makeFixture('item-no-config');
    fixture.bind('build-after-plan', RUN_ENDED);
    await fixture.cli([
      'workflow',
      'run',
      'stage-a',
      '--no-worktree',
      '--item',
      'issue-1',
      '--input',
      'plan=p1',
      '--input',
      'issue=i1',
    ]);
    const ran = await waitFor(() => completedRuns(fixture, 2), 'A and the B its end started');
    expect(ran.map(runConfig)).toEqual([{}, {}]);

    const config = join(fixture.root, 'b.yaml');
    writeFileSync(config, 'env:\n  CONFIG_PROOF: b\n');
    await fixture.cli([
      'trigger',
      'fire',
      '--binding',
      configuredBinding(fixture, 'configured', config),
      '--item',
      'issue-1',
      '--inputs',
      inputsFile(fixture),
    ]);
    const runs = await waitFor(() => completedRuns(fixture, 3), 'the fired round');
    expect(runConfig(runs[2]).source?.label).toBe('b.yaml');
  }, 90_000);
});

describe('a run end on a trigger host', () => {
  test('admits the queued starts its slot held back, with no further command', async () => {
    const fixture = await makeFixture('capacity');
    const config = fixture.fireConfig('pool', 'pool-work', 'pool', 2);
    for (let index = 0; index < 6; index++)
      await fixture.cli(['trigger', 'fire', '--binding', config]);
    const runs = await waitFor(
      () => completedRuns(fixture, 6),
      'all six starts to run to their end'
    );
    expect(runs).toHaveLength(6);
  }, 90_000);

  test('a hand-started run admits, when it ends, a start queued behind it on a host this install names', async () => {
    const fixture = await makeFixture('hand-frees');
    const held = fixture.start(['workflow', 'run', 'held', '--no-worktree']);
    await waitFor(
      () => (existsSync(join(fixture.projectRoot, 'held-started')) ? true : undefined),
      'the held run to take the slot'
    );
    const queued = () =>
      fixture.rows<{ status: string }>(
        `SELECT status FROM remote_agent_resource_start_requests WHERE host_id = '${HOST}'`
      );
    try {
      await fixture.cli([
        'trigger',
        'fire',
        '--binding',
        fixture.fireConfig('quick', 'quick', 'pool', 1, HOST, true),
      ]);
      expect(queued()).toEqual([{ status: 'queued' }]);
    } finally {
      writeFileSync(join(fixture.projectRoot, 'release'), '');
    }
    expect(await held.exited).toBe(0);
    // The hand run's process serves no host of its own; its end still drains this one.
    await waitFor(
      () => (existsSync(join(fixture.projectRoot, 'quick-ran')) ? true : undefined),
      'the queued start to run'
    );
    expect(queued()).toEqual([{ status: 'admitted' }]);
  }, 90_000);

  test('a hand start takes a free slot even when another host has a start queued on it', async () => {
    const fixture = await makeFixture('free-slot');
    // The end of the held run drains the host this file names, never one known only from
    // the store.
    fixture.bind('build-after-plan', RUN_ENDED);
    const held = fixture.start(['workflow', 'run', 'held', '--no-worktree']);
    await waitFor(
      () => (existsSync(join(fixture.projectRoot, 'held-started')) ? true : undefined),
      'the held run to take the slot'
    );
    const queued = () =>
      fixture.rows<{ status: string }>(
        "SELECT status FROM remote_agent_resource_start_requests WHERE host_id = 'other-host'"
      );
    // Released in a finally, so a failed step cannot leave the held run polling forever.
    try {
      // Another host's start queues behind the held run; nothing drains that host.
      await fixture.cli([
        'trigger',
        'fire',
        '--binding',
        fixture.fireConfig('other', 'quick', 'pool', 1, 'other-host'),
      ]);
      expect(queued()).toEqual([{ status: 'queued' }]);
    } finally {
      writeFileSync(join(fixture.projectRoot, 'release'), '');
    }
    expect(await held.exited).toBe(0);

    // The slot is free and nothing runs: the hand start is admitted, not refused as full
    // or left behind the other host's start, which keeps its place.
    const started = await fixture.attempt([
      'workflow',
      'run',
      'quick',
      '--no-worktree',
      '--no-wait',
    ]);
    expect(started.exitCode, started.stdout + started.stderr).toBe(0);
    expect(readFileSync(join(fixture.projectRoot, 'quick-ran'), 'utf8')).toBe('ran\n');
    expect(queued()).toEqual([{ status: 'queued' }]);

    // A wake pass does not take a host from ARCHON_TRIGGER_HOST either: no trigger file
    // here names other-host, so its start stays queued for that host's own drain.
    await fixture.cli(['workflow', 'wake'], { ARCHON_TRIGGER_HOST: 'other-host' });
    expect(queued()).toEqual([{ status: 'queued' }]);
  }, 90_000);
});

// Sends its item back to itself each time, so only a start limit ends the loop.
const CHECK = `name: check
description: Check the item and send it round again.
mutates_checkout: false
returns: { node: check, outcome: outcome }
nodes:
  - id: check
    bash: |
      echo '{"outcome": "again"}'
    output_format:
      type: object
      properties:
        outcome: { type: string, enum: [again, done] }
      required: [outcome]
`;

describe('a start limit', () => {
  test('a start refused at its limit lists the item in attention, and the item read names the limit by binding', async () => {
    const fixture = await makeFixture('limit');
    writeFileSync(join(fixture.projectRoot, '.archon', 'workflows', 'check.yaml'), CHECK);
    fixture.bind(
      'check-again',
      { runEnded: { workflowName: 'check', outcome: 'again' } },
      { workflowName: 'check' },
      { limit: { name: 'check-again-limit', starts: 2 } }
    );
    const refusals = () =>
      fixture.rows<{ status: string }>(
        "SELECT preparation_status AS status FROM remote_agent_start_receipt_bindings WHERE preparation_status = 'rejected'"
      );
    const stopped = async () =>
      (
        JSON.parse(await fixture.cli(['workflow', 'attention', '--all', '--json'])) as {
          items: { kind: string; stoppedIn?: { runId: string }; limit?: unknown }[];
        }
      ).items.filter(item => item.kind === 'stopped');

    await fixture.cli(['workflow', 'run', 'check', '--no-worktree', '--item', 'issue-1']);
    // The hand start and the two starts the limit allows; the third end's start is refused.
    const runs = await waitFor(() => completedRuns(fixture, 3), 'the hand start and two more');
    await waitFor(() => (refusals().length === 1 ? true : undefined), 'the refused start');
    expect(await stopped()).toEqual([
      expect.objectContaining({
        stoppedIn: expect.objectContaining({ runId: runs[2]?.id }),
        limit: {
          name: 'check-again-limit',
          starts: 2,
          granted: 0,
          used: 2,
          bindingId: 'check-again',
          workflow: 'check',
        },
      }),
    ]);

    // A stage finds the limit of the binding its outcome would start by that binding.
    const read = itemReadSchema.parse(
      JSON.parse(await fixture.cli(['workflow', 'runs', '--item', 'issue-1', '--json']))
    );
    const limit = read.startLimits.find(entry =>
      entry.bindings?.some(binding => binding.bindingId === 'check-again')
    );
    expect(limit).toMatchObject({ name: 'check-again-limit', left: 0 });
    expect(limit?.bindings).toEqual([
      {
        bindingId: 'check-again',
        workflow: 'check',
        runEnded: { workflowName: 'check', outcome: 'again' },
      },
    ]);

    // A start by hand moves the item on; its own end is refused again and stops it there.
    await fixture.cli(['workflow', 'run', 'check', '--no-worktree', '--item', 'issue-1']);
    await waitFor(() => (refusals().length === 2 ? true : undefined), 'the second refusal');
    const next = await stopped();
    expect(next).toHaveLength(1);
    expect(next[0]?.stoppedIn?.runId).not.toBe(runs[2]?.id);
  }, 90_000);
});

// An AI stage whose only prompt is skipped, so it needs a provider to start and never calls one.
const STAGE_AI = `name: stage-ai
description: Judge what stage A planned.
mutates_checkout: false
inputs:
  plan: { required: true }
  issue: { required: true }
nodes:
  - id: gate
    bash: echo no
  - id: judge
    depends_on: [gate]
    when: "$gate.output == 'yes'"
    prompt: Judge the plan.
`;

// Plans an item and asks one question in the same end.
const PLAN_ASKS = `name: plan-asks
description: Plan an item and ask what it cannot decide.
mutates_checkout: false
inputs:
  plan: { required: true }
  issue: { required: true }
returns: { node: decide, outcome: outcome, asks: asks }
nodes:
  - id: decide
    bash: |
      echo '${JSON.stringify({
        outcome: 'planned',
        plan: 'planned',
        asks: [
          {
            question: 'Keep the flag?',
            context: 'The issue reads two ways.',
            options: [
              { id: 'keep', does: 'Keep it.', cost: 'More to maintain.' },
              { id: 'drop', does: 'Drop it.', cost: 'Configs break.' },
            ],
            recommendation: { option: 'keep', why: 'Nothing needs it gone.' },
            artifacts: [],
          },
        ],
      })}'
    output_format:
      type: object
      properties:
        outcome: { type: string, enum: [planned] }
        plan: { type: string }
      required: [outcome, plan]
`;

/** A fixture with the AI stage and a CLI on a home with no default provider. */
async function noProviderFixture(label: string) {
  const fixture = await makeFixture(label);
  writeFileSync(join(fixture.projectRoot, '.archon', 'workflows', 'stage-ai.yaml'), STAGE_AI);
  // A Claude key that passes the credential check and reaches nothing: the stage's only
  // prompt is skipped by its `when:`, so no provider is called.
  const claude = {
    CLAUDE_CONFIG_DIR: join(fixture.root, 'claude-config'),
    ANTHROPIC_API_KEY: 'fixture-key',
    ANTHROPIC_BASE_URL: 'http://127.0.0.1:9',
    CLAUDE_API_KEY: '',
    CLAUDE_CODE_OAUTH_TOKEN: '',
    ANTHROPIC_AUTH_TOKEN: '',
    CLAUDE_CODE_USE_BEDROCK: '0',
    CLAUDE_CODE_USE_VERTEX: '0',
    CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: '1',
  };
  mkdirSync(claude.CLAUDE_CONFIG_DIR);
  const cli = (args: string[]) => fixture.cli(args, claude);
  const attention = async () =>
    (
      JSON.parse(await cli(['workflow', 'attention', '--all', '--json'])) as {
        items: {
          kind: string;
          ref: string;
          item?: { key: string };
          stoppedIn?: { runId: string };
          refused?: { workflow: string; reason: string }[];
        }[];
      }
    ).items;
  return { fixture, cli, attention };
}

describe('a start refused before launch', () => {
  test('stops its item on the run whose end caused it, in the item read and attention, until a later run on the item', async () => {
    const { fixture, cli } = await noProviderFixture('no-provider');
    fixture.bind('judge-after-plan', RUN_ENDED, { workflowName: 'stage-ai' });
    const run = (workflow: string) =>
      cli([
        ...['workflow', 'run', workflow, '--no-worktree', '--item', 'issue-1'],
        ...['--input', 'plan=p1', '--input', 'issue=i1'],
      ]);
    const stopped = async () => {
      const read = itemReadSchema.parse(
        JSON.parse(await cli(['workflow', 'runs', '--item', 'issue-1', '--json']))
      );
      const attention = JSON.parse(await cli(['workflow', 'attention', '--json'])) as {
        items: { kind: string; ref: string }[];
      };
      return {
        onItem: read.questions.flatMap(question => (question.kind === 'stopped' ? [question] : [])),
        inAttention: attention.items.filter(item => item.kind === 'stopped'),
      };
    };

    const output = await run('stage-a');
    const [planned] = fixture.rows<RunRow>(RUNS_SQL);
    const before = await stopped();
    expect(before.onItem).toEqual([
      expect.objectContaining({
        item: expect.objectContaining({ key: 'issue-1' }),
        stoppedIn: { runId: planned?.id, workflow: 'stage-a', outcome: 'planned' },
        refused: [
          {
            receiptId: expect.any(String),
            bindingId: 'judge-after-plan',
            workflow: 'stage-ai',
            reason: 'no_default_provider',
            refusedAt: expect.any(String),
          },
        ],
      }),
    ]);
    const [refusal] = before.onItem[0]?.refused ?? [];
    expect(before.onItem[0]?.pausedAt).toBe(refusal?.refusedAt);
    expect(before.inAttention.map(item => item.ref)).toEqual(before.onItem.map(item => item.ref));
    // Every text view names the refused start and the remedy: the stage that caused it, the
    // run view `trigger fire` points to, the item read and attention.
    const texts = [
      output,
      await cli(['workflow', 'get', planned?.id ?? '']),
      await cli(['workflow', 'runs', '--item', 'issue-1']),
      await cli(['workflow', 'attention']),
    ];
    for (const text of texts)
      for (const fact of [
        'judge-after-plan',
        'stage-ai',
        refusal?.receiptId,
        refusal?.refusedAt,
        'archon ai default',
      ])
        expect(text).toContain(fact ?? 'a recorded fact');

    await cli(['ai', 'default', 'claude']);
    await run('stage-ai');
    // The later run closes that stop. It declares no outcome and starts nothing, so it stops
    // the item itself, with nothing refused.
    const after = await stopped();
    expect(after.onItem.map(item => [item.stoppedIn.workflow, item.refused])).toEqual([
      ['stage-ai', undefined],
    ]);
  }, 90_000);

  test('for a pack file setting the started stage reads that names no file, naming the setting and path, until the file is restored', async () => {
    const fixture = await makeFixture('file-setting');
    const pack = join(fixture.projectRoot, '.archon', 'workflows', 'chain');
    // chain-plan reads no setting; chain-build reads `policy` from its environment.
    for (const [name, body] of [
      ['chain-plan', STAGE_A.replace('name: stage-a', 'name: chain-plan')],
      [
        'chain-build',
        STAGE_B.replace('name: stage-b', 'name: chain-build').replace(
          'echo "building $INPUTS_PLAN"',
          'cat "$INPUTS_POLICY"'
        ),
      ],
    ] as const) {
      mkdirSync(join(pack, name), { recursive: true });
      writeFileSync(join(pack, name, `${name}.yaml`), body);
    }
    mkdirSync(join(pack, '.pack'), { recursive: true });
    writeFileSync(join(pack, '.pack', 'pack.yaml'), 'inputs:\n  policy:\n    file: true\n');
    mkdirSync(join(fixture.projectRoot, '.archon', 'packs'), { recursive: true });
    writeFileSync(
      join(fixture.projectRoot, '.archon', 'packs', 'chain.yaml'),
      'settings:\n  policy: docs/policy.md\n'
    );
    fixture.bind(
      'build-after-plan',
      { runEnded: { ...RUN_ENDED.runEnded, workflowName: 'chain-plan' } },
      { workflowName: 'chain-build' }
    );
    const run = (workflow: string) =>
      fixture.cli([
        ...['workflow', 'run', workflow, '--no-worktree', '--item', 'issue-1'],
        ...['--input', 'plan=p1', '--input', 'issue=i1'],
      ]);
    const stoppedOnItem = async () =>
      itemReadSchema
        .parse(JSON.parse(await fixture.cli(['workflow', 'runs', '--item', 'issue-1', '--json'])))
        .questions.flatMap(question => (question.kind === 'stopped' ? [question] : []));
    const policy = join(fixture.projectRoot, 'docs', 'policy.md');
    // The path as the engine reports it: joined as the value is written, not normalized, so
    // `docs/policy.md` keeps its `/` on Windows.
    const reported = `${fixture.projectRoot}${sep}docs/policy.md`;

    // The stage that does not read the setting runs; the one its end starts is refused.
    await run('chain-plan');
    expect(fixture.rows<RunRow>(RUNS_SQL).map(row => [row.workflow_name, row.status])).toEqual([
      ['chain-plan', 'completed'],
    ]);
    expect((await stoppedOnItem()).map(item => item.refused)).toEqual([
      [
        expect.objectContaining({
          workflow: 'chain-build',
          reason: 'file_setting_missing',
          fileSetting: { setting: 'policy', path: reported, origin: 'project' },
        }),
      ],
    ]);
    const attention = await fixture.cli(['workflow', 'attention']);
    for (const fact of ["'policy'", reported]) expect(attention).toContain(fact);

    // Restored, the stage that reads it starts and runs.
    mkdirSync(join(fixture.projectRoot, 'docs'));
    writeFileSync(policy, 'ask before every merge\n');
    await run('chain-build');
    expect(fixture.rows<RunRow>(RUNS_SQL).map(row => [row.workflow_name, row.status])).toEqual([
      ['chain-plan', 'completed'],
      ['chain-build', 'completed'],
    ]);
    // The refused start's stop is closed; the run that declares no outcome stops the item.
    expect((await stoppedOnItem()).map(item => [item.stoppedIn.workflow, item.refused])).toEqual([
      ['chain-build', undefined],
    ]);
  }, 90_000);

  test('is recorded on a run that also left an ask, and stops its item once the ask is answered', async () => {
    const { fixture, cli, attention } = await noProviderFixture('no-provider-asks');
    writeFileSync(join(fixture.projectRoot, '.archon', 'workflows', 'plan-asks.yaml'), PLAN_ASKS);
    fixture.bind(
      'judge-after-plan',
      { runEnded: { ...RUN_ENDED.runEnded, workflowName: 'plan-asks' } },
      { workflowName: 'stage-ai' }
    );
    const output = await cli([
      ...['workflow', 'run', 'plan-asks', '--no-worktree', '--item', 'issue-1'],
      ...['--input', 'plan=p1', '--input', 'issue=i1'],
    ]);
    const [planned] = fixture.rows<RunRow>(RUNS_SQL);
    const [receipt] = fixture.rows<{ receipt_id: string }>(
      "SELECT receipt_id FROM remote_agent_start_receipt_bindings WHERE preparation_status = 'rejected'"
    );
    // The stage says what it did not start; the item waits on its ask first.
    expect(output).toContain(receipt?.receipt_id ?? 'a receipt');
    const asked = await attention();
    expect(asked.map(item => item.kind)).toEqual(['attention']);

    await cli(['workflow', 'answer', '--ref', asked[0]?.ref ?? '', '--recommended']);
    expect(await attention()).toEqual([
      expect.objectContaining({
        kind: 'stopped',
        stoppedIn: expect.objectContaining({ runId: planned?.id }),
        refused: [expect.objectContaining({ workflow: 'stage-ai', reason: 'no_default_provider' })],
      }),
    ]);
  }, 90_000);

  test('is recorded on the run whose end caused a start on a linked item', async () => {
    const { fixture, cli, attention } = await noProviderFixture('no-provider-linked');
    fixture.bind(
      'judge-order',
      {
        runEnded: {
          workflowName: 'stage-a',
          outcome: 'planned',
          linked: { kind: 'part_of', holder: 'to' },
          inputs: { plan: { result: '/plan' }, issue: { item: 'key' } },
        },
      },
      { workflowName: 'stage-ai' }
    );
    // A link names items of a registered project, and the first run registers it.
    await cli([
      ...['workflow', 'run', 'stage-b', '--no-worktree'],
      ...['--input', 'plan=p', '--input', 'issue=i'],
    ]);
    await cli(['workflow', 'link', '--item', 'm1', '--kind', 'part_of', '--to', 'order-1']);
    await cli([
      ...['workflow', 'run', 'stage-a', '--no-worktree', '--item', 'm1'],
      ...['--input', 'plan=m1', '--input', 'issue=i1'],
    ]);
    const member = fixture.rows<RunRow>(RUNS_SQL).find(run => run.workflow_name === 'stage-a');
    expect(await attention()).toEqual([
      expect.objectContaining({
        kind: 'stopped',
        item: expect.objectContaining({ key: 'm1' }),
        stoppedIn: expect.objectContaining({ runId: member?.id }),
        refused: [expect.objectContaining({ workflow: 'stage-ai', reason: 'no_default_provider' })],
      }),
    ]);
  }, 90_000);
});
