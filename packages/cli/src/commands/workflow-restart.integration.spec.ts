// @archon-test-isolated
// @archon-test-scheduled
// Scheduled: its restarts run the CLI through sh and as detached children, past the 10 s budget.
/**
 * A run that failed before its checkout was prepared, and a run that was abandoned, are
 * refused by `workflow resume` with a line that starts it again; abandon prints it too.
 * Starting and ending runs routes in this process against real git and real SQLite in a
 * scratch home, and a start's `start execute` runs here too (`in-process-executor`). Every
 * restart runs `archon workflow restart` through `sh -c`, with an `archon` on PATH that is
 * this checkout's CLI, since a restart detaches its run's process: the line an operator
 * pastes is what these cases prove.
 */
import { afterEach, expect, test } from 'bun:test';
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
import { captureCommand } from '../test-support/command';
import { createCliWorkflowHost } from '../utils/workflow-host';
import { type CliRoute, route, runRoute, workflowRoute } from '../test-support/cli-route';
import { settle } from '../test-support/in-process-executor';
import { unservedCommand } from '../routes/context';
import { loadWorkflowCommands } from '../routes/workflow';
import { runWorkflowTry } from '../routes/workflow-run';
import { registerLocalProject } from '@archon/core/handlers/register-local-project';
import { readArchonDb, writeArchonDb } from '../test-support/archon-db';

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

/** The environment of every command these cases run in this process, under `archonHome`. */
function operatorEnv(archonHome: string): NodeJS.ProcessEnv {
  return { ...OPERATOR_ENV, ARCHON_HOME: archonHome, DATABASE_URL: '' };
}

// `workflow resume` and `workflow abandon` are operations; dispatch selects them by their flags.
const operation = workflowRoute(unservedCommand);
// `workflow try` is routed before the project gate, as the CLI's dispatch does.
const tryRoute: CliRoute = async ctx => runWorkflowTry(await loadWorkflowCommands(ctx));

/** One `archon workflow <resume|abandon> --run <id>` invocation, routed in this process. */
async function archon(archonHome: string, cwd: string, subcommand: string, runId: string) {
  const result = await runRoute(operatorEnv(archonHome), cwd, operation, [
    ...['workflow', subcommand, '--run', runId],
  ]);
  return { ...result, output: result.stdout + result.stderr };
}

/**
 * `archon workflow <run|try> <flags> --no-follow` in `cwd`, then the `start execute` of the
 * start it handed off: the run executes here until it pauses or ends.
 */
async function start(archonHome: string, cwd: string, subcommand: 'run' | 'try', flags: string[]) {
  const started = await runRoute(
    operatorEnv(archonHome),
    cwd,
    subcommand === 'try' ? tryRoute : route.run,
    ['workflow', subcommand, ...flags, '--no-follow']
  );
  expect(started.exitCode, started.stderr).toBe(0);
  for (const executed of await settle(operatorEnv(archonHome), cwd))
    expect(executed.exitCode, executed.stderr).toBe(0);
}

/**
 * Register `path` as a project under `archonHome`, as `project add` does; its id. The
 * provider registry is left as the routes registered it, once for the process.
 */
async function addProject(archonHome: string, path: string): Promise<string> {
  let codebaseId = '';
  const added = await captureCommand(operatorEnv(archonHome), async () => {
    const host = await createCliWorkflowHost();
    const registered = await registerLocalProject(host.records.codebases, { path });
    if (registered.status !== 'registered') throw new Error(`project add ${path} refused`);
    codebaseId = registered.result.codebaseId;
  });
  expect(added.status, added.output).toBe(0);
  return codebaseId;
}

function readRows(archonHome: string): Row[] {
  return readArchonDb(archonHome, database =>
    database
      .query<Row, []>(
        'SELECT id, workflow_name, status, working_path, adopted_from_run_id, item_id, codebase_id, metadata FROM remote_agent_workflow_runs ORDER BY started_at, rowid'
      )
      .all()
  );
}

/** End a run as `status` now, keeping its checkout. */
function endRun(archonHome: string, id: string, status: string): void {
  writeArchonDb(archonHome, database =>
    database
      .query(
        "UPDATE remote_agent_workflow_runs SET status = ?, completed_at = datetime('now') WHERE id = ?"
      )
      .run(status, id)
  );
}

