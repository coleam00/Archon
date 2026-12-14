// @archon-test-isolated
// @archon-test-scheduled
// Scheduled: its restarts run the CLI through sh and as detached children, past the 10 s budget.
/**
 * A run that failed before its checkout was prepared, and a run that was abandoned, are
 * refused by `workflow resume` with a line that starts it again; abandon prints it too.
 * The routes run in this process against real git and real SQLite in a scratch home. One
 * case runs the printed line through `sh -c` with an `archon` on PATH that is this
 * checkout's CLI: the line an operator pastes is what that case proves.
 */
import { afterEach, expect, test } from 'bun:test';
import { Database } from 'bun:sqlite';
import { spawnSync } from 'node:child_process';
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  realpathSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { delimiter, join, resolve } from 'node:path';
import { removeTempTree } from '@archon/paths/test-utils';
import * as commands from './workflow';
import { captureWorkflowCommand } from '../test-support/command';
import { runWorkflowRun } from '../routes/workflow-run';
import type { WorkflowRoute } from '../routes/workflow';
import { operatorCliOperations, runOperation } from '../routes/operator-operations';
import { projectAddCommand } from './project';

const CLI_PATH = resolve(import.meta.dir, '..', 'cli.ts');
const tempRoots: string[] = [];

afterEach(async () => {
  for (const root of tempRoots.splice(0)) await removeTempTree(root);
});

// Pauses at its only node, so the run's row holds its inputs without spawning a node.
const PROBE = `name: "@restart-probe"
description: restart probe
mutates_checkout: false
inputs:
  note: { required: true }
nodes:
  - id: hold
    wait: { attention: hold, form: approval }
`;

const NOTE = `it's $HOME and "quoted"`;

// A run started from inside a node or a trigger host resolves differently; the restart
// must be judged as an operator's plain invocation.
const OPERATOR_ENV = {
  WORKFLOW_ID: '',
  ARCHON_NODE_EXECUTION: '',
  ARCHON_TRIGGER_HOST: '',
};

interface Row {
  id: string;
  workflow_name: string;
  status: string;
  working_path: string | null;
  adopted_from_run_id: string | null;
  item_id: string | null;
  codebase_id: string | null;
  metadata: string;
}

function git(cwd: string, ...args: string[]): string {
  const result = spawnSync(
    'git',
    ['-c', 'user.name=test', '-c', 'user.email=test@example.com', ...args],
    { cwd, encoding: 'utf8', timeout: 10_000 }
  );
  if (result.status !== 0) throw new Error(`git ${args.join(' ')}: ${result.stderr}`);
  return result.stdout.trim();
}

function initRepo(repo: string): void {
  git(repo, 'init', '-q', '-b', 'main');
  git(repo, 'add', '.');
  git(repo, 'commit', '-qm', 'init');
}

/**
 * One `archon workflow <run|resume|abandon>` invocation, routed in this process. `resume <id>`
 * is the operator table's `workflow resume --run <id>`; every case here expects its refusal,
 * which comes before it would start a detached owner.
 */
async function archon(
  archonHome: string,
  cwd: string,
  positionals: string[],
  values: Record<string, unknown> = {}
) {
  return captureWorkflowCommand(
    archonHome,
    async host => {
      const route: WorkflowRoute = {
        host,
        commands,
        values,
        positionals: ['workflow', ...positionals],
        command: 'workflow',
        subcommand: positionals[0],
        cwd,
        effectiveCwd: cwd,
        json: undefined,
        detachedRunConfig: undefined,
        inheritedEnv: {},
        forgeTrustedEnv: process.env,
      };
      const routes = {
        run: runWorkflowRun,
        resume: () =>
          commands.operatorOperationCommand(
            host,
            'run_resume',
            { run: positionals[1] },
            undefined,
            process.env,
            cwd
          ),
        abandon: (abandon: WorkflowRoute) =>
          runOperation(abandon, operatorCliOperations, 'run_abandon'),
      };
      const handler = routes[positionals[0] as keyof typeof routes];
      const code = await handler(route);
      if (code !== 0) throw new Error(`exit ${String(code)}`);
    },
    OPERATOR_ENV
  );
}

