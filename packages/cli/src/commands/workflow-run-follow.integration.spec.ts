// @archon-test-isolated
// @archon-test-scheduled
// Scheduled: each case runs the CLI as a process, whose start runs in a detached executor.
/**
 * `archon workflow run` on a laptop with no server: the start goes through `runStart`, the CLI
 * drains it into a detached executor, and the command follows the run to its end and exits with
 * its result, which for a run its own `cancel:` node ended is success. `--no-follow` returns the run's id at once, Ctrl-C stops following without
 * touching the run, and `--no-queue` refuses a start its slot would queue. `workflow try` starts
 * from a local checkout through the same operation, and `workflow dry-run` writes no run. A node
 * whose command follows a start that waits for the node's own run gets a refusal, exit 2.
 */
import { afterEach, expect, test } from 'bun:test';
import { existsSync, mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { removeTempTree } from '@archon/paths/test-utils';
import { readArchonDb } from '../test-support/archon-db';

const CLI_PATH = resolve(import.meta.dir, '..', 'cli.ts');
const roots: string[] = [];

afterEach(async () => {
  for (const root of roots.splice(0)) await removeTempTree(root);
});

const workflow = (name: string, command: string, extra = ''): string => `name: ${name}
description: ${name}
mutates_checkout: false
${extra}nodes:
  - id: step
    bash: "${command}"
`;

interface Scratch {
  home: string;
  repo: string;
  env: Record<string, string>;
}

function scratch(): Scratch {
  const root = mkdtempSync(join(tmpdir(), 'archon-run-follow-'));
  roots.push(root);
  const repo = join(root, 'repo');
  const workflows = join(repo, '.archon', 'workflows');
  mkdirSync(workflows, { recursive: true });
  writeFileSync(join(workflows, 'ok.yaml'), workflow('ok', 'echo follow-$ARGUMENTS'));
  writeFileSync(
    join(workflows, 'ignored.yaml'),
    `${workflow('ignored', 'echo hello', 'deprecated: { message: Use ok instead. }\n')}    env: { R: dropped }\n`
  );
  writeFileSync(join(workflows, 'fails.yaml'), workflow('fails', 'exit 3'));
  writeFileSync(
    join(workflows, 'halts.yaml'),
    'name: halts\ndescription: halts\nmutates_checkout: false\nnodes:\n  - id: stop\n    cancel: ended by the test\n'
  );
  writeFileSync(join(workflows, 'slow.yaml'), workflow('slow', 'sleep 4; echo slow-done'));
  // One slot, so a second start queues behind the first.
  writeFileSync(
    join(workflows, 'slotted.yaml'),
    workflow('slotted', 'sleep 4', 'resource: follow-slot\n')
  );
  for (const args of [
    ['init', '-q', '-b', 'main'],
    ['add', '.'],
    ['-c', 'user.name=t', '-c', 'user.email=t@example.com', 'commit', '-qm', 'init'],
  ])
    expect(Bun.spawnSync(['git', ...args], { cwd: repo }).exitCode).toBe(0);
  const env = {
    // A suite run inside a workflow node inherits its run identity; no command here is a node.
    WORKFLOW_ID: '',
    ARCHON_NODE_EXECUTION: '',
    ARCHON_TRIGGER_HOST: '',
    DATABASE_URL: '',
    DEFAULT_AI_ASSISTANT: '',
    ARCHON_TELEMETRY_DISABLED: '1',
    ARCHON_HOME: join(root, 'home'),
  };
  return { home: env.ARCHON_HOME, repo, env };
}

function spawnCli(s: Scratch, args: string[], cwd = s.repo) {
  return Bun.spawn([process.execPath, CLI_PATH, ...args], {
    cwd,
    env: { ...process.env, ...s.env },
    stdin: 'ignore',
    stdout: 'pipe',
    stderr: 'pipe',
  });
}

async function cli(s: Scratch, args: string[], cwd = s.repo) {
  const child = spawnCli(s, args, cwd);
  const [exitCode, stdout, stderr] = await Promise.all([
    child.exited,
    new Response(child.stdout).text(),
    new Response(child.stderr).text(),
  ]);
  return { exitCode, stdout, stderr };
}

async function registered(s: Scratch): Promise<Scratch> {
  const added = await cli(s, ['project', 'add', '--path', s.repo, '--name', 'follow']);
  expect(added.exitCode).toBe(0);
  return s;
}

function runRows(s: Scratch): { id: string; status: string }[] {
  return readArchonDb(s.home, database =>
    database
      .query<{ id: string; status: string }, []>(
        'SELECT id, status FROM remote_agent_workflow_runs'
      )
      .all()
  );
}

async function runStatus(s: Scratch, id: string, until: (status: string) => boolean) {
  for (let waited = 0; waited < 30_000; waited += 100) {
    const status = runRows(s).find(row => row.id === id)?.status;
    if (status !== undefined && until(status)) return status;
    await Bun.sleep(100);
  }
  throw new Error(`run ${id} never reached the awaited status`);
}

const start = (name: string, ...more: string[]) => [
  ...['workflow', 'run', '--workflow', name, '--project', 'follow', '--no-worktree'],
  ...more,
];

test('follows a run to its end and exits with its result', async () => {
  const s = await registered(scratch());
  const ok = await cli(s, start('ok', '--message', 'here'));
  expect(ok.stdout).toContain('follow-here');
  expect(ok.stderr).not.toContain('is deprecated');
  expect(ok.exitCode).toBe(0);
  const fails = await cli(s, start('fails'));
  expect(fails.stderr).toMatch(/Workflow run \S+ failed/);
  expect(fails.exitCode).toBe(1);
  // A run its own `cancel:` node ended is not a failure of the command.
  const halts = await cli(s, start('halts'));
  expect(halts.stderr).toContain("Ended by the workflow at node 'stop': ended by the test");
  expect(halts.exitCode).toBe(0);
  expect(
    runRows(s)
      .map(row => row.status)
      .sort()
  ).toEqual(['cancelled', 'completed', 'failed']);
}, 90_000);

/**
 * A run of `outer` in the project's checkout, whose node starts `inner` there with `flags`. Each
 * needs the checkout to itself, or with `runLimit` only a place in that run limit.
 */
async function startedFromNode(flags: string, runLimit?: number) {
  const s = scratch();
  const workflows = join(s.repo, '.archon', 'workflows');
  const marker = join(s.repo, '..', 'inner-ran');
  const inner = `workflow run --workflow inner --project follow --no-worktree ${flags}`;
  const shared = runLimit === undefined ? '' : 'mutates_checkout: false\n';
  if (runLimit !== undefined) {
    mkdirSync(s.home, { recursive: true });
    writeFileSync(join(s.home, 'config.yaml'), `concurrency:\n  runs: ${String(runLimit)}\n`);
  }
  // No `timeout`: nothing but the refusal ends a start that waits for its caller.
  const node = (name: string, bash: string) =>
    `name: ${name}\ndescription: ${name}\n${shared}nodes:\n  - id: call\n    bash: |\n      ${bash}\n`;
  writeFileSync(join(workflows, 'inner.yaml'), node('inner', `touch '${marker}'`));
  writeFileSync(
    join(workflows, 'outer.yaml'),
    node(
      'outer',
      `'${process.execPath}' '${CLI_PATH}' ${inner} || { code=$?; echo "inner exited $code"; exit $code; }`
    )
  );
  const outer = await cli(await registered(s), start('outer'));
  const runs = () =>
    readArchonDb(s.home, database =>
      database
        .query<{ id: string; name: string; status: string }, []>(
          'SELECT id, workflow_name AS name, status FROM remote_agent_workflow_runs'
        )
        .all()
    );
  const outerId = runs().find(run => run.name === 'outer')?.id;
  if (outerId === undefined) throw new Error('outer never ran');
  return { s, outer, outerId, runs, marker };
}

test.each([
  ['the checkout', undefined, 'the checkout it needs'],
  ['the only place in the run limit', 1, 'the only place in the run limit (`concurrency.runs`)'],
])(
  'a node that follows a start waiting for %s its own run holds gets a refusal, and the start never runs',
  async (_what, runLimit, held) => {
    const { s, outer, outerId, runs, marker } = await startedFromNode('', runLimit);
    expect(outer.exitCode).toBe(1);
    const transcript = await cli(s, ['workflow', 'logs', outerId]);
    expect(transcript.stdout).toContain('inner exited 2');
    expect(transcript.stdout).toContain('The start would wait for itself');
    expect(transcript.stdout).toContain(`from inside run ${outerId}, which holds ${held}`);
    // Nothing is left for a later drain to start.
    const hostId = readArchonDb(s.home, database =>
      database
        .query<{ host_id: string }, []>(
          "SELECT host_id FROM remote_agent_resource_start_requests WHERE status = 'withdrawn'"
        )
        .get()
    )?.host_id;
    expect(hostId).toBeString();
    expect((await cli(s, ['trigger', 'drain', '--host', String(hostId)])).exitCode).toBe(0);
    expect(runs()).toEqual([{ id: outerId, name: 'outer', status: 'failed' }]);
    expect(existsSync(marker)).toBe(false);
  },
  90_000
);

test('a node that starts with --no-follow ends at once, and the start runs after its run ended', async () => {
  const { s, outer, runs, marker } = await startedFromNode('--no-follow');
  expect(outer.exitCode).toBe(0);
  for (let waited = 0; !existsSync(marker) && waited < 30_000; waited += 100) await Bun.sleep(100);
  const innerId = runs().find(run => run.name === 'inner')?.id;
  if (innerId === undefined) throw new Error('inner never ran');
  await runStatus(s, innerId, status => status === 'completed');
  const ended = readArchonDb(s.home, database =>
    database
      .query<{ inOrder: number }, []>(
        `SELECT i.started_at >= o.completed_at AS inOrder FROM remote_agent_workflow_runs i, remote_agent_workflow_runs o
          WHERE i.workflow_name = 'inner' AND o.workflow_name = 'outer'`
      )
      .get()
  );
  expect(ended?.inOrder).toBe(1);
}, 90_000);

test('--no-follow returns the run id once the start is admitted', async () => {
  const s = await registered(scratch());
  const started = await cli(s, start('slow', '--no-follow', '--json'));
  expect(started.exitCode).toBe(0);
  const result = JSON.parse(started.stdout) as { ok: boolean; status: string; runId: string };
  expect(result).toMatchObject({ ok: true, status: 'admitted' });
  // Returned while the run is still on its way: it has not completed yet.
  expect(runRows(s).find(row => row.id === result.runId)?.status).not.toBe('completed');
  await runStatus(s, result.runId, status => status === 'completed');
}, 90_000);

test('names an ignored key and the removal notice on stderr however it starts, and the run keeps the key', async () => {
  const s = await registered(scratch());
  const named = "Node 'step': unknown key 'env' will be ignored.";
  const notice =
    '`ignored` is deprecated and will be removed in an upcoming release. Use ok instead.';
  for (const flags of [[], ['--no-follow'], ['--json']]) {
    const started = await cli(s, start('ignored', ...flags));
    expect(started.exitCode).toBe(0);
    expect(started.stderr).toContain(named);
    expect(started.stderr.split(notice)).toHaveLength(2);
    if (!flags.includes('--json')) continue;
    const { runId } = JSON.parse(started.stdout) as { runId: string };
    await runStatus(s, runId, status => status === 'completed');
    const shown = await cli(s, ['workflow', 'get', runId, '--verbose']);
    expect(shown.stdout).toMatch(/Ignored keys \(1\):\n.*unknown key 'env'/);
    const read = await cli(s, ['workflow', 'get', runId, '--json']);
    expect(JSON.parse(read.stdout)).toMatchObject({
      ignoredKeys: [expect.stringContaining(named)],
    });
  }
}, 90_000);

test('Ctrl-C stops following and leaves the run running', async () => {
  const s = await registered(scratch());
  const child = spawnCli(s, start('slow'));
  let runId: string | undefined;
  for (let waited = 0; runId === undefined && waited < 30_000; waited += 100) {
    runId = runRows(s).find(row => row.status === 'running')?.id;
    await Bun.sleep(100);
  }
  expect(runId).toBeDefined();
  child.kill('SIGINT');
  expect(await child.exited).toBe(130);
  expect(await new Response(child.stderr).text()).toContain(`run ${runId} keeps running`);
  expect(runRows(s).find(row => row.id === runId)?.status).toBe('running');
  await runStatus(s, runId as string, status => status === 'completed');
}, 90_000);

test('--no-queue refuses a start its slot would queue, and leaves no queued request or its source', async () => {
  const s = await registered(scratch());
  const first = await cli(s, start('slotted', '--no-follow', '--json'));
  expect(JSON.parse(first.stdout)).toMatchObject({ ok: true, status: 'admitted' });
  const second = await cli(s, start('slotted', '--no-queue', '--json'));
  expect(second.exitCode).toBe(2);
  expect(JSON.parse(second.stdout)).toMatchObject({ ok: false, refusal: { code: 'refused' } });
  readArchonDb(s.home, database => {
    const queued = database
      .query<{ n: number }, []>(
        "SELECT COUNT(*) AS n FROM remote_agent_resource_start_requests WHERE status = 'queued'"
      )
      .get();
    expect(queued?.n).toBe(0);
    // The withdrawn start's captured source goes with it, as `start withdraw` releases it.
    const withdrawn = database
      .query<{ launch: string }, []>(
        "SELECT launch FROM remote_agent_resource_start_requests WHERE status = 'withdrawn'"
      )
      .all();
    expect(withdrawn).toHaveLength(1);
    const sourceRoot = JSON.parse(withdrawn[0]?.launch ?? '{}').run?.metadata?.workflow_source
      ?.root as string | undefined;
    expect(sourceRoot).toBeString();
    expect(existsSync(sourceRoot as string)).toBe(false);
  });
}, 90_000);

test('try starts from a local checkout that has the workflow, and refuses one that lacks it', async () => {
  const s = await registered(scratch());
  const draft = join(s.repo, '..', 'draft');
  mkdirSync(join(draft, '.archon', 'workflows'), { recursive: true });
  writeFileSync(
    join(draft, '.archon', 'workflows', 'draft.yaml'),
    workflow('draft', 'echo drafted')
  );
  const tried = await cli(s, [
    ...['workflow', 'try', '--workflow', 'draft', '--project', 'follow', '--no-worktree'],
    ...['--source', draft],
  ]);
  expect(tried.stdout).toContain('drafted');
  expect(tried.exitCode).toBe(0);
  // `ok` lives in the project, not in the draft source, so the drain refuses it. The refusal
  // names the source, not the project's workflow list, and no drain log line precedes it.
  const refused = await cli(s, [
    ...['workflow', 'try', '--workflow', 'ok', '--project', 'follow', '--no-worktree'],
    ...['--source', draft],
  ]);
  expect(refused.exitCode).toBe(2);
  expect(refused.stderr).toContain('is not in the workflow source');
  expect(refused.stderr).not.toContain('archon workflow list');
  expect(refused.stderr).not.toContain('start_failed');
}, 90_000);

test('dry-run traces a workflow and writes no run', async () => {
  const s = await registered(scratch());
  const traced = await cli(s, [
    'workflow',
    'dry-run',
    'ok',
    '--message',
    'x',
    '--default-stubs',
    '--json',
  ]);
  expect(traced.exitCode).toBe(0);
  expect(runRows(s)).toEqual([]);
}, 90_000);

test('the old positional form and the removed flags are refused as unknown', async () => {
  const s = scratch();
  const positional = await cli(s, ['workflow', 'run', 'ok']);
  expect(positional.exitCode).toBe(1);
  expect(positional.stderr).toContain("'ok' does not apply to this command.");
  for (const flag of ['--dry-run', '--detach', '--no-wait', '--folder', '--workflow-source=.'])
    expect((await cli(s, ['workflow', 'run', '--workflow', 'ok', flag])).exitCode).toBe(1);
}, 90_000);
