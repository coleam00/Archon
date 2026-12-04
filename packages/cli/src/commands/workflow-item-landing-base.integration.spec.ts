// @archon-test-isolated
/**
 * A hand start on an item is cut from the item's landing branch unless `--base` names
 * another, and `workflow landing` creates that branch on the remote: real SQLite and real
 * git, every command in process. Apart from the other item commands because each start cuts
 * a real worktree.
 */
import { afterAll, beforeAll, expect, mock, spyOn, test } from 'bun:test';
import { Database } from 'bun:sqlite';
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { WorkflowHost } from '@archon/core/workflows/host-store';
import { landingCreateCommand } from '@archon/core/workflows/item-landing';
import { removeTempTree } from '@archon/paths/test-utils';
import { type CommandOutput, captureWorkflowCommandOutput } from '../test-support/command';
import * as workflowScope from '../workflow-scope';
import { projectAddCommand } from './project';
import { workflowLandingCommand } from './workflow-landing';
import { workflowLinkCommand } from './workflow-link';
import { workflowRunCommand } from './workflow-run-owned';

mock.module('@archon/core/services/title-generator', () => ({
  generateAndSetTitle: async (): Promise<void> => undefined,
}));

const scopeSpy = spyOn(workflowScope, 'readChatProjectScope').mockReturnValue(undefined);
// A suite run inside a workflow node inherits its run identity; the commands must not act
// as that node's caller. Forge credentials from the operator's shell must not reach the
// host either: a GitHub App id without its key fails host setup.
const callerEnv: NodeJS.ProcessEnv = {
  WORKFLOW_ID: '',
  ARCHON_NODE_EXECUTION: '',
  GITHUB_TOKEN: '',
  GH_TOKEN: '',
  GITHUB_APP_ID: '',
  GITHUB_APP_PRIVATE_KEY: '',
  GITHUB_APP_PRIVATE_KEY_PATH: '',
};
const savedEnv = Object.fromEntries(Object.keys(callerEnv).map(key => [key, process.env[key]]));

let root = '';
let projectRoot = '';
let archonHome = '';
let database = '';

/** One command in-process; its exit code, stdout (console and JSON lines) and stderr. */
function invoke(command: (host: WorkflowHost) => Promise<number | void>): Promise<CommandOutput> {
  return captureWorkflowCommandOutput(archonHome, command);
}

/** The JSON a command printed, after asserting it exited 0. */
function succeeded(result: CommandOutput): unknown {
  expect(result.exitCode, result.stderr || result.stdout).toBe(0);
  return JSON.parse(result.stdout) as unknown;
}

function rows<T>(sql: string): T[] {
  const db = new Database(database, { readonly: true });
  try {
    return db.query<T, []>(sql).all();
  } finally {
    db.close();
  }
}

// One real `workflow run --item` registers the project as the CLI does.
beforeAll(async () => {
  Object.assign(process.env, callerEnv);
  root = realpathSync(mkdtempSync(join(tmpdir(), 'archon-item-landing-base-')));
  projectRoot = join(root, 'project');
  archonHome = join(root, 'home');
  database = join(archonHome, 'archon.db');
  mkdirSync(join(projectRoot, '.archon', 'workflows'), { recursive: true });
  writeFileSync(
    join(projectRoot, '.archon', 'workflows', 'item-proof.yaml'),
    'name: item-proof\ndescription: item proof.\nmutates_checkout: false\nnodes:\n  - id: done\n    bash: echo done\n'
  );
  expect(Bun.spawnSync(['git', 'init', '-q'], { cwd: projectRoot }).exitCode).toBe(0);
  const registered = await invoke(host =>
    workflowRunCommand(host, projectRoot, 'item-proof', 'go', { noWorktree: true, item: 'item-1' })
  );
  expect(registered.exitCode, registered.stderr).toBe(0);
});

afterAll(async () => {
  await removeTempTree(root);
  scopeSpy.mockRestore();
  for (const [key, value] of Object.entries(savedEnv)) {
    if (value === undefined) Reflect.deleteProperty(process.env, key);
    else process.env[key] = value;
  }
});