function readRows(archonHome: string): Row[] {
  const database = new Database(join(archonHome, 'archon.db'), { readonly: true });
  try {
    // A detached child writes while a test polls; wait out its lock rather than fail.
    database.exec('PRAGMA busy_timeout = 5000');
    return database
      .query<Row, []>(
        'SELECT id, workflow_name, status, working_path, adopted_from_run_id, item_id, codebase_id, metadata FROM remote_agent_workflow_runs ORDER BY started_at'
      )
      .all();
  } finally {
    database.close();
  }
}

/** End a run as `status` now, keeping its checkout. */
function endRun(archonHome: string, id: string, status: string): void {
  const database = new Database(join(archonHome, 'archon.db'));
  try {
    database
      .query(
        "UPDATE remote_agent_workflow_runs SET status = ?, completed_at = datetime('now') WHERE id = ?"
      )
      .run(status, id);
  } finally {
    database.close();
  }
}

// What a start whose worktree could not be prepared leaves: failed, with no working path.
function failBeforeCheckout(
  archonHome: string,
  id: string,
  metadataPatch: Record<string, unknown> = {}
): void {
  const database = new Database(join(archonHome, 'archon.db'));
  try {
    const row = database
      .query<{ metadata: string }, [string]>(
        'SELECT metadata FROM remote_agent_workflow_runs WHERE id = ?'
      )
      .get(id);
    const metadata = { ...(JSON.parse(row?.metadata ?? '{}') as object), ...metadataPatch };
    database
      .query(
        "UPDATE remote_agent_workflow_runs SET status = 'failed', working_path = NULL, metadata = ? WHERE id = ?"
      )
      .run(JSON.stringify(metadata), id);
  } finally {
    database.close();
  }
}

/** A git repo, a definitions source holding the probe and a scratch home. */
function setUp() {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'archon-restart-')));
  tempRoots.push(root);
  const repo = join(root, 'repo');
  // The quote, dollar and space are what a printed command once quoted wrong.
  const source = join(root, "O'Brien $pack src");
  const archonHome = join(root, 'home');
  mkdirSync(join(repo, 'docs'), { recursive: true });
  mkdirSync(join(source, '.archon', 'workflows'), { recursive: true });
  writeFileSync(join(repo, 'docs', 'readme.md'), 'repo\n');
  writeFileSync(join(source, '.archon', 'workflows', 'probe.yaml'), PROBE);
  initRepo(repo);
  const rows = () => readRows(archonHome);
  return { root, repo, source, archonHome, rows };
}

/** A run config layer file, and what a restart of a run started with it records. */
function restartConfig(root: string) {
  const path = join(root, 'restart.yaml');
  writeFileSync(path, 'env:\n  CONFIG_PROOF: restart\n');
  const carried = (runId: string) => ({
    source: { label: `run ${runId} (restart.yaml)` },
    keys: ['env.CONFIG_PROOF'],
  });
  return { path, carried };
}

/** Start the probe, which ends paused at its only node with no live owner. */
async function startProbe(
  { repo, source, archonHome, rows }: ReturnType<typeof setUp>,
  values: Record<string, unknown> = {}
): Promise<Row> {
  const before = new Set(
    existsSync(join(archonHome, 'archon.db')) ? rows().map(row => row.id) : []
  );
  const first = await archon(archonHome, repo, ['run', '@restart-probe', 'the message'], {
    'no-worktree': true,
    'workflow-source': source,
    input: [`note=${NOTE}`],
    ...values,
  });
  expect(first.status, first.output).toBe(0);
  const started = rows().find(row => !before.has(row.id));
  if (!started) throw new Error('The probe left no row');
  return started;
}

