import { expect, setDefaultTimeout } from 'bun:test';
import { existsSync, mkdirSync, mkdtempSync, realpathSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { type CommandOutput, captureCommand } from './command';
import { unservedCommand } from '../routes/context';
import { type CliRoute, route, routeContext, runRoute, workflowRoute } from './cli-route';
import { settle } from './in-process-executor';
import { archonDbPath, readArchonDb } from './archon-db';

// Every spec that imports this fixture runs its CLI commands in process, several runs per
// test. That takes a few seconds on macOS and four to six times longer on Windows, past the
// 20 s default. A test that times out leaves its run going in the test process and fails the
// next test too, so the specs built on this fixture get a 60 s budget.
setDefaultTimeout(60_000);

/**
 * The project, home and bindings the run-ended specs share. Every command runs in this
 * process through its CLI route, and every start a run's end or a fire hands off runs here
 * too (`in-process-executor`), so a chain of runs costs no process start. A file that imports
 * this must start with `// @archon-test-isolated`.
 */

export const HOST = 'factory-host';

/** The name the fixture's project is registered under: its directory's. */
export const PROJECT = 'project';

export interface Fixture {
  root: string;
  projectRoot: string;
  archonHome: string;
  /**
   * Run a command in process; returns its stdout, and throws when it exits non-zero. A
   * `workflow run` here only records its start (`--no-follow`): `settle` executes it.
   */
  cli: (cliRoute: CliRoute, args: string[], env?: Record<string, string>) => Promise<string>;
  /** Run a command in process and return its exit code and output, whether or not it succeeded. */
  attempt: (
    cliRoute: CliRoute,
    args: string[],
    env?: Record<string, string>
  ) => Promise<CommandOutput>;
  /**
   * Run a command while another one this test started is still in flight: no capture of its
   * own and no database close, since both belong to the command in flight. Returns its exit
   * code; what it prints goes to the command in flight's output.
   */
  during: (cliRoute: CliRoute, args: string[]) => Promise<number>;
  /**
   * Act on the home outside any CLI command, as another surface does (the server, a source
   * plugin): `act` runs with the fixture's environment, and the database closes after it.
   */
  outside: (act: () => Promise<void>) => Promise<void>;
  /**
   * Run every start handed off so far, and the starts their ends hand off, each to exit 0,
   * with `env` added to the executors' environment.
   */
  settle: (env?: Record<string, string>) => Promise<void>;
  /** `settle` for starts that may fail: each executor's exit code and output, unchecked. */
  settleOutputs: (env?: Record<string, string>) => Promise<CommandOutput[]>;
  /** Register the repository at `path` as a project, as `project add --path` does. */
  register: (path: string) => Promise<void>;
  /** Spawn the real CLI, for a test whose subject is the process boundary. */
  spawnCli: (args: string[]) => Promise<CommandOutput>;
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
    launch?: { workflowName?: string; cwd?: string; isolation?: { kind: 'default' } },
    /** More binding fields, such as `limit` or `grants`. */
    binding?: Record<string, unknown>
  ) => void;
}

// Stage A returns a named outcome and a plan derived from its input, so B's `plan` (read
// from the result) differs from A's `plan` input; no node fires anything.
export const STAGE_A = `name: stage-a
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

export const STAGE_B = `name: stage-b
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

// Its `issue` is optional, so a start that lost it would run without it.
const REPAIR = `name: repair
description: Repair what the run left.
mutates_checkout: false
inputs:
  issue: { required: false }
nodes:
  - id: work
    bash: echo "repairing $INPUTS_ISSUE"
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

export const QUICK = `name: quick
description: Take a pool slot briefly.
resource: pool
mutates_checkout: false
nodes:
  - id: work
    bash: echo ran >> quick-ran
