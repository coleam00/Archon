// @archon-test-isolated
/**
 * A hand start on an item is cut from the item's landing branch, or that of the item it is
 * part of, unless `--base` names another; a read-only one in place only reads the branch: real SQLite and real git, every command in process.
 *
 * A start that runs cuts a real worktree, which takes seconds and several times longer on
 * Windows, so only one start per source of the base is run, as its `start execute` owner
 * would. The superseding start is only recorded: its launch already names the branch it will
 * be cut from. The `landing record --from` cases start no run; what that command creates is
 * `landing-operations.conformance`'s.
 */
import { afterAll, beforeAll, expect, spyOn, test } from 'bun:test';
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { WorkflowHost } from '@archon/core/workflows/host-store';
import { landingCreateCommand } from '@archon/core/workflows/item-landing';
import { removeTempTree } from '@archon/paths/test-utils';
import { registerLocalProject } from '@archon/core/handlers/register-local-project';
import { type CommandOutput, captureWorkflowCommandOutput } from '../test-support/command';
import { route, runRoute } from '../test-support/cli-route';
import { settle } from '../test-support/in-process-executor';
import * as workflowScope from '../workflow-scope';
import { operatorOperationCommand } from './operator-operations';
import { readArchonDb } from '../test-support/archon-db';

const scopeSpy = spyOn(workflowScope, 'readChatProjectScope').mockReturnValue(undefined);
// A suite run inside a workflow node inherits its run identity; the commands must not act
// as that node's caller.
const callerEnv: NodeJS.ProcessEnv = {
  WORKFLOW_ID: '',
  ARCHON_NODE_EXECUTION: '',
};
const savedEnv = Object.fromEntries(Object.keys(callerEnv).map(key => [key, process.env[key]]));

let root = '';
let projectRoot = '';
let archonHome = '';
let projectId = '';
let remote = '';
/** Another git directory, to start from with `--project`. */
let elsewhere = '';
/** Where a run of `base-proof` writes the base it was given and the branch it was cut from. */
let out = '';

/** One command in-process; its exit code, stdout (console and JSON lines) and stderr. */
function invoke(command: (host: WorkflowHost) => Promise<number | void>): Promise<CommandOutput> {
  return captureWorkflowCommandOutput(archonHome, command);
}

/** Make `item` part of `to` in the spec's project, as `archon link record` does. */
function partOf(item: string, to: string): Promise<CommandOutput> {
  return invoke(async host => {
    const codebase = await host.records.codebases.findCodebaseByDefaultCwd(projectRoot);
    if (!codebase) throw new Error('The project is not registered');
    return operatorOperationCommand(
      host,
      'linkRecord',
      { project: codebase.id, item, kind: 'part_of', to },
      true,
      callerEnv
    );
  });
}

/** The JSON a command printed, after asserting it exited 0. */
function succeeded(result: CommandOutput): unknown {
  expect(result.exitCode, result.stderr || result.stdout).toBe(0);
  return JSON.parse(result.stdout) as unknown;
}

function rows<T>(sql: string): T[] {
  return readArchonDb(archonHome, db => db.query<T, []>(sql).all());
}

function git(...args: string[]): string {
  const done = Bun.spawnSync(['git', '-c', 'user.name=t', '-c', 'user.email=t@t', ...args], {
    cwd: projectRoot,
  });
  expect(done.exitCode, done.stderr.toString()).toBe(0);
  return done.stdout.toString();
}

/** The commit `branch` is at on the remote, or empty when it is not there. */
const remoteSha = (branch: string) =>
  git('ls-remote', remote, `refs/heads/${branch}`).split('\t')[0];

/** `landing record` names its project, so it acts the same from any directory. */
function record(flags: Record<string, string>): Promise<CommandOutput> {
  return invoke(host =>
    operatorOperationCommand(
      host,
      'landingRecord',
      { project: projectId, ...flags },
      true,
      process.env,
      root
    )
  );
}

const startEnv = () => ({ ...callerEnv, DATABASE_URL: '', ARCHON_HOME: archonHome });

/** `workflow run` of `workflow` in the project from `cwd`: records the start, runs nothing. */
function recordStart(
  flags: string[],
  cwd = projectRoot,
  workflow = 'base-proof'
): Promise<CommandOutput> {
  return runRoute(startEnv(), cwd, route.run, [
    ...['workflow', 'run', '--workflow', workflow, '--project', projectId],
    ...['--message', 'go', '--no-follow', ...flags],
  ]);
}