// What a start whose worktree could not be prepared leaves: failed, with no working path.
function failBeforeCheckout(
  archonHome: string,
  id: string,
  metadataPatch: Record<string, unknown> = {}
): void {
  writeArchonDb(archonHome, database => {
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
  });
}

/** A registered git repo, a definitions source holding the probe and a scratch home. */
async function setUp() {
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
  const project = await addProject(archonHome, repo);
  const rows = () => readRows(archonHome);
  return { root, repo, project, source, archonHome, rows };
}

/**
 * A run config layer file, and what a restart of a run started with it records: `workflow run`
 * sends the file's layer inline.
 */
function restartConfig(root: string) {
  const path = join(root, 'restart.yaml');
  writeFileSync(path, 'env:\n  CONFIG_PROOF: restart\n');
  const carried = (runId: string) => ({
    source: { label: `run ${runId} (inline)` },
    keys: ['env.CONFIG_PROOF'],
  });
  return { path, carried };
}

type Setup = Awaited<ReturnType<typeof setUp>>;

/**
 * Start the probe from the definitions source, in place unless `worktree`, with `flags`; it
 * ends paused at its only node with no live owner.
 */
async function startProbe(
  { repo, project, source, archonHome, rows }: Setup,
  flags: string[] = [],
  worktree = false
): Promise<Row> {
  const before = new Set(
    existsSync(join(archonHome, 'archon.db')) ? rows().map(row => row.id) : []
  );
  await start(archonHome, repo, 'try', [
    ...['--workflow', '@restart-probe', '--project', project, '--source', source],
    ...['--message', 'the message', '--input', `note=${NOTE}`],
    ...(worktree ? [] : ['--no-worktree']),
    ...flags,
  ]);
  const started = rows().find(row => !before.has(row.id));
  if (!started) throw new Error('The probe left no row');
  return started;
}

/** A scratch root and home, the repository commands run in by default, and the home's runs. */
interface Sandbox {
  root: string;
  repo: string;
  archonHome: string;
  rows: () => Row[];
}

