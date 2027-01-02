import { expect, setDefaultTimeout } from 'bun:test';
import { mkdirSync, mkdtempSync, realpathSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { itemReadSchema, type ItemRun } from '@archon/workflows/item-read';
import {
  type TerminalRecord,
  terminalRecordSchema,
} from '@archon/workflows/schemas/terminal-record';
import type { CommandOutput } from './command';
import { type CliRoute, route, runRoute } from './cli-route';
import { settle } from './in-process-executor';
import { readArchonDb, writeArchonDb } from './archon-db';

// Every spec that imports this fixture runs its CLI commands in process, several runs per
// test. That takes a few seconds on macOS and four to six times longer on Windows, past the
// 20 s default. A test that times out leaves its run going in the test process and fails the
// next test too, so the specs built on this fixture get a 60 s budget.
setDefaultTimeout(60_000);

/**
 * The project and workflows the item-results specs share: a run on an item reads what an
 * earlier run on that item returned. Every command runs in this process through its CLI
 * route, and every start runs in this process too (`in-process-executor`); `spawnCli` is for
 * a case whose subject is the process boundary. A file that imports this must start with
 * `// @archon-test-isolated`.
 */

/** The name the fixture registers its project under. */
export const PROJECT = 'project';

const CLI_PATH = resolve(import.meta.dir, '..', 'cli.ts');

// Returns a result derived from its input, padded to `size` bytes so a run can return a
// result far past the 32 KiB cap on persisted node text.
export const STAGE_A = `name: stage-a
description: Return a tagged result.
mutates_checkout: false
inputs:
  tag: { required: true }
  size: { default: '0' }
returns: decide
nodes:
  - id: decide
    bash: |
      pad=$(printf '%*s' "$INPUTS_SIZE" '' | tr ' ' x)
      printf '{"tag": "%s", "pad": "%s"}' "$INPUTS_TAG" "$pad"
    output_format:
      type: object
      properties: { tag: { type: string }, pad: { type: string } }
      required: [tag, pad]
`;

export const STAGE_B = `name: stage-b
description: Unrelated work on the item.
mutates_checkout: false
returns: work
nodes:
  - id: work
    bash: |
      echo '{"done": true}'
    output_format: { type: object, properties: { done: { type: boolean } }, required: [done] }
`;

/** A reader that returns what its \`result_of\` input read, so the value is checkable. */
export function reader(name: string, source: string): string {
  return `name: ${name}
description: Return what the latest ${source} returned.
mutates_checkout: false
inputs:
  prior: { result_of: ${source} }
returns: echo
nodes:
  - id: echo
    bash: |
      printf '{"read": %s}' "$INPUTS_PRIOR"
    output_format: { type: object, properties: { read: {} }, required: [read] }
`;
}

/** A reader that returns the runs its \`history_of\` input read, so the value is checkable. */
export function historyReader(name: string, source: string, resetOn?: string): string {
  const reset = resetOn === undefined ? '' : `, reset_on: ${resetOn}`;
  return `name: ${name}
description: Return the runs of ${source} on the item.
mutates_checkout: false
inputs:
  rounds: { history_of: ${source}${reset} }
returns: echo
nodes:
  - id: echo
    bash: |
      printf '{"rounds": %s}' "$INPUTS_ROUNDS"
    output_format: { type: object, properties: { rounds: {} }, required: [rounds] }
`;
}

// Its returns node completes, then a later node fails the run.
export const FAILS_LATE = `name: fails-late
description: Return a result, then fail.
mutates_checkout: false
returns: decide
nodes:
  - id: decide
    bash: |
      echo '{"tag": "stale"}'
    output_format: { type: object, properties: { tag: { type: string } }, required: [tag] }
  - id: later
    depends_on: [decide]
    bash: exit 1
`;

// Reads the latest result of its own workflow, and returns a count one past it.
export const AGAIN = `name: again
description: Count rounds on the item.
mutates_checkout: false
inputs:
  prior: { result_of: again }
returns: count
nodes:
  - id: count
    bash: |
      last=$(printf '%s' "$INPUTS_PRIOR" | sed -n 's/.*"round":\\([0-9]*\\).*/\\1/p')
      printf '{"round": %s}' "$(( \${last:-0} + 1 ))"
    output_format: { type: object, properties: { round: { type: number } }, required: [round] }
`;

// Reader with result_of that pauses at an attention wait and resumes.
export const RESUMES_NULL = `name: resumes-null
description: Reader with result_of that pauses and resumes.
mutates_checkout: false
inputs:
  prior: { result_of: fails-late }
returns: after
nodes:
  - id: gate
    wait:
      attention: please approve
      form: approval
  - id: after
    depends_on: [gate]
    bash: |
      printf '{"read": %s}' "$INPUTS_PRIOR"
    output_format: { type: object, properties: { read: {} }, required: [read] }
`;

export interface StartOutput extends CommandOutput {
  executed: number;
}

export interface Fixture {
  /** The project checkout every run works in. */
  projectRoot: string;
  /** The Archon home every run uses. */
  home: string;
  /** The run rows, oldest first. */
  rows: () => { id: string; status: string; metadata: string }[];
  /** Overwrite a run's terminal event data, as a damaged row reads. */
  corruptTerminalEvent: (runId: string, data: string) => void;
  /** Run a command in process; returns its stdout, and throws when it exits non-zero. */
  cli: (cliRoute: CliRoute, args: string[]) => Promise<string>;
  /** Run a command in process and return its exit code and output. */
  attempt: (
    cliRoute: CliRoute,
    args: string[],
    extraEnv?: Record<string, string>,
    cwd?: string
  ) => Promise<CommandOutput>;
  /**
   * Start `args` (a `workflow run` with no `--project`) in the registered project `project`
   * from `cwd`, then run the start in this process. Returns the start's output followed by its
   * executor's, the executor's exit code and how many runs were executed: none for a start
   * that was queued. A refused start returns the refusal.
   */
  attemptStart: (args: string[], project?: string, cwd?: string) => Promise<StartOutput>;
  /**
   * `attemptStart` in the fixture's project; returns its stdout. Throws with the start's output
   * when it exits non-zero, or when no run started.
   */
  start: (args: string[]) => Promise<string>;
  /** Register `path` as a project named `name`, as `archon project add` does. */
  register: (path: string, name: string) => Promise<void>;
  /** Spawn the real CLI from `cwd` (the project by default), for a test whose subject is the process boundary. */
  spawnCli: (args: string[], cwd?: string) => Promise<CommandOutput>;
}

export const WORKFLOWS: Record<string, string> = {
  'stage-a': STAGE_A,
  'stage-b': STAGE_B,
  'stage-c': reader('stage-c', 'stage-a'),
  'stage-d': historyReader('stage-d', 'stage-a', 'stage-b'),
  'reads-failed': reader('reads-failed', 'fails-late'),
  'fails-late': FAILS_LATE,
  again: AGAIN,
  'resumes-null': RESUMES_NULL,
};

/** `track` is the calling file's `trackTempRoots()`, which removes the fixture after each test. */
export async function makeFixture(
  track: (root: string) => string,
  label: string,
  workflowFiles: Record<string, string> = WORKFLOWS
): Promise<Fixture> {
  const root = track(realpathSync(mkdtempSync(join(tmpdir(), `archon-item-results-${label}-`))));
  const projectRoot = join(root, 'project');
  const workflows = join(projectRoot, '.archon', 'workflows');
  mkdirSync(workflows, { recursive: true });
  for (const [name, body] of Object.entries(workflowFiles))
    writeFileSync(join(workflows, `${name}.yaml`), body);
  expect(Bun.spawnSync(['git', 'init', '-q'], { cwd: projectRoot }).exitCode).toBe(0);
  // A suite run inside a workflow node inherits its run identity; no command here may act
  // as that node.
  const env = {
    WORKFLOW_ID: '',
    ARCHON_NODE_EXECUTION: '',
    ARCHON_TRIGGER_HOST: '',
    DATABASE_URL: '',
    ARCHON_HOME: join(root, 'home'),
  };
  const attempt = (
    cliRoute: CliRoute,
    args: string[],
    extraEnv: Record<string, string> = {},
    cwd = projectRoot
  ): Promise<CommandOutput> => runRoute({ ...env, ...extraEnv }, cwd, cliRoute, args);
  const cli = async (cliRoute: CliRoute, args: string[]): Promise<string> => {
    const { exitCode, stdout, stderr } = await attempt(cliRoute, args);
    if (exitCode !== 0)
      throw new Error(`archon ${args.join(' ')} failed (${String(exitCode)}): ${stderr || stdout}`);
    return stdout;
  };
  const attemptStart = async (
    args: string[],
    project = PROJECT,
    cwd = projectRoot
  ): Promise<StartOutput> => {
    // Never follow in process: nothing executes the run until `settle`.
    const started = await attempt(
      route.run,
      [...args, '--project', project, '--no-follow'],
      {},
      cwd
    );
    if (started.exitCode !== 0) return { ...started, executed: 0 };
    const ran = await settle(env, cwd);
    return {
      exitCode: ran.find(output => output.exitCode !== 0)?.exitCode ?? 0,
      stdout: started.stdout + ran.map(output => output.stdout).join(''),
      stderr: started.stderr + ran.map(output => output.stderr).join(''),
      executed: ran.length,
    };
  };
  const start = async (args: string[]): Promise<string> => {
    const { exitCode, stdout, stderr, executed } = await attemptStart(args);
    if (exitCode !== 0)
      throw new Error(`archon ${args.join(' ')} failed (${String(exitCode)}): ${stderr || stdout}`);
    if (executed === 0) throw new Error(`archon ${args.join(' ')} started no run: ${stdout}`);
    return stdout;
  };
  const register = async (path: string, name: string): Promise<void> => {
    await cli(route.run, ['project', 'add', '--path', path, '--name', name]);
  };
  await register(projectRoot, PROJECT);
  const spawnCli = async (args: string[], cwd = projectRoot): Promise<CommandOutput> => {
    const child = Bun.spawn([process.execPath, CLI_PATH, ...args], {
      cwd,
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
  const rows = () =>
    readArchonDb(join(root, 'home'), database =>
      database
        .query<{ id: string; status: string; metadata: string }, []>(
          'SELECT id, status, metadata FROM remote_agent_workflow_runs ORDER BY started_at, rowid'
        )
        .all()
    );
  const corruptTerminalEvent = (runId: string, data: string): void => {
    writeArchonDb(join(root, 'home'), database =>
      database
        .query(
          "UPDATE remote_agent_workflow_events SET data = ? WHERE workflow_run_id = ? AND event_type = 'workflow_completed'"
        )
        .run(data, runId)
    );
  };
  return {
    projectRoot,
    home: join(root, 'home'),
    cli,
    attempt,
    attemptStart,
    start,
    register,
    spawnCli,
    rows,
    corruptTerminalEvent,
  };
}

/** A start of `workflow` on item `issue-1`, for `start` or `attemptStart` to name the project. */
export const run = (workflow: string, ...inputs: string[]): string[] => [
  ...['workflow', 'run', '--workflow', workflow],
  '--no-worktree',
  '--item',
  'issue-1',
  ...inputs.flatMap(input => ['--input', input]),
];

export async function itemRuns(fixture: Fixture): Promise<ItemRun[]> {
  return itemReadSchema.parse(
    JSON.parse(
      await fixture.cli(route.item, [
        'item',
        'get',
        '--project',
        PROJECT,
        '--item',
        'issue-1',
        '--json',
      ])
    )
  ).runs;
}

export interface RunDetail {
  result: { kind: string; value?: unknown };
}

/** The terminal record as the run's end stored it, with what no read shows. */
export function terminalRecordOf(fixture: Fixture, runId: string | undefined): TerminalRecord {
  const row = readArchonDb(fixture.home, database =>
    database
      .query<{ data: string }, [string]>(
        "SELECT data FROM remote_agent_workflow_events WHERE workflow_run_id = ? AND event_type = 'workflow_completed'"
      )
      .get(String(runId))
  );
  return terminalRecordSchema.parse(JSON.parse(row?.data ?? '{}').terminal_record);
}

export async function detail(fixture: Fixture, runId: string | undefined): Promise<RunDetail> {
  return JSON.parse(
    await fixture.cli(route.get, ['workflow', 'get', String(runId), '--json'])
  ) as RunDetail;
}

// A review that returns its verdict. With \`after=commit\`, a later node commits. With
// \`beside=commit\`, a parallel node commits while the judge waits for it.
export const REVIEW = `name: review
description: Judge the change.
inputs:
  verdict: { default: approve }
  after: { default: none }
  beside: { default: none }
returns: judge
nodes:
  - id: judge
    bash: |
      start=$(git rev-parse HEAD)
      if [ "$INPUTS_BESIDE" = commit ]; then
        for _ in $(seq 100); do [ "$(git rev-parse HEAD)" != "$start" ] && break; sleep 0.1; done
      fi
      printf '{"verdict": "%s"}' "$INPUTS_VERDICT"
    output_format: { type: object, properties: { verdict: { type: string } }, required: [verdict] }
  - id: writer
    when: "$INPUTS.beside == 'commit'"
    bash: |
      echo beside > beside.txt
      git add beside.txt
      git -c user.name=test -c user.email=test@example.com -c commit.gpgsign=false -c core.hooksPath=/dev/null commit -q -m beside
  - id: later
    depends_on: [judge]
    bash: |
      if [ "$INPUTS_AFTER" = commit ]; then
        echo later > later.txt
        git add later.txt
        git -c user.name=test -c user.email=test@example.com -c commit.gpgsign=false -c core.hooksPath=/dev/null commit -q -m later
      fi
`;

// Lands the commit its approval holds at, only on an approving verdict; otherwise says why
// and moves nothing. With \`move=commit\`, its checkout moves before it decides.
export const LAND = `name: land
description: Land the commit the approval holds at.
inputs:
  approval: { result_of: review, at: checkout }
  move: { default: none }
returns: decide
nodes:
  - id: move
    bash: |
      if [ "$INPUTS_MOVE" = commit ]; then
        echo moved > moved.txt
        git add moved.txt
        git -c user.name=test -c user.email=test@example.com -c commit.gpgsign=false -c core.hooksPath=/dev/null commit -q -m moved
      fi
  - id: decide
    depends_on: [move]
    runtime: bun
    script: |
      import { execFileSync } from 'node:child_process';
      import { emit, item } from 'archon:script';
      const approval = JSON.parse(process.env.INPUTS_APPROVAL ?? 'null');
      if (approval === null) {
        const head = execFileSync('git', ['rev-parse', 'HEAD'], { encoding: 'utf8' }).trim();
        const reviews = (item()?.runs ?? [])
          .filter(run => run.workflow === 'review' && run.status === 'completed')
          .sort((a, b) => String(a.completedAt).localeCompare(String(b.completedAt)));
        const heldAt = reviews.at(-1)?.resultCommit ?? 'no commit';
        emit({ landed: null, message: \`the latest review holds at \${heldAt}, the change is now at \${head}\` });
      } else if (approval.result.verdict !== 'approve') {
        emit({ landed: null, message: \`review at \${approval.commit} returned \${approval.result.verdict}\` });
      } else {
        execFileSync('git', ['update-ref', 'refs/heads/landed', approval.commit]);
        emit({ landed: approval.commit, message: null });
      }
    output_format:
      type: object
      properties: { landed: {}, message: {} }
      required: [landed, message]
`;

// A read-only check, which skips the checkout rule: it marks that it is judging, then waits
// for another process to commit in its checkout.
export const CHECK = `name: check
description: Check the change without writing to it.
mutates_checkout: false
returns: judge
nodes:
  - id: judge
    bash: |
      start=$(git rev-parse HEAD)
      touch "$(git rev-parse --git-dir)/judging"
      for _ in $(seq 100); do [ "$(git rev-parse HEAD)" != "$start" ] && break; sleep 0.1; done
      echo '{"verdict": "approve"}'
    output_format: { type: object, properties: { verdict: { type: string } }, required: [verdict] }
`;

export interface LandFixture {
  fixture: Fixture;
  commit: (file: string) => Promise<string>;
  /** Where \`landed\` points, or null when nothing has landed. */
  landed: () => Promise<string | null>;
  /** Run \`land\` and return its result. */
  land: (...inputs: string[]) => Promise<{ landed: string | null; message: string | null }>;
  reviews: () => Promise<ItemRun[]>;
  checkout: (commit: string) => Promise<void>;
}

export async function makeLandFixture(
  track: (root: string) => string,
  label: string
): Promise<LandFixture> {
  const fixture = await makeFixture(track, label, { review: REVIEW, land: LAND, check: CHECK });
  const git = async (...args: string[]): Promise<{ exitCode: number; stdout: string }> => {
    const child = Bun.spawn(
      [
        'git',
        '-c',
        'user.name=test',
        '-c',
        'user.email=test@example.com',
        '-c',
        'commit.gpgsign=false',
        '-c',
        'core.hooksPath=/dev/null',
        ...args,
      ],
      { cwd: fixture.projectRoot, stdout: 'pipe', stderr: 'pipe' }
    );
    const [exitCode, stdout] = await Promise.all([child.exited, new Response(child.stdout).text()]);
    return { exitCode, stdout: stdout.trim() };
  };
  const commit = async (file: string): Promise<string> => {
    writeFileSync(join(fixture.projectRoot, file), file);
    for (const args of [
      ['add', '-A'],
      ['commit', '-q', '-m', file],
    ])
      expect((await git(...args)).exitCode).toBe(0);
    return (await git('rev-parse', 'HEAD')).stdout;
  };
  const landed = async (): Promise<string | null> => {
    const read = await git('rev-parse', '--verify', '--quiet', 'refs/heads/landed');
    return read.exitCode === 0 ? read.stdout : null;
  };
  const land = async (...inputs: string[]) => {
    await fixture.start(run('land', ...inputs));
    const last = (await itemRuns(fixture)).at(-1);
    expect(last?.workflow).toBe('land');
    return (await detail(fixture, last?.id)).result.value as {
      landed: string | null;
      message: string | null;
    };
  };
  const reviews = async () => (await itemRuns(fixture)).filter(read => read.workflow === 'review');
  const checkout = async (target: string): Promise<void> => {
    expect((await git('checkout', '-q', '--detach', target)).exitCode).toBe(0);
  };
  return { fixture, commit, landed, land, reviews, checkout };
}