/** Record a start and run it; what the run wrote: its base, and the branch it was cut from. */
async function cutFrom(flags: string[], cwd = projectRoot, workflow?: string): Promise<string> {
  writeFileSync(out, 'untouched');
  for (const step of [await recordStart(flags, cwd, workflow), ...(await settle(startEnv(), cwd))])
    expect(step.exitCode, step.stderr).toBe(0);
  return readFileSync(out, 'utf8').trim();
}

// The project is registered as `archon project add` does. Its remote has `main` and
// `feat/order`, which holds a file `main` does not; `WO-1` lands on `feat/order`, and
// `member` is part of `WO-1`.
beforeAll(async () => {
  Object.assign(process.env, callerEnv);
  root = realpathSync(mkdtempSync(join(tmpdir(), 'archon-item-landing-base-')));
  projectRoot = join(root, 'project');
  archonHome = join(root, 'home');
  remote = join(root, 'remote.git');
  elsewhere = join(root, 'elsewhere');
  out = join(root, 'base.out');
  mkdirSync(join(projectRoot, '.archon', 'workflows'), { recursive: true });
  git('init', '-q', '--initial-branch=main');
  git('init', '-q', elsewhere);
  git('init', '-q', '--bare', '--initial-branch=main', remote);
  writeFileSync(
    join(projectRoot, '.archon', 'workflows', 'base-proof.yaml'),
    `name: base-proof\ndescription: base proof.\nmutates_checkout: false\nnodes:\n  - id: base\n    bash: echo "$BASE_BRANCH $([ -f on-feat ] && echo from-feat || echo from-base)" > '${out}'\n`
  );
  writeFileSync(
    join(projectRoot, '.archon', 'workflows', 'in-place-proof.yaml'),
    `name: in-place-proof
description: in-place proof.
mutates_checkout: false
worktree: { enabled: false }
nodes:
  - id: base
    runtime: bun
    script: |
      import { existsSync, writeFileSync } from 'node:fs';
      import { item } from 'archon:script';
      const files = existsSync('on-feat') ? 'from-feat' : 'from-base';
      writeFileSync('${out}', [item()?.landing?.branch, process.env.BASE_BRANCH, files].join(' '));
`
  );
  git('add', '-A');
  git('commit', '-q', '-m', 'base');
  git('remote', 'add', 'origin', remote);
  git('push', '-q', 'origin', 'main');
  git('checkout', '-q', '-b', 'feat/order');
  writeFileSync(join(projectRoot, 'on-feat'), '');
  git('add', 'on-feat');
  git('commit', '-q', '-m', 'feat');
  git('push', '-q', 'origin', 'feat/order');
  git('checkout', '-q', 'main');
  const registered = await invoke(async host => {
    const added = await registerLocalProject(host.records.codebases, { path: projectRoot });
    if (added.status !== 'registered') throw new Error('project add refused');
    projectId = added.result.codebaseId;
  });
  expect(registered.exitCode, registered.stderr).toBe(0);
  succeeded(await record({ item: 'WO-1', branch: 'feat/order' }));
  succeeded(await partOf('member', 'WO-1'));
});

afterAll(async () => {
  await removeTempTree(root);
  scopeSpy.mockRestore();
  for (const [key, value] of Object.entries(savedEnv)) {
    if (value === undefined) Reflect.deleteProperty(process.env, key);
    else process.env[key] = value;
  }
});

test("a hand start on an item is cut from the item's landing branch", async () => {
  expect(await cutFrom(['--item', 'WO-1'])).toBe('feat/order from-feat');
}, 30_000);

test('a read-only hand start pinned in place runs on an item with a landing branch, and reads the branch', async () => {
  expect(await cutFrom(['--item', 'WO-1'], projectRoot, 'in-place-proof')).toBe(
    'feat/order feat/order from-base'
  );
}, 30_000);

test('--base names the branch a hand start is cut from, over the landing branch', async () => {
  expect(await cutFrom(['--item', 'WO-1', '--base', 'main'])).toBe('main from-base');
}, 30_000);

test('a hand start is cut from the landing branch of the item it is part of, and so is one that supersedes it', async () => {
  // `--project` selects the project apart from the directory: its item's branch applies.
  expect(await cutFrom(['--item', 'member'], elsewhere)).toBe('feat/order from-feat');

  // A start that supersedes a run on the item names no item and still takes its branch.
  const [memberRun] = rows<{ id: string }>(
    `SELECT r.id FROM remote_agent_workflow_runs r JOIN remote_agent_items i
       ON i.id = r.item_id WHERE i.key = 'member'`
  );
  const superseding = await recordStart(['--supersedes', memberRun?.id ?? '']);
  expect(superseding.exitCode, superseding.stderr).toBe(0);
  // Never run, so it stays admitted on `member`: no other test starts on that item.
  const [start] = rows<{ key: string; launch: string }>(
    `SELECT i.key, s.launch FROM remote_agent_resource_start_requests s JOIN remote_agent_items i
       ON i.id = s.item_id ORDER BY s.queue_position DESC LIMIT 1`
  );
  expect(start?.key).toBe('member');
  expect(JSON.parse(start?.launch ?? '{}')).toMatchObject({
    run: { adopted_from_run_id: memberRun?.id },
    execution: { isolation: { kind: 'worktree', landing: 'feat/order' } },
  });
}, 30_000);