/** Run a command line through `sh -c` in `cwd`, with this checkout's CLI as `archon`. */
function pasteIntoSh(
  { root, repo, archonHome }: ReturnType<typeof setUp>,
  line: string,
  cwd: string = repo
) {
  const bin = join(root, 'bin');
  mkdirSync(bin, { recursive: true });
  writeFileSync(join(bin, 'archon'), `#!/bin/sh\nexec '${process.execPath}' '${CLI_PATH}' "$@"\n`);
  chmodSync(join(bin, 'archon'), 0o755);
  return Bun.spawnSync(['sh', '-c', line], {
    cwd,
    env: {
      ...process.env,
      ...OPERATOR_ENV,
      DATABASE_URL: '',
      ARCHON_HOME: archonHome,
      ARCHON_TELEMETRY_DISABLED: '1',
      PATH: `${bin}${delimiter}${process.env.PATH ?? ''}`,
    },
    stdin: 'ignore',
  });
}

/** Run `archon workflow run --supersedes <id> --detach --json` through sh; the row it starts once paused. */
async function detachedRestart(
  setup: ReturnType<typeof setUp>,
  runId: string,
  cwd?: string
): Promise<Row | undefined> {
  const launched = pasteIntoSh(
    setup,
    `archon workflow run --supersedes ${runId} --detach --json`,
    cwd
  );
  const stdout = launched.stdout.toString();
  expect(launched.exitCode, launched.stderr.toString() + stdout).toBe(0);
  const ack = JSON.parse(stdout) as { ok?: boolean; runId?: string };
  expect(ack.ok).toBe(true);
  expect(ack.runId).toBeString();
  // The detached child runs on after the ack; it ends once the probe pauses at its node.
  let next: Row | undefined;
  for (let attempt = 0; attempt < 300; attempt++) {
    next = setup.rows().find(row => row.id === ack.runId);
    if (next?.status === 'paused') break;
    await Bun.sleep(100);
  }
  return next;
}

const restartLine = /with: (archon workflow run --supersedes \S+)$/m;

test.skipIf(process.platform === 'win32')(
  'the line resume prints for a run with no checkout starts it again from its record, pasted into sh',
  async () => {
    const setup = setUp();
    const { root, repo, source, archonHome, rows } = setup;
    // Started on a config and no item: only the run's own record holds the config.
    const config = restartConfig(root);
    const started = await startProbe(setup, { config: config.path });
    failBeforeCheckout(archonHome, started.id);

    const resume = await archon(archonHome, repo, ['resume', started.id]);
    expect(resume.status).not.toBe(0);
    const line = restartLine.exec(resume.output)?.[1];
    expect(line).toBe(`archon workflow run --supersedes ${started.id}`);

    const restarted = pasteIntoSh(setup, line ?? '');
    expect(restarted.exitCode, restarted.stderr.toString() + restarted.stdout.toString()).toBe(0);

    const next = rows().find(row => row.id !== started.id);
    expect(next).toMatchObject({
      workflow_name: '@restart-probe',
      status: 'paused',
      adopted_from_run_id: started.id,
    });
    const metadata = JSON.parse(next?.metadata ?? '{}') as {
      inputs?: Record<string, unknown>;
      continuation?: unknown;
      workflow_source?: { definitions?: unknown };
      run_config?: unknown;
    };
    expect(metadata.inputs?.note).toBe(NOTE);
    expect(metadata.continuation).toEqual({ mode: 'supersede' });
    expect(metadata.workflow_source?.definitions).toEqual({ from: 'source', root: source });
    expect(metadata.run_config).toMatchObject(config.carried(started.id));
    // The restart got the checkout the first start skipped: a worktree of its own.
    expect(next?.working_path).not.toBe(repo);
    expect(next?.working_path).toBeString();
  },
  60_000
);