/** Run a command line through `sh -c` in `cwd`, with this checkout's CLI as `archon`. */
function pasteIntoSh({ root, repo, archonHome }: Sandbox, line: string, cwd: string = repo) {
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

/**
 * Run `line` (`archon workflow restart --run <id>`) with `--json` through sh; the row it starts
 * once paused.
 */
async function restartFromSh(setup: Sandbox, line: string, cwd?: string): Promise<Row | undefined> {
  const launched = pasteIntoSh(setup, `${line} --json`, cwd);
  const stdout = launched.stdout.toString();
  expect(launched.exitCode, launched.stderr.toString() + stdout).toBe(0);
  const ack = JSON.parse(stdout) as { ok?: boolean; runs?: { newRunId?: string }[] };
  expect(ack.ok).toBe(true);
  const newRunId = ack.runs?.[0]?.newRunId;
  expect(newRunId).toBeString();
  // The restart's run executes in a detached process; it ends once the probe pauses at its node.
  let next: Row | undefined;
  for (let attempt = 0; attempt < 300; attempt++) {
    next = setup.rows().find(row => row.id === newRunId);
    if (next?.status === 'paused') break;
    await Bun.sleep(100);
  }
  return next;
}

const restartCommand = (runId: string) => `archon workflow restart --run ${runId}`;

// Abandon prints the command on its own line; a resume refusal spells it in its CLI aside.
const restartLine = /(archon workflow restart --run [^\s`]+)/;

test.skipIf(process.platform === 'win32')(
  'the line resume prints for a run with no checkout starts it again from its record, pasted into sh',
  async () => {
    const setup = await setUp();
    const { root, repo, source, archonHome } = setup;
    // Started on a config and no item: only the run's own record holds the config.
    const config = restartConfig(root);
    const started = await startProbe(setup, ['--config', config.path]);
    failBeforeCheckout(archonHome, started.id);

    const resume = await archon(archonHome, repo, 'resume', started.id);
    expect(resume.exitCode).not.toBe(0);
    const line = restartLine.exec(resume.output)?.[1];
    expect(line).toBe(restartCommand(started.id));

    const next = await restartFromSh(setup, line ?? '');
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
  'the same line, run in another project, starts the run from its record in its own project',
  async () => {
    const setup = await setUp();
    const { root, repo, source, archonHome } = setup;
    const config = restartConfig(root);
    const started = await startProbe(setup, ['--config', config.path]);
    failBeforeCheckout(archonHome, started.id);
    const elsewhere = join(root, 'elsewhere');
    mkdirSync(elsewhere);
    writeFileSync(join(elsewhere, 'readme.md'), 'elsewhere\n');
    initRepo(elsewhere);
    await addProject(archonHome, elsewhere);

    const next = await restartFromSh(setup, restartCommand(started.id), elsewhere);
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

    const abandon = await archon(archonHome, repo, 'abandon', next?.id ?? '');
    expect(abandon.exitCode, abandon.output).toBe(0);
  },
  60_000
);
test.skipIf(process.platform === 'win32')(
  "a restart of a stage that continued an ended run's checkout continues it again, with its recorded config",
  async () => {
    const setup = await setUp();
    const { root, archonHome } = setup;
    // The run whose checkout the stage continued, on another assistant than the stage:
    // ended, its worktree still registered.
    const donorLayer = join(root, 'donor.yaml');
    writeFileSync(donorLayer, 'assistant: codex\n');
    const donor = await startProbe(setup, ['--config', donorLayer], true);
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
    const stage = await startProbe(setup, ['--config', layer]);
    failBeforeCheckout(archonHome, stage.id, handoff);

    const next = await restartFromSh(setup, restartCommand(stage.id));
    expect(next).toMatchObject({ status: 'paused', adopted_from_run_id: donor.id });
    const metadata = JSON.parse(next?.metadata ?? '{}');
    expect(metadata.run_config).toMatchObject({
      source: { label: `run ${stage.id} (inline)` },
      keys: ['assistant', 'env.CONFIG_PROOF'],
    });
    expect(metadata.ai_configuration?.assistant).toBe('claude');
    expect(metadata.continuation).toEqual({ mode: 'adopt' });

    expect(JSON.parse(donor.metadata).ai_configuration?.assistant).toBe('codex');
  },
  60_000
);

test('abandon and the resume refusal of a cancelled run print the line that starts it again on its item', async () => {
  const setup = await setUp();
  const { repo, archonHome } = setup;
  const started = await startProbe(setup, ['--item', 'issue-7']);
  expect(started.item_id).toBeString();

  const abandon = await archon(archonHome, repo, 'abandon', started.id);
  expect(abandon.exitCode, abandon.output).toBe(0);
  const line = restartLine.exec(abandon.stdout)?.[1];
  expect(line).toBe(restartCommand(started.id));

  const resume = await archon(archonHome, repo, 'resume', started.id);
  expect(resume.exitCode).not.toBe(0);
  expect(restartLine.exec(resume.output)?.[1]).toBe(line);

  const next = await restartFromSh(setup, line ?? '');
  expect(next).toMatchObject({
    workflow_name: '@restart-probe',
    status: 'paused',
    adopted_from_run_id: started.id,
    item_id: started.item_id,
  });
  const metadata = JSON.parse(next?.metadata ?? '{}') as { inputs?: Record<string, unknown> };
  expect(metadata.inputs?.note).toBe(NOTE);
});

const TYPED = `name: "@restart-typed"
description: restart probe with typed inputs
mutates_checkout: false
inputs:
  count: { required: true }
  flag: { required: true }
  mode: { default: fast }
nodes:
  - id: hold
    wait: { attention: hold, form: approval }
`;

test("a restart keeps the numbers and booleans a binding recorded as the run's inputs, and which were given", async () => {
  const setup = await setUp();
  const { repo, project, source, archonHome, rows } = setup;
  writeFileSync(join(source, '.archon', 'workflows', 'typed.yaml'), TYPED);
  await start(archonHome, repo, 'try', [
    ...['--workflow', '@restart-typed', '--project', project, '--source', source],
    ...['--no-worktree', '--input', 'count=7', '--input', 'flag=true'],
  ]);
  const [started] = rows();
  if (!started) throw new Error('The first run left no row');
  // A binding start records the logical values beside the text map. The extra key stands
  // for one a newer binary writes: the restart must read past it.
  failBeforeCheckout(archonHome, started.id, {
    inputs_values: { count: 7, flag: true, mode: 'fast' },
    written_by_a_newer_binary: { any: 'shape' },
  });

  // The restart replays the recorded default, not the one the workflow has now.
  writeFileSync(join(source, '.archon', 'workflows', 'typed.yaml'), TYPED.replace('fast', 'slow'));
  const next = await restartFromSh(setup, restartCommand(started.id));
  expect(next).toMatchObject({ status: 'paused', adopted_from_run_id: started.id });
  expect(JSON.parse(next?.metadata ?? '{}')).toMatchObject({
    inputs: { count: '7', flag: 'true', mode: 'fast' },
    inputs_values: { count: 7, flag: true, mode: 'fast' },
    dispatch: { supplied_inputs: ['count', 'flag'] },
  });
});

test('superseding a restart of a run that recorded no given inputs takes the default the workflow has now', async () => {
  const setup = await setUp();
  const { repo, project, source, archonHome, rows } = setup;
  const write = (mode: string) =>
    writeFileSync(
      join(source, '.archon', 'workflows', 'typed.yaml'),
      TYPED.replaceAll('{ required: true }', '{}').replace('fast', mode)
    );
  const flags = ['--workflow', '@restart-typed', '--project', project, '--source', source];
  write('fast');
  await start(archonHome, repo, 'try', [...flags, '--no-worktree']);
  const [older] = rows();
  if (!older) throw new Error('The first run left no row');
  // What an older binary recorded of a run it dispatched with nothing supplied.
  failBeforeCheckout(archonHome, older.id, { given_inputs: undefined });
  expect(JSON.parse(rows()[0]?.metadata ?? '{}')).not.toHaveProperty('given_inputs');

  write('slow');
  const restarted = await restartFromSh(setup, restartCommand(older.id));
  expect(JSON.parse(restarted?.metadata ?? '{}').inputs).toEqual({ mode: 'fast' });
  endRun(archonHome, restarted?.id ?? '', 'failed');
  await start(archonHome, repo, 'try', [
    ...[...flags, '--no-worktree', '--supersedes', restarted?.id ?? ''],
  ]);
  expect(JSON.parse(rows().at(-1)?.metadata ?? '{}').inputs).toEqual({ mode: 'slow' });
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
  const [app = '', other = ''] = repos;
  const appId = await addProject(archonHome, app);
  await addProject(archonHome, other);
  const rows = () => readRows(archonHome);
  return { app, appId, other, archonHome, rows, sandbox: { root, repo: app, archonHome, rows } };
}

test("a restart invoked from another project starts in the run's project, on the base it started on", async () => {
  const { app, appId, other, archonHome, rows, sandbox } = await twoRepos();
  git(app, 'checkout', '-q', '-b', 'release-1');
  writeFileSync(join(app, 'release.txt'), 'release\n');
  git(app, 'add', '.');
  git(app, 'commit', '-qm', 'release');
  const releaseHead = git(app, 'rev-parse', 'HEAD');
  git(app, 'checkout', '-q', 'main');

  await start(archonHome, app, 'run', [
    ...['--workflow', '@restart-probe', '--project', appId],
    ...['--base', 'release-1', '--input', 'note=x'],
  ]);
  const [started] = rows();
  if (!started) throw new Error('The first run left no row');
  failBeforeCheckout(archonHome, started.id);

  const next = await restartFromSh(sandbox, restartCommand(started.id), other);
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
  const { app, appId, archonHome, rows, sandbox } = await twoRepos();
  await start(archonHome, app, 'run', [
    ...['--workflow', '@restart-probe', '--project', appId, '--no-worktree', '--input', 'note=x'],
  ]);
  const [started] = rows();
  if (!started) throw new Error('The first run left no row');
  const handoff = {
    runId: '00000000-0000-4000-8000-000000000001',
    branch: 'main',
    commit: git(app, 'rev-parse', 'HEAD'),
    lane: 'copy',
  };
  failBeforeCheckout(archonHome, started.id, { checkout_handoff: handoff });

  const next = await restartFromSh(sandbox, restartCommand(started.id));
  expect(next?.status).toBe('paused');
  expect(JSON.parse(next?.metadata ?? '{}')).toMatchObject({ checkout_handoff: handoff });
});