test('a landing branch the remote does not have refuses the start before a worktree is cut, naming the command that creates it', async () => {
  succeeded(await record({ item: 'lonely', branch: 'feat/missing' }));
  succeeded(await partOf('lonely-member', 'lonely'));
  writeFileSync(out, 'untouched');
  const worktrees = git('worktree', 'list');
  // The refusal comes from the start or from its run.
  const steps = [
    await recordStart(['--item', 'lonely-member'], elsewhere),
    ...(await settle(startEnv(), elsewhere)),
  ];
  expect(steps.some(step => step.exitCode !== 0)).toBe(true);
  // It names the item that records the branch, and the project by id, which no other
  // project's name can make ambiguous.
  expect(steps.map(step => step.stderr).join('')).toContain(
    landingCreateCommand(projectId, 'lonely', 'feat/missing')
  );
  expect(git('worktree', 'list')).toBe(worktrees);
  expect(readFileSync(out, 'utf8')).toBe('untouched');
}, 30_000);

test("a start whose item's inherited landing branch ended while it waited is refused, and the restart it names runs on the base the item now takes", async () => {
  const { link } = succeeded(await partOf('moved', 'WO-1')) as { link: { id: string } };
  writeFileSync(out, 'untouched');
  const recorded = await recordStart(['--item', 'moved']);
  expect(recorded.exitCode, recorded.stderr).toBe(0);
  const operator = (operation: 'linkWithdraw' | 'runRestart', input: Record<string, string>) =>
    invoke(host => operatorOperationCommand(host, operation, input, true, callerEnv));
  succeeded(await operator('linkWithdraw', { link: link.id }));
  await settle(startEnv(), projectRoot);
  expect(readFileSync(out, 'utf8')).toBe('untouched');
  const [refused] = rows<{ id: string; status: string; metadata: string }>(
    `SELECT r.id, r.status, r.metadata FROM remote_agent_workflow_runs r JOIN remote_agent_items i
       ON i.id = r.item_id WHERE i.key = 'moved'`
  );
  if (refused?.status !== 'failed') throw new Error('Expected the start to be refused');
  expect(JSON.parse(refused.metadata).error).toEndWith(
    `archon workflow restart --run ${refused.id}`
  );

  succeeded(await operator('runRestart', { run: refused.id }));
  for (const step of await settle(startEnv(), projectRoot))
    expect(step.exitCode, step.stderr).toBe(0);
  expect(readFileSync(out, 'utf8').trim()).toBe('main from-base');
}, 30_000);

test('landing record --from pushes nothing when it cannot record the landing', async () => {
  // The file store cannot record a landing.
  const { item } = succeeded(await record({ item: 'on-database', branch: 'main' })) as {
    item: { projectKey: string };
  };
  const config = join(archonHome, 'config.yaml');
  writeFileSync(config, 'store: files\n');
  try {
    succeeded(
      await invoke(host =>
        operatorOperationCommand(host, 'projectAdd', { path: projectRoot }, true, callerEnv)
      )
    );
    // By key: the file store registers the project under another id.
    const onFiles = await record({
      project: item.projectKey,
      item: 'on-files',
      branch: 'feat/on-files',
      from: 'main',
    });
    expect(onFiles.exitCode).not.toBe(0);
    expect(`${onFiles.stdout}${onFiles.stderr}`).toContain('store: files');
  } finally {
    unlinkSync(config);
  }
  expect(remoteSha('feat/on-files')).toBe('');

  // A record the store would refuse is refused before anything is pushed.
  expect((await record({ item: '', branch: 'feat/no-item', from: 'main' })).exitCode).toBe(2);
  // A call from inside a node whose identity does not read is refused before the push.
  process.env.WORKFLOW_ID = 'run-1';
  let noIdentity: CommandOutput;
  try {
    noIdentity = await record({ item: 'fresh', branch: 'feat/no-identity', from: 'main' });
  } finally {
    process.env.WORKFLOW_ID = '';
  }
  expect(noIdentity.exitCode).not.toBe(0);
  expect(remoteSha('feat/no-item')).toBe('');
  expect(remoteSha('feat/no-identity')).toBe('');
});