test.skipIf(process.platform === 'win32')(
  'the same line with --detach, run in another project, starts the run from its record in the background',
  async () => {
    const setup = setUp();
    const { root, repo, source, archonHome } = setup;
    const config = restartConfig(root);
    const started = await startProbe(setup, { config: config.path });
    failBeforeCheckout(archonHome, started.id);
    const elsewhere = join(root, 'elsewhere');
    mkdirSync(elsewhere);
    writeFileSync(join(elsewhere, 'readme.md'), 'elsewhere\n');
    initRepo(elsewhere);
    const added = await captureWorkflowCommand(
      archonHome,
      host =>
        projectAddCommand(host, { path: elsewhere }).then(code => {
          if (code !== 0) throw new Error(`project add exited ${String(code)}`);
        }),
      OPERATOR_ENV
    );
    expect(added.status, added.output).toBe(0);

    const next = await detachedRestart(setup, started.id, elsewhere);
    expect(next).toMatchObject({
      workflow_name: '@restart-probe',
      status: 'paused',
      adopted_from_run_id: started.id,
      codebase_id: started.codebase_id,
    });
    const metadata = JSON.parse(next?.metadata ?? '{}') as {
      inputs?: Record<string, unknown>;
      continuation?: unknown;
      workflow_source?: { definitions?: unknown };
      run_config?: unknown;
    };
    expect(metadata.inputs?.note).toBe(NOTE);
    expect(metadata.continuation).toEqual({ mode: 'supersede' });
    expect(metadata.workflow_source?.definitions).toEqual({ from: 'source', root: source });
    expect(metadata.run_config).toMatchObject(config.carried(started.id));

    const abandon = await archon(archonHome, repo, ['abandon'], { run: next?.id ?? '' });
    expect(abandon.status, abandon.output).toBe(0);
  },
  60_000
);
test.skipIf(process.platform === 'win32')(
  "a restart of a stage that continued an ended run's checkout keeps its recorded config, in both forms",
  async () => {
    const setup = setUp();
    const { root, repo, archonHome, rows } = setup;
    // The run whose checkout the stage continued, on another assistant than the stage:
    // ended, its worktree still registered.
    const donorLayer = join(root, 'donor.yaml');
    writeFileSync(donorLayer, 'assistant: codex\n');
    const donor = await startProbe(setup, { 'no-worktree': undefined, config: donorLayer });
    const checkout = donor.working_path ?? '';
    endRun(archonHome, donor.id, 'completed');
    const handoff = {
      checkout_handoff: {
        runId: donor.id,
        branch: git(checkout, 'rev-parse', '--abbrev-ref', 'HEAD'),
        commit: git(checkout, 'rev-parse', 'HEAD'),
        lane: 'continue',
      },
    };
    // The stage's layer sets AI keys: a restart replays it with the AI configuration the
    // stage ran on, not the donor's.
    const layer = join(root, 'handoff.yaml');
    writeFileSync(layer, 'assistant: claude\nenv:\n  CONFIG_PROOF: handoff\n');
    const failedStage = async (): Promise<Row> => {
      const stage = await startProbe(setup, { config: layer });
      failBeforeCheckout(archonHome, stage.id, handoff);
      return stage;
    };

    const foreground = await failedStage();
    const restarted = await archon(archonHome, repo, ['run'], { supersedes: foreground.id });
    expect(restarted.status, restarted.output).toBe(0);
    const detached = await failedStage();
    const restarts = [
      [foreground, rows().find(row => row.adopted_from_run_id === donor.id)],
      [detached, await detachedRestart(setup, detached.id)],
    ] as const;
    for (const [stage, next] of restarts) {
      expect(next).toMatchObject({ status: 'paused', adopted_from_run_id: donor.id });
      const metadata = JSON.parse(next?.metadata ?? '{}');
      expect(metadata.run_config).toMatchObject({
        source: { label: `run ${stage.id} (handoff.yaml)` },
        keys: ['assistant', 'env.CONFIG_PROOF'],
      });
      expect(metadata.ai_configuration?.assistant).toBe('claude');
    }

    expect(JSON.parse(donor.metadata).ai_configuration?.assistant).toBe('codex');
    // An explicit --config is a fresh choice, and an override of the adopted run's AI
    // configuration.
    const overridden = await failedStage();
    const refused = await archon(archonHome, repo, ['run'], {
      supersedes: overridden.id,
      config: layer,
    });
    expect(refused.status).not.toBe(0);
    expect(refused.output).toContain('Cannot override AI configuration');
  },
  60_000
);