`;

const CLI_PATH = resolve(import.meta.dir, '..', 'cli.ts');

/** `track` is the calling file's `trackTempRoots()`, which removes the fixture after each test. */
export async function makeFixture(
  track: (root: string) => string,
  label: string
): Promise<Fixture> {
  const root = track(realpathSync(mkdtempSync(join(tmpdir(), `archon-run-ended-${label}-`))));
  const projectRoot = join(root, 'project');
  const archonHome = join(root, 'home');
  const workflows = join(projectRoot, '.archon', 'workflows');
  mkdirSync(workflows, { recursive: true });
  writeFileSync(join(workflows, 'stage-a.yaml'), STAGE_A);
  writeFileSync(join(workflows, 'stage-b.yaml'), STAGE_B);
  writeFileSync(join(workflows, 'held.yaml'), HELD);
  writeFileSync(join(workflows, 'quick.yaml'), QUICK);
  writeFileSync(join(workflows, 'ask-plan.yaml'), ASK_PLAN);
  writeFileSync(join(workflows, 'build-answers.yaml'), BUILD_ANSWERS);
  writeFileSync(join(workflows, 'repair.yaml'), REPAIR);
  expect(Bun.spawnSync(['git', 'init', '-q'], { cwd: projectRoot }).exitCode).toBe(0);

  // A suite run inside a workflow node inherits its run identity; no command here may act
  // as that node.
  const env = {
    WORKFLOW_ID: '',
    ARCHON_NODE_EXECUTION: '',
    ARCHON_TRIGGER_HOST: '',
    DATABASE_URL: '',
    // A shell inside an Archon run exports its own provider.
    DEFAULT_AI_ASSISTANT: '',
    ARCHON_HOME: archonHome,
  };
  // In process, nothing executes a start until `settle`, so following one would never end.
  const attempt = (cliRoute: CliRoute, args: string[], extra: Record<string, string> = {}) =>
    runRoute(
      { ...env, ...extra },
      projectRoot,
      cliRoute,
      cliRoute === route.run ? [...args, '--no-follow'] : args
    );
  const cli = async (
    cliRoute: CliRoute,
    args: string[],
    extra: Record<string, string> = {}
  ): Promise<string> => {
    const { exitCode, stdout, stderr } = await attempt(cliRoute, args, extra);
    if (exitCode !== 0)
      throw new Error(`archon ${args.join(' ')} failed (${String(exitCode)}): ${stderr || stdout}`);
    return stdout;
  };
  const spawnCli = async (args: string[]): Promise<CommandOutput> => {
    const child = Bun.spawn([process.execPath, CLI_PATH, ...args], {
      cwd: projectRoot,
      env: { ...process.env, ...env },
      stdin: 'ignore',
      stdout: 'pipe',
      stderr: 'pipe',
    });
    const [exitCode, stdout, stderr] = await Promise.all([
      child.exited,
      new Response(child.stdout).text(),
      new Response(child.stderr).text(),
    ]);
    return { exitCode, stdout, stderr };
  };
  const rows = <T>(sql: string): T[] => {
    if (!existsSync(archonDbPath(archonHome))) return [];
    return readArchonDb(archonHome, database => database.query<T, []>(sql).all());
  };
  // The first database command creates the scratch schema and the CLI's own user.
  const { runAsUserId: userId } = JSON.parse(await cli(route.trigger, ['trigger', 'whoami'])) as {
    runAsUserId: string;
  };
  // A run starts only in a registered project. `project add` is an operation only.
  const register = async (path: string): Promise<void> => {
    await cli(workflowRoute(unservedCommand), ['project', 'add', '--path', path]);
  };
  await register(projectRoot);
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
    during: (cliRoute, args) => cliRoute(routeContext(projectRoot, args)),
    outside: async act => {
      const done = await captureCommand(env, act);
      expect(done.status, done.stderr).toBe(0);
    },
    settleOutputs: (extra = {}) => settle({ ...env, ...extra }, projectRoot),
    settle: async (extra = {}) => {
      for (const ran of await settle({ ...env, ...extra }, projectRoot))
        expect(ran.exitCode, ran.stderr || ran.stdout).toBe(0);
    },
    register,
    spawnCli,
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

export interface RunRow {
  id: string;
  workflow_name: string;
  status: string;
  metadata: string;
}

// The order `workflow runs --item` reads: start time, then the order the rows were written.
export const RUNS_SQL =
  'SELECT id, workflow_name, status, metadata FROM remote_agent_workflow_runs ORDER BY started_at, rowid';

/** The runs, after asserting there are `count` and every one completed. */
export function completedRuns(fixture: Fixture, count: number): RunRow[] {
  const runs = fixture.rows<RunRow>(RUNS_SQL);
  expect(runs.map(run => run.status)).toEqual(Array<string>(count).fill('completed'));
  return runs;
}

/**
 * `completedRuns`, once the `count` runs completed. For a run that a real CLI process may
 * execute: `settle` runs only the starts this process handed off.
 */
export async function awaitCompletedRuns(fixture: Fixture, count: number): Promise<RunRow[]> {
  for (let waited = 0; waited < 30_000; waited += 50) {
    const runs = fixture.rows<RunRow>(RUNS_SQL);
    if (runs.length === count && runs.every(run => run.status === 'completed')) break;
    await Bun.sleep(50);
  }
  return completedRuns(fixture, count);
}

export const RUN_ENDED = {
  runEnded: {
    workflowName: 'stage-a',
    outcome: 'planned',
    inputs: { plan: { result: '/plan' }, issue: { input: 'issue' } },
  },
};

/** A `workflow run` of `workflow` in the fixture's project, in place. */
export const runOf = (workflow: string): string[] => [
  ...['workflow', 'run', '--workflow', workflow, '--project', PROJECT, '--no-worktree'],
];

/** A workflow run on `item` with the inputs stage A and B declare. */
export const runOn = (workflow: string, item: string, plan = 'p1', issue = 'i1'): string[] => [
  ...runOf(workflow),
  ...['--item', item, '--input', `plan=${plan}`, '--input', `issue=${issue}`],
];

// An AI stage whose only prompt is skipped, so it needs a provider to start and never calls one.
export const STAGE_AI = `name: stage-ai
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

/** A fixture with the AI stage and a CLI on a home with no default provider. */
export async function noProviderFixture(track: (root: string) => string, label: string) {
  const fixture = await makeFixture(track, label);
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
  const cli = (cliRoute: CliRoute, args: string[]) => fixture.cli(cliRoute, args, claude);
  const attempt = (cliRoute: CliRoute, args: string[]) => fixture.attempt(cliRoute, args, claude);
  const settle = () => fixture.settle(claude);
  const attention = async () =>
    (
      JSON.parse(await cli(route.attention, ['workflow', 'attention', '--all', '--json'])) as {
        items: {
          kind: string;
          ref: string;
          item?: { key: string };
          stoppedIn?: { runId: string };
          refused?: { workflow: string; reason: string }[];
        }[];
      }
    ).items;
  return { fixture, cli, attempt, settle, attention };
}