test('a hand start on an item is cut from its landing branch unless --base names another', async () => {
  const out = join(root, 'base.out');
  const git = (args: string[]) => {
    const done = Bun.spawnSync(['git', '-c', 'user.name=t', '-c', 'user.email=t@t', ...args], {
      cwd: projectRoot,
    });
    expect(done.exitCode, done.stderr.toString()).toBe(0);
  };
  // A remote with `main` and `feat/order`, which holds a file `main` does not.
  const remote = join(root, 'remote.git');
  expect(
    Bun.spawnSync(['git', 'init', '-q', '--bare', '--initial-branch=main', remote]).exitCode
  ).toBe(0);
  writeFileSync(
    join(projectRoot, '.archon', 'workflows', 'base-proof.yaml'),
    `name: base-proof\ndescription: base proof.\nmutates_checkout: false\nnodes:\n  - id: base\n    bash: echo "$BASE_BRANCH $([ -f on-feat ] && echo from-feat || echo from-base)" > '${out}'\n`
  );
  git(['add', '-A']);
  git(['commit', '-q', '-m', 'base']);
  git(['branch', '-M', 'main']);
  git(['remote', 'add', 'origin', remote]);
  git(['push', '-q', 'origin', 'main']);
  git(['checkout', '-q', '-b', 'feat/order']);
  writeFileSync(join(projectRoot, 'on-feat'), '');
  git(['add', 'on-feat']);
  git(['commit', '-q', '-m', 'feat']);
  git(['push', '-q', 'origin', 'feat/order']);
  git(['checkout', '-q', 'main']);

  const landing = (item: string, branch: string) =>
    invoke(host => workflowLandingCommand(host, projectRoot, { item, branch }, true, callerEnv));
  expect(succeeded(await landing('WO-1', 'feat/order'))).toMatchObject({ branch: 'feat/order' });
  succeeded(
    await invoke(host =>
      workflowLinkCommand(
        host,
        projectRoot,
        { item: 'member', kind: 'part_of', to: 'WO-1' },
        true,
        callerEnv
      )
    )
  );
  const start = (
    options: Parameters<typeof workflowRunCommand>[4] & { item: string },
    cwd = projectRoot
  ) => invoke(host => workflowRunCommand(host, cwd, 'base-proof', 'go', options));
  const started = await start({ item: 'member' });
  expect(started.exitCode, started.stderr).toBe(0);
  expect(readFileSync(out, 'utf8').trim()).toBe('feat/order from-feat');
  const flagged = await start({ item: 'member', baseBranch: 'main' });
  expect(flagged.exitCode, flagged.stderr).toBe(0);
  expect(readFileSync(out, 'utf8').trim()).toBe('main from-base');

  // A start that supersedes a run on the item names no item and still takes its branch.
  const [memberRun] = rows<{ id: string }>(
    `SELECT r.id FROM remote_agent_workflow_runs r JOIN remote_agent_items i
         ON i.id = r.item_id WHERE i.key = 'member' ORDER BY r.rowid DESC LIMIT 1`
  );
  const superseding = await invoke(host =>
    workflowRunCommand(host, projectRoot, 'base-proof', 'go', {
      supersedesRunId: memberRun?.id,
    })
  );
  expect(superseding.exitCode, superseding.stderr).toBe(0);
  expect(readFileSync(out, 'utf8').trim()).toBe('feat/order from-feat');

  // `--project` selects the project apart from the directory: its item's branch applies.
  const elsewhere = join(root, 'elsewhere');
  mkdirSync(elsewhere);
  expect(Bun.spawnSync(['git', 'init', '-q'], { cwd: elsewhere }).exitCode).toBe(0);
  const [selected] = rows<{ id: string }>('SELECT id FROM remote_agent_codebases');
  const projected = await start(
    { item: 'member', codebaseId: selected?.id, discoveryCwd: projectRoot },
    elsewhere
  );
  expect(projected.exitCode, projected.stderr).toBe(0);
  expect(readFileSync(out, 'utf8').trim()).toBe('feat/order from-feat');

  // An in-place run cannot be cut from the landing branch, so it is refused before it runs.
  writeFileSync(out, 'untouched');
  const inPlace = await start({ item: 'member', noWorktree: true });
  expect(inPlace.exitCode).not.toBe(0);
  expect(inPlace.stderr).toContain('would work in place');
  expect(readFileSync(out, 'utf8')).toBe('untouched');

  // A branch the remote does not have refuses the start before a worktree is cut.
  writeFileSync(out, 'untouched');
  succeeded(await landing('lonely', 'feat/missing'));
  const worktrees = () =>
    Bun.spawnSync(['git', 'worktree', 'list'], { cwd: projectRoot }).stdout.toString();
  const before = worktrees();
  const refused = await start({ item: 'lonely' });
  expect(refused.exitCode).not.toBe(0);
  expect(refused.stderr).toContain("'feat/missing' is not on remote 'origin'");
  const [{ default_cwd: checkout } = { default_cwd: '' }] = rows<{ default_cwd: string }>(
    'SELECT default_cwd FROM remote_agent_codebases'
  );
  // Built by the same function, so a checkout path that needs quoting (Windows, a space)
  // matches; the core test proves the quoting survives a shell.
  const createCommand = landingCreateCommand('lonely', 'feat/missing', checkout);
  expect(createCommand).toContain('--item lonely --branch feat/missing --from <start-point>');
  expect(refused.stderr).toContain(createCommand);
  expect(worktrees()).toBe(before);
  expect(readFileSync(out, 'utf8')).toBe('untouched');
  // A member's refusal names the item that records the branch, and a start made from
  // another directory with `--project` still names the selected project's checkout.
  succeeded(
    await invoke(host =>
      workflowLinkCommand(
        host,
        projectRoot,
        { item: 'lonely-member', kind: 'part_of', to: 'lonely' },
        true,
        callerEnv
      )
    )
  );
  const memberRefused = await start(
    { item: 'lonely-member', codebaseId: selected?.id, discoveryCwd: projectRoot },
    elsewhere
  );
  expect(memberRefused.exitCode).not.toBe(0);
  expect(memberRefused.stderr).toContain(createCommand);

  // The command it names creates the branch from the start point; runs are cut from it.
  const remoteSha = (branch: string) =>
    Bun.spawnSync(['git', 'ls-remote', remote, `refs/heads/${branch}`])
      .stdout.toString()
      .split('\t')[0];
  // Run from the directory the printed `--cwd` names, as the command would be.
  const create = (item: string, branch: string, from: string) =>
    invoke(host => workflowLandingCommand(host, checkout, { item, branch, from }, true, callerEnv));
  expect(succeeded(await create('lonely', 'feat/missing', 'feat/order'))).toMatchObject({
    branch: 'feat/missing',
    create: { remote: 'origin', status: 'created', commit: remoteSha('feat/order') },
  });
  expect(remoteSha('feat/missing')).toBe(remoteSha('feat/order'));
  const cut = await start({ item: 'lonely' });
  expect(cut.exitCode, cut.stderr).toBe(0);
  expect(readFileSync(out, 'utf8').trim()).toBe('feat/missing from-feat');
  writeFileSync(out, 'untouched');
  const inherited = await start({ item: 'lonely-member' });
  expect(inherited.exitCode, inherited.stderr).toBe(0);
  expect(readFileSync(out, 'utf8').trim()).toBe('feat/missing from-feat');

  // Creating a branch the remote has leaves it where it is, even when the start point
  // descends from it and a plain push would fast-forward it.
  git(['checkout', '-q', '-b', 'ahead', 'feat/order']);
  git(['commit', '-q', '--allow-empty', '-m', 'ahead']);
  git(['checkout', '-q', 'main']);
  const existing = remoteSha('feat/missing');
  expect(succeeded(await create('lonely', 'feat/missing', 'ahead'))).toMatchObject({
    create: { remote: 'origin', status: 'exists' },
  });
  expect(remoteSha('feat/missing')).toBe(existing);

  // The file store cannot record a landing, so the remote is left untouched.
  const config = join(archonHome, 'config.yaml');
  const saved = readFileSync(config, 'utf8');
  writeFileSync(config, `${saved}\nstore: files\n`);
  try {
    succeeded(await invoke(host => projectAddCommand(host, { path: projectRoot, json: true })));
    const onFiles = await create('on-files', 'feat/on-files', 'main');
    expect(onFiles.exitCode).not.toBe(0);
    expect(JSON.parse(onFiles.stdout).error).toContain('store: files');
  } finally {
    writeFileSync(config, saved);
  }
  expect(remoteSha('feat/on-files')).toBe('');

  // `--item-of` finds the run's project wherever it is called from, and creates there.
  const ofRun = await invoke(host =>
    workflowLandingCommand(
      host,
      elsewhere,
      { itemOf: memberRun?.id ?? '', branch: 'feat/of-run', from: 'main' },
      true,
      callerEnv
    )
  );
  expect(succeeded(ofRun)).toMatchObject({
    branch: 'feat/of-run',
    create: { status: 'created' },
  });
  expect(remoteSha('feat/of-run')).toBe(remoteSha('main'));

  // A record the store would refuse is refused before anything is pushed.
  expect((await create('', 'feat/no-item', 'main')).exitCode).toBe(1);
  const noIdentity = await invoke(host =>
    workflowLandingCommand(
      host,
      projectRoot,
      { item: 'fresh', branch: 'feat/no-identity', from: 'main' },
      true,
      { ...callerEnv, WORKFLOW_ID: 'run-1' }
    )
  );
  expect(noIdentity.exitCode).toBe(1);
  expect(remoteSha('feat/no-item')).toBe('');
  expect(remoteSha('feat/no-identity')).toBe('');

  // A start point that names no commit records nothing.
  const unresolved = await create('fresh', 'feat/fresh', 'no-such-ref');
  expect(unresolved.exitCode).toBe(1);
  expect(remoteSha('feat/fresh')).toBe('');
  expect(
    rows(
      `SELECT 1 FROM remote_agent_item_landings l JOIN remote_agent_items i
           ON i.id = l.item_id WHERE i.key = 'fresh'`
    )
  ).toEqual([]);
}, 90_000); // Seven real runs, each cutting a worktree.