test('abandon and the resume refusal of a cancelled run print the line that starts it again on its item', async () => {
  const setup = setUp();
  const { repo, archonHome, rows } = setup;
  const started = await startProbe(setup, { item: 'issue-7' });
  expect(started.item_id).toBeString();

  const abandon = await archon(archonHome, repo, ['abandon'], { run: started.id });
  expect(abandon.status, abandon.output).toBe(0);
  const line = restartLine.exec(abandon.stdout)?.[1];
  expect(line).toBe(`archon workflow run --supersedes ${started.id}`);

  const resume = await archon(archonHome, repo, ['resume', started.id]);
  expect(resume.status).not.toBe(0);
  expect(restartLine.exec(resume.output)?.[1]).toBe(line);

  const restarted = await archon(archonHome, repo, ['run'], { supersedes: started.id });
  expect(restarted.status, restarted.output).toBe(0);
  const next = rows().find(row => row.id !== started.id);
  expect(next).toMatchObject({
    workflow_name: '@restart-probe',
    status: 'paused',
    adopted_from_run_id: started.id,
    item_id: started.item_id,
  });
  const metadata = JSON.parse(next?.metadata ?? '{}') as { inputs?: Record<string, unknown> };
  expect(metadata.inputs?.note).toBe(NOTE);
});

const PAIR = `name: "@restart-pair"
description: restart probe with several inputs
mutates_checkout: false
inputs:
  note: { required: true }
  round: { required: true }
  extra: { default: none }
nodes:
  - id: hold
    wait: { attention: hold, form: approval }
`;

/** Start `@restart-pair` with note and round, then abandon it: a terminal run to supersede. */
async function abandonedPair() {
  const { repo, source, archonHome, rows } = setUp();
  writeFileSync(join(source, '.archon', 'workflows', 'pair.yaml'), PAIR);
  const start = (workflow: string, values: Record<string, unknown>) =>
    archon(archonHome, repo, ['run', workflow], {
      'no-worktree': true,
      'workflow-source': source,
      ...values,
    });
  const first = await start('@restart-pair', { input: [`note=${NOTE}`, 'round=1'] });
  expect(first.status, first.output).toBe(0);
  const [started] = rows();
  if (!started) throw new Error('The first run left no row');
  const abandon = await archon(archonHome, repo, ['abandon'], { run: started.id });
  expect(abandon.status, abandon.output).toBe(0);
  const nextInputs = () => {
    const next = rows().find(row => row.id !== started.id);
    expect(next).toMatchObject({ status: 'paused', adopted_from_run_id: started.id });
    return (JSON.parse(next?.metadata ?? '{}') as { inputs?: Record<string, unknown> }).inputs;
  };
  return { started, start, nextInputs };
}

test('naming the same workflow with --supersedes starts from the recorded inputs, and each --input overrides one', async () => {
  const { started, start, nextInputs } = await abandonedPair();
  const restarted = await start('@restart-pair', {
    supersedes: started.id,
    input: ['round=2', 'extra=added'],
  });
  expect(restarted.status, restarted.output).toBe(0);
  expect(nextInputs()).toEqual({ note: NOTE, round: '2', extra: 'added' });
});

test('naming another workflow with --supersedes takes only the inputs typed for it', async () => {
  const { started, start, nextInputs } = await abandonedPair();
  // The probe declares no `round`: inheriting the pair's inputs would refuse this start.
  const other = await start('@restart-probe', { supersedes: started.id, input: ['note=x'] });
  expect(other.status, other.output).toBe(0);
  expect(nextInputs()).toEqual({ note: 'x' });
});

const TYPED = `name: "@restart-typed"
description: restart probe with typed inputs
mutates_checkout: false
inputs:
  count: { required: true }
  flag: { required: true }
nodes:
  - id: hold
    wait: { attention: hold, form: approval }
`;

test("a restart keeps the numbers and booleans a binding recorded as the run's inputs", async () => {
  const { repo, source, archonHome, rows } = setUp();
  writeFileSync(join(source, '.archon', 'workflows', 'typed.yaml'), TYPED);
  const first = await archon(archonHome, repo, ['run', '@restart-typed'], {
    'no-worktree': true,
    'workflow-source': source,
    input: ['count=7', 'flag=true'],
  });
  expect(first.status, first.output).toBe(0);
  const [started] = rows();
  if (!started) throw new Error('The first run left no row');
  // A binding start records the logical values beside the text map. The extra key stands
  // for one a newer binary writes: the restart must read past it.
  failBeforeCheckout(archonHome, started.id, {
    inputs_values: { count: 7, flag: true },
    written_by_a_newer_binary: { any: 'shape' },
  });

  const restarted = await archon(archonHome, repo, ['run'], { supersedes: started.id });
  expect(restarted.status, restarted.output).toBe(0);
  const next = rows().find(row => row.id !== started.id);
  expect(next).toMatchObject({ status: 'paused', adopted_from_run_id: started.id });
  expect(JSON.parse(next?.metadata ?? '{}')).toMatchObject({
    inputs: { count: '7', flag: 'true' },
    inputs_values: { count: 7, flag: true },
  });
});

/** Two registered git repositories under one scratch home. */
async function twoRepos() {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'archon-restart-')));
  tempRoots.push(root);
  const archonHome = join(root, 'home');
  const repos = [join(root, 'app'), join(root, 'other')];
  for (const repo of repos) {
    mkdirSync(join(repo, '.archon', 'workflows'), { recursive: true });
    writeFileSync(join(repo, '.archon', 'workflows', 'probe.yaml'), PROBE);
    initRepo(repo);
  }
  const added = await captureWorkflowCommand(
    archonHome,
    async host => {
      for (const path of repos) {
        const code = await projectAddCommand(host, { path });
        if (code !== 0) throw new Error(`project add ${path} exited ${String(code)}`);
      }
    },
    OPERATOR_ENV
  );
  expect(added.status, added.output).toBe(0);
  const [app = '', other = ''] = repos;
  return { app, other, archonHome, rows: () => readRows(archonHome) };
}

test("a restart invoked from another project starts in the run's project, on the base it started on", async () => {
  const { app, other, archonHome, rows } = await twoRepos();
  git(app, 'checkout', '-q', '-b', 'release-1');
  writeFileSync(join(app, 'release.txt'), 'release\n');
  git(app, 'add', '.');
  git(app, 'commit', '-qm', 'release');
  const releaseHead = git(app, 'rev-parse', 'HEAD');
  git(app, 'checkout', '-q', 'main');

  const first = await archon(archonHome, app, ['run', '@restart-probe'], {
    base: 'release-1',
    input: ['note=x'],
  });
  expect(first.status, first.output).toBe(0);
  const [started] = rows();
  if (!started) throw new Error('The first run left no row');
  failBeforeCheckout(archonHome, started.id);

  const restarted = await archon(archonHome, other, ['run'], { supersedes: started.id });
  expect(restarted.status, restarted.output).toBe(0);
  const next = rows().find(row => row.id !== started.id);
  expect(next).toMatchObject({ codebase_id: started.codebase_id, status: 'paused' });
  const metadata = JSON.parse(next?.metadata ?? '{}') as {
    workflow_source?: { definitions?: { from?: string; branch?: string } };
  };
  expect(metadata.workflow_source?.definitions).toMatchObject({
    from: 'base',
    branch: 'release-1',
  });
  // Its worktree is cut from the base, not from the project's default branch.
  git(next?.working_path ?? '', 'merge-base', '--is-ancestor', releaseHead, 'HEAD');
});

test('a restart of a stage that worked on a copy keeps the copy hand-off it was given', async () => {
  const { app, archonHome, rows } = await twoRepos();
  const first = await archon(archonHome, app, ['run', '@restart-probe'], {
    'no-worktree': true,
    input: ['note=x'],
  });
  expect(first.status, first.output).toBe(0);
  const [started] = rows();
  if (!started) throw new Error('The first run left no row');
  const handoff = {
    runId: '00000000-0000-4000-8000-000000000001',
    branch: 'main',
    commit: git(app, 'rev-parse', 'HEAD'),
    lane: 'copy',
  };
  failBeforeCheckout(archonHome, started.id, { checkout_handoff: handoff });

  const restarted = await archon(archonHome, app, ['run'], { supersedes: started.id });
  expect(restarted.status, restarted.output).toBe(0);
  const next = rows().find(row => row.id !== started.id);
  expect(next?.status).toBe('paused');
  expect(JSON.parse(next?.metadata ?? '{}')).toMatchObject({ checkout_handoff: handoff });
});
