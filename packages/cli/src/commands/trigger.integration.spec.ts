// @archon-test-isolated
/**
 * Which item and run a trigger start lands on, its refusals, inputs, de-duplication and
 * landing branch, against a real SQLite store. Every command runs in this process, and an
 * admitted start runs here as its `start execute` owner would; what needs a real process
 * is proved in trigger-process.integration.spec.ts.
 */
import { describe, expect, test } from 'bun:test';
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { getRunArtifactsDirForRoot } from '@archon/paths';
import { itemReadSchema } from '@archon/workflows/item-read';
import { saveUserGithubToken } from '@archon/core/db/user-github-token-store';
import {
  type RequestRow,
  type RunRow,
  drain,
  execute,
  fire,
  heldTriggerRun,
  inProcess,
  nodeOf,
  readRows,
  registerTriggerScratch,
  seedUser,
  tempRoots,
  workflow,
} from '../test-support/trigger-scratch';
import type { WorkflowHost } from '@archon/core/workflows/host-store';
import { operatorOperationCommand } from './operator-operations';
import { triggerCommand } from './trigger';
import { getRun } from '../test-support/get-run';
import { workflowAttentionCommand } from './workflow-attention';

registerTriggerScratch();

/** `landing record` on the project at `projectRoot`, which a fire has registered. */
async function recordLanding(
  host: WorkflowHost,
  projectRoot: string,
  item: string,
  branch: string
): Promise<number> {
  const codebase = await host.records.codebases.findCodebaseByDefaultCwd(projectRoot);
  if (!codebase) throw new Error('No fire has registered the project');
  return operatorOperationCommand(
    host,
    'landingRecord',
    { project: codebase.id, item, branch },
    false,
    process.env
  );
}

async function publishProject(projectRoot: string): Promise<void> {
  const remote = join(projectRoot, '..', 'origin.git');
  for (const [cwd, argv] of [
    [projectRoot, ['git', 'init', '-q', '--bare', '-b', 'main', remote]],
    [projectRoot, ['git', 'branch', '-M', 'main']],
    [projectRoot, ['git', 'remote', 'add', 'origin', remote]],
    [projectRoot, ['git', 'push', '-q', 'origin', 'main']],
    [projectRoot, ['git', 'remote', 'set-head', 'origin', 'main']],
  ] as const)
    expect(await Bun.spawn([...argv], { cwd, stdout: 'ignore' }).exited).toBe(0);
}

async function commitProject(projectRoot: string): Promise<void> {
  const commit = Bun.spawn(
    [
      'git',
      '-c',
      'user.name=t',
      '-c',
      'user.email=t@t',
      'commit',
      '-q',
      '--allow-empty',
      '-m',
      'base',
    ],
    { cwd: projectRoot }
  );
  expect(await commit.exited).toBe(0);
}

describe('trigger durable execution', () => {
  // That inspect and `workflow get --json` carry a failed launch's whole error is proved on
  // the file store (trigger-store.integration.spec.ts); this is the worktree-setup failure.
  test('a launch whose worktree setup fails is admitted and exposes its full error', async () => {
    const fixture = await heldTriggerRun('launch-failure');
    fixture.writeWorkflow('echo unreachable');
    // A project with a base to read its definitions from, so the start is admitted and
    // fails after admission, when its worktree is set up.
    writeFileSync(
      join(fixture.projectRoot, '.archon', 'config.yaml'),
      'worktree:\n  postCreate:\n    - exit 3\n'
    );
    expect(await Bun.spawn(['git', 'add', '-A'], { cwd: fixture.projectRoot }).exited).toBe(0);
    await commitProject(fixture.projectRoot);
    await publishProject(fixture.projectRoot);
    fixture.editConfig(config => {
      config.binding.launch.isolation = { kind: 'default' };
    });
    const fired = await inProcess(fixture.archonHome, async host => {
      const [requestId] = await fixture.fire(host);
      await expect(execute(host, fixture.hostId, String(requestId))).rejects.toThrow('exit 3');
    });
    const failed = fixture.runs()[0];
    expect(failed?.status).toBe('failed');
    if (!failed) throw new Error('Expected the failed run');
    expect(fired.stderr).toContain(`archon workflow get ${failed.id}`);
    const metadata = JSON.parse(failed.metadata);
    expect(metadata.error).toContain('exit code 3');
    const shown = await inProcess(fixture.archonHome, host =>
      getRun(host, failed.id, { cwd: fixture.projectRoot })
    );
    expect(shown.stdout).toContain(metadata.error);
  }, 30_000);

  test("a trigger start's worktree setup runs the base's landed postCreate, not the checkout's", async () => {
    const fixture = await heldTriggerRun('landed-setup');
    fixture.writeWorkflow('echo done');
    const setup = (command: string) => `worktree:\n  postCreate:\n    - ${command}\n`;
    writeFileSync(join(fixture.projectRoot, '.archon', 'config.yaml'), setup('exit 3'));
    expect(await Bun.spawn(['git', 'add', '-A'], { cwd: fixture.projectRoot }).exited).toBe(0);
    await commitProject(fixture.projectRoot);
    await publishProject(fixture.projectRoot);
    // The base repairs the setup command; the operator's checkout does not pull it.
    const other = join(fixture.root, 'other');
    const landSetup = [
      ['git', 'clone', '-q', join(fixture.root, 'origin.git'), other],
      ['git', '-C', other, 'checkout', '-q', 'main'],
    ];
    for (const argv of landSetup) expect(await Bun.spawn(argv).exited).toBe(0);
    writeFileSync(join(other, '.archon', 'config.yaml'), setup('echo landed > setup-ran'));
    expect(await Bun.spawn(['git', 'add', '-A'], { cwd: other }).exited).toBe(0);
    await commitProject(other);
    expect(await Bun.spawn(['git', '-C', other, 'push', '-q', 'origin', 'main']).exited).toBe(0);
    const head = Bun.spawnSync(['git', '-C', fixture.projectRoot, 'rev-parse', 'HEAD']);
    fixture.editConfig(config => {
      config.binding.launch.isolation = { kind: 'default' };
    });

    await inProcess(fixture.archonHome, async host => {
      const [requestId] = await fixture.fire(host);
      await execute(host, fixture.hostId, String(requestId));
    });

    expect(fixture.runs().map(run => run.status)).toEqual(['completed']);
    expect(Bun.spawnSync(['git', '-C', fixture.projectRoot, 'rev-parse', 'HEAD']).stdout).toEqual(
      head.stdout
    );
  }, 30_000);

  test.each([
    ['ambiguous remotes', 'multiple remotes exist (feb, jan)'],
    ['a local base that does not exist', "Base branch 'does-not-exist' does not exist"],
    [
      'a new branch and a start point that does not exist',
      "Start point 'missing-start' does not exist",
    ],
  ])(
    'a start with %s fails the fire and takes no slot',
    async (state, reason) => {
      const fixture = await heldTriggerRun('refused-start');
      await commitProject(fixture.projectRoot);
      if (state === 'ambiguous remotes')
        for (const name of ['jan', 'feb'])
          expect(
            await Bun.spawn(['git', 'remote', 'add', name, join(fixture.projectRoot, '..', name)], {
              cwd: fixture.projectRoot,
            }).exited
          ).toBe(0);
      else if (state === 'a local base that does not exist')
        writeFileSync(
          join(fixture.projectRoot, '.archon', 'config.yaml'),
          'worktree:\n  baseBranch: does-not-exist\n'
        );
      else await publishProject(fixture.projectRoot);
      fixture.editConfig(config => {
        config.binding.launch.isolation =
          state === 'a new branch and a start point that does not exist'
            ? { kind: 'worktree', branch: 'new-branch', fromBranch: 'missing-start' }
            : { kind: 'default' };
      });
      await inProcess(fixture.archonHome, async host => {
        await expect(fixture.fire(host)).rejects.toThrow(reason);
      });
      expect(fixture.requests()).toEqual([]);
      expect(fixture.runs()).toEqual([]);
    },
    30_000
  );

  test('a start in a repository with no remote runs in a worktree cut from its current branch', async () => {
    const fixture = await heldTriggerRun('no-remote');
    const out = join(fixture.root, 'base.out');
    fixture.writeWorkflow(`echo "$BASE_BRANCH $(git rev-parse --abbrev-ref HEAD)" > '${out}'`);
    expect(
      await Bun.spawn(['git', 'checkout', '-q', '-b', 'trunk'], { cwd: fixture.projectRoot }).exited
    ).toBe(0);
    await commitProject(fixture.projectRoot);
    fixture.editConfig(config => {
      config.binding.launch.isolation = { kind: 'default' };
    });
    await inProcess(fixture.archonHome, async host => {
      const [requestId] = await fixture.fire(host);
      expect((await execute(host, fixture.hostId, String(requestId))).success).toBe(true);
    });
    const [base, branch] = readFileSync(out, 'utf8').trim().split(' ');
    expect(base).toBe('trunk');
    expect(branch).not.toBe('trunk');
  }, 30_000);

  // What the item commands read and record once runs are on an item is proved in-process
  // (workflow-item-commands.integration.spec.ts); this proves which item a trigger start lands on.
  test('a start names an item, and a start fired from inside that run inherits it and queues on it', async () => {
    const fixture = await heldTriggerRun('item');
    fixture.writeWorkflow('echo done');
    const runs = () =>
      readRows<{ id: string; status: string; item_key: string | null }>(
        fixture.archonHome,
        `SELECT r.id, r.status, i.key AS item_key FROM remote_agent_workflow_runs r
           LEFT JOIN remote_agent_items i ON i.id = r.item_id ORDER BY r.started_at, r.id`
      );

    const { value: first } = await inProcess(fixture.archonHome, async host => {
      const [first] = await fixture.fire(host, { item: 'item-1' });
      // The follow-up names no item and shares the first run's resource, so it waits for a
      // drain behind the slot the first run holds.
      expect(await fixture.fire(host, {}, nodeOf(String(first)))).toEqual([]);
      return String(first);
    });
    const follow = fixture.requests().find(request => request.status === 'queued');
    if (!follow) throw new Error('Expected the follow-up start to queue');
    // While it waits, the item read lists it as queued, next for the slot the first run holds
    // and behind that run, which works the item for the same workflow.
    const read = await inProcess(fixture.archonHome, host =>
      operatorOperationCommand(host, 'itemGet', { run: first }, true, process.env)
    );
    expect(itemReadSchema.parse(JSON.parse(read.stdout)).queued).toEqual([
      {
        requestId: follow.id,
        workflow: 'item-proof',
        role: 'step',
        resource: 'item:resource',
        hostId: fixture.hostId,
        queuedAt: expect.any(String),
        ahead: 0,
        blockedBy: null,
        heldBehind: expect.objectContaining({ runId: first, workflow: 'item-proof' }),
        waitsForRunLimit: false,
        waitsForItemsLimit: null,
        movesItem: true,
      },
    ]);
    // Every receipt shows the item it named; the follow-up inherited the first's.
    const listed = await inProcess(fixture.archonHome, host =>
      triggerCommand(host, 'list', [], {})
    );
    expect(
      (JSON.parse(listed.stdout) as { itemKey: string | null }[]).map(receipt => receipt.itemKey)
    ).toEqual(['item-1', 'item-1']);
    await inProcess(fixture.archonHome, async host => {
      expect((await execute(host, fixture.hostId, first)).success).toBe(true);
    });
    const drained = await inProcess(fixture.archonHome, async host => {
      expect(await drain(host, fixture.hostId)).toEqual([follow.id]);
    });
    // The drain names the run it started, by the id the item's runs list below.
    expect(JSON.parse(drained.stdout)).toEqual({
      hostId: fixture.hostId,
      drained: true,
      holds: [],
      startedRuns: [{ runId: follow.id, hostId: fixture.hostId }],
      refusedStarts: [],
      retryingStarts: [],
    });
    expect(runs().map(run => run.status)).toEqual(['completed', 'completed']);
    expect(runs().map(run => run.id)).toContain(follow.id);
    expect(runs().map(run => run.item_key)).toEqual(['item-1', 'item-1']);
  }, 30_000);

  test('a stage on an item is cut from the landing branch of the item it is part of, and a missing one is refused', async () => {
    const fixture = await heldTriggerRun('landing');
    const root = fixture.root;
    const out = join(root, 'landing.out');
    const git = async (args: string[], cwd = fixture.projectRoot) =>
      expect(await Bun.spawn(['git', ...args], { cwd, stdout: 'ignore' }).exited).toBe(0);
    // A remote with `main` and `feat/order`, which holds a file `main` does not.
    await git(['init', '-q', '--bare', '--initial-branch=main', join(root, 'remote.git')], root);
    await git([
      '-c',
      'user.name=t',
      '-c',
      'user.email=t@t',
      'commit',
      '-q',
      '--allow-empty',
      '-m',
      'base',
    ]);
    await git(['branch', '-M', 'main']);
    await git(['remote', 'add', 'origin', join(root, 'remote.git')]);
    await git(['push', '-q', 'origin', 'main']);
    await git(['checkout', '-q', '-b', 'feat/order']);
    writeFileSync(join(fixture.projectRoot, 'on-feat'), '');
    await git(['add', 'on-feat']);
    await git(['-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-q', '-m', 'feat']);
    await git(['push', '-q', 'origin', 'feat/order']);
    await git(['checkout', '-q', 'main']);
    // A single-branch clone: the fetch refspec names only `main`, and no remote-tracking ref
    // for the landing branch exists until a run fetches it.
    await git(['config', 'remote.origin.fetch', '+refs/heads/main:refs/remotes/origin/main']);
    await git(['update-ref', '-d', 'refs/remotes/origin/feat/order']);
    fixture.writeWorkflow(
      `echo "$BASE_BRANCH $([ -f on-feat ] && echo from-feat || echo from-base)" > '${out}'`
    );
    fixture.editConfig(config => {
      config.binding.launch.isolation = { kind: 'default' };
    });
    const fireAndRun = (item: string) =>
      inProcess(fixture.archonHome, async host => {
        const [requestId] = await fixture.fire(host, { item });
        return await execute(host, fixture.hostId, String(requestId)).then(
          result => result.success,
          () => false
        );
      });

    // Before anything is recorded, a run on the item is cut from the base as before. The
    // fire also registers the project, which the record commands resolve the item in.
    expect((await fireAndRun('WO-1')).value).toBe(true);
    expect(readFileSync(out, 'utf8').trim()).toBe('main from-base');

    await inProcess(fixture.archonHome, async host => {
      expect(await recordLanding(host, fixture.projectRoot, 'WO-1', 'feat/order')).toBe(0);
      const codebase = await host.records.codebases.findCodebaseByDefaultCwd(fixture.projectRoot);
      expect(
        await operatorOperationCommand(
          host,
          'linkRecord',
          { project: codebase?.id, item: 'member', kind: 'part_of', to: 'WO-1' },
          false,
          process.env
        )
      ).toBe(0);
    });
    // The file's static base is the same for every item it starts; the item's branch wins.
    fixture.editConfig(config => {
      config.binding.launch.isolation = { kind: 'worktree', baseOverride: 'main' };
    });
    expect((await fireAndRun('member')).value).toBe(true);
    expect(readFileSync(out, 'utf8').trim()).toBe('feat/order from-feat');
    const readMember = (json: boolean) =>
      inProcess(fixture.archonHome, async host => {
        const codebase = await host.records.codebases.findCodebaseByDefaultCwd(fixture.projectRoot);
        const member = { project: codebase?.id, item: 'member' };
        return operatorOperationCommand(host, 'itemGet', member, json, process.env);
      });
    const read = await readMember(true);
    expect(itemReadSchema.parse(JSON.parse(read.stdout)).landing).toMatchObject({
      branch: 'feat/order',
      from: { kind: 'part_of', item: { key: 'WO-1' } },
    });
    const text = await readMember(false);
    expect(text.stdout).toContain('Lands on: feat/order (part_of WO-1)');

    // A branch the remote does not have refuses the run before its node.
    writeFileSync(out, 'untouched');
    await inProcess(fixture.archonHome, async host => {
      expect(await recordLanding(host, fixture.projectRoot, 'lonely', 'feat/missing')).toBe(0);
    });
    expect((await fireAndRun('lonely')).value).toBe(false);
    const failed = fixture.runs().find(run => run.status === 'failed');
    if (!failed) throw new Error('Expected the lonely run to be refused');
    expect(JSON.parse(failed.metadata).error).toContain("'feat/missing' is not on remote 'origin'");
    expect(readFileSync(out, 'utf8')).toBe('untouched');

    // A stage its workflow pins in place cannot be cut from the landing branch. One that
    // declares it does not mutate the checkout runs there, and is told the branch.
    fixture.editConfig(config => {
      config.binding.launch.isolation = { kind: 'default' };
    });
    writeFileSync(
      fixture.workflowPath,
      `name: landing-proof
description: landing proof.
mutates_checkout: false
worktree: { enabled: false }
nodes:
  - id: read
    runtime: bun
    script: |
      import { existsSync, writeFileSync } from 'node:fs';
      import { item } from 'archon:script';
      const files = existsSync('on-feat') ? 'from-feat' : 'from-base';
      writeFileSync(${JSON.stringify(out)}, [item()?.landing?.branch, process.env.BASE_BRANCH, files].join(' '));
`
    );
    expect((await fireAndRun('member')).value).toBe(true);
    expect(readFileSync(out, 'utf8')).toBe('feat/order feat/order from-base');

    // One that may mutate it is refused.
    const declared = readFileSync(fixture.workflowPath, 'utf8');
    writeFileSync(fixture.workflowPath, declared.replace('mutates_checkout: false\n', ''));
    writeFileSync(out, 'untouched');
    expect((await fireAndRun('member')).value).toBe(false);
    const inPlace = fixture
      .runs()
      .filter(run => run.status === 'failed')
      .find(run => run.id !== failed.id);
    if (!inPlace) throw new Error('Expected the in-place member run to be refused');
    expect(JSON.parse(inPlace.metadata).error).toContain('would work in place');
    expect(readFileSync(out, 'utf8')).toBe('untouched');

    // Attention says each refusal, the repair it names included.
    const attention = await inProcess(fixture.archonHome, host =>
      workflowAttentionCommand(host, fixture.projectRoot, undefined, { labels: [] })
    );
    for (const run of [failed, inPlace]) {
      const { error, stop_reason } = JSON.parse(run.metadata);
      expect(stop_reason).toEqual({ reason: 'launch_failed', preflight_refusal: true });
      expect(attention.stdout).toContain(error);
    }
  }, 60_000);

  test('a queued stage runs at its captured commit after the remote loses its landing branch, and is refused once its item lands elsewhere, read as its run-as user', async () => {
    const fixture = await heldTriggerRun('landing-queued');
    const root = fixture.root;
    const out = join(root, 'commit.out');
    const git = async (args: string[], cwd = fixture.projectRoot) =>
      expect(await Bun.spawn(['git', ...args], { cwd, stdout: 'ignore' }).exited).toBe(0);
    await git(['init', '-q', '--bare', '--initial-branch=main', join(root, 'remote.git')], root);
    await commitProject(fixture.projectRoot);
    await git(['branch', '-M', 'main']);
    await git(['remote', 'add', 'origin', join(root, 'remote.git')]);
    for (const branch of ['main', 'feat/other'])
      await git(['push', '-q', 'origin', `main:refs/heads/${branch}`]);
    // The landing branch holds a commit `main` does not.
    await git(['checkout', '-q', '-b', 'order']);
    await commitProject(fixture.projectRoot);
    const captured = Bun.spawnSync(['git', 'rev-parse', 'HEAD'], { cwd: fixture.projectRoot })
      .stdout.toString()
      .trim();
    await git(['push', '-q', 'origin', 'order:refs/heads/feat/order']);
    await git(['checkout', '-q', 'main']);
    fixture.writeWorkflow(`git rev-parse HEAD > '${out}'`);
    fixture.editConfig(config => {
      config.binding.launch.isolation = { kind: 'default' };
    });
    const land = (branch: string) =>
      inProcess(fixture.archonHome, async host => {
        expect(await recordLanding(host, fixture.projectRoot, 'WO-1', branch)).toBe(0);
      });
    // A first fire registers the project the landing command resolves the item in.
    await inProcess(fixture.archonHome, async host => {
      const [setup] = await fixture.fire(host, { item: 'setup' });
      expect((await execute(host, fixture.hostId, String(setup))).success).toBe(true);
    });
    await land('feat/order');
    // The second and third starts of the workflow on the item wait behind the first.
    const { value: first } = await inProcess(fixture.archonHome, async host => {
      const [first] = await fixture.fire(host, { item: 'WO-1' });
      expect(await fixture.fire(host, { item: 'WO-1' })).toEqual([]);
      expect(await fixture.fire(host, { item: 'WO-1' })).toEqual([]);
      return String(first);
    });

    await inProcess(fixture.archonHome, async host => {
      expect((await execute(host, fixture.hostId, first)).success).toBe(true);
    });
    // The remote loses the branch the item still records. Reading it again would refuse the
    // start, and so would fetching it for the cut.
    await git(['push', '-q', 'origin', '--delete', 'feat/order']);
    writeFileSync(out, '');
    await inProcess(fixture.archonHome, async host => {
      expect(await drain(host, fixture.hostId)).toHaveLength(1);
    });
    expect(readFileSync(out, 'utf8').trim()).toBe(captured);

    // The item moves to another branch while the last start waits; the drain then runs it.
    const last = fixture.requests().find(request => request.status === 'queued');
    if (!last) throw new Error('Expected the third start to still wait');
    await land('feat/other');
    // From here the remote records the token each read presents. The host and the run-as
    // user hold different ones, and per-user GitHub mode is on.
    const tokens = join(root, 'tokens.out');
    await git(['config', 'protocol.ext.allow', 'always']);
    await git([
      'remote',
      'set-url',
      'origin',
      `ext::sh -c echo% "$GH_TOKEN"% >>% '${tokens}'% &&% exec% %S% '${join(root, 'remote.git')}'`,
    ]);
    const userId: string = JSON.parse(readFileSync(fixture.configPath, 'utf8')).binding.runAsUserId;
    const perUser = {
      GITHUB_APP_ID: '1',
      TOKEN_ENCRYPTION_KEY: 'ab'.repeat(32),
      GH_TOKEN: 'host-token',
    };
    const saved = Object.keys(perUser).map(key => [key, process.env[key]] as const);
    writeFileSync(out, 'untouched');
    await inProcess(fixture.archonHome, async host => {
      // Set once the host exists: it would refuse an App id that has no key.
      Object.assign(process.env, perUser);
      try {
        await saveUserGithubToken({
          userId,
          githubUserId: 7,
          githubLogin: 'run-as',
          accessToken: 'run-as-token',
        });
        expect(await drain(host, fixture.hostId)).toEqual([last.id]);
      } finally {
        for (const [key, value] of saved) {
          if (value === undefined) Reflect.deleteProperty(process.env, key);
          else process.env[key] = value;
        }
      }
    });
    expect(readFileSync(tokens, 'utf8').trim().split('\n')).toEqual(['run-as-token']);
    // The branch was readable, so what refuses the start is that its definitions came from
    // the old one.
    const refused = fixture.runs().find(run => run.id === last.id);
    if (refused?.status !== 'failed') throw new Error('Expected the last start to be refused');
    expect(readFileSync(out, 'utf8')).toBe('untouched');
    const { error, stop_reason } = JSON.parse(refused.metadata);
    expect(error).toContain("its base is now 'feat/other'");
    expect(stop_reason).toEqual({ reason: 'launch_failed', preflight_refusal: true });
    const attention = await inProcess(fixture.archonHome, host =>
      workflowAttentionCommand(host, fixture.projectRoot, undefined, { labels: [] })
    );
    expect(attention.stdout).toContain(error);
  }, 60_000);

  // Which item wins is decided in-process (trigger.test.ts); these fires prove a mapped key
  // reaches the started run, and that --input sets the same event inputs a file does.
  test('an --inputs file and --input flags start the same run on the item they name', async () => {
    const fixture = await heldTriggerRun('item-map');
    const root = fixture.root;
    const workflows = join(fixture.projectRoot, '.archon', 'workflows');
    writeFileSync(
      join(workflows, 'item-map-proof.yaml'),
      'name: item-map-proof\ndescription: item-map proof.\nmutates_checkout: false\ninputs:\n  key:\n    required: true\n  source:\n    required: true\nnodes:\n  - id: done\n    bash: echo done\n'
    );
    writeFileSync(
      join(workflows, 'undeclared-proof.yaml'),
      'name: undeclared-proof\ndescription: declares no inputs.\nmutates_checkout: false\nnodes:\n  - id: done\n    bash: echo done\n'
    );
    const config = JSON.parse(readFileSync(fixture.configPath, 'utf8'));
    // A fire-only file: a timer maps no item.
    config.schedule = undefined;
    const undeclaredConfig = join(root, 'undeclared.json');
    writeFileSync(
      undeclaredConfig,
      JSON.stringify({
        ...config,
        binding: {
          ...config.binding,
          launch: { ...config.binding.launch, workflowName: 'undeclared-proof' },
        },
      })
    );
    config.item = { field: 'key' };
    const mappedConfig = join(root, 'mapped.json');
    writeFileSync(mappedConfig, JSON.stringify(config));
    const inputs = join(root, 'inputs.json');
    writeFileSync(inputs, JSON.stringify({ key: 'issue-946', source: 'github' }));
    const runs = () =>
      readRows<{ status: string; item: string | null; metadata: string }>(
        fixture.archonHome,
        `SELECT r.status, i.key AS item, r.metadata
           FROM remote_agent_workflow_runs r LEFT JOIN remote_agent_items i ON i.id = r.item_id
          ORDER BY r.started_at`
      );
    const receipts = () =>
      readRows(fixture.archonHome, 'SELECT id FROM remote_agent_start_receipts').length;

    await inProcess(fixture.archonHome, async host => {
      const run = (requestId: string) => execute(host, fixture.hostId, requestId);
      for (const requestId of await fire(host, { config: mappedConfig, inputs }))
        await run(requestId);
      for (const requestId of await fire(host, {
        config: mappedConfig,
        input: ['key=issue-946', 'source=github'],
      }))
        await run(requestId);
      const recorded = receipts();

      // Refused before anything is recorded: a name given by both flags, an assignment
      // without '=', and a name no workflow can declare, from either flag.
      await expect(
        fire(host, { config: mappedConfig, inputs, input: ['key=issue-947'] })
      ).rejects.toThrow("Input 'key' is given by both --inputs and --input");
      const malformed = fire(host, { config: mappedConfig, input: ['hunter2'] });
      await expect(malformed).rejects.toThrow("number 1 has no '='");
      await expect(malformed).rejects.not.toThrow('hunter2');
      const misnamed = join(root, 'misnamed.json');
      writeFileSync(misnamed, JSON.stringify({ '1x': 'v' }));
      for (const given of [{ input: ['1x=v'] }, { inputs: misnamed }])
        await expect(fire(host, { config: mappedConfig, ...given })).rejects.toThrow(
          "Invalid input name '1x'"
        );
      expect(receipts()).toBe(recorded);

      // An --input value is an event input, not a launch literal: a workflow that declares no
      // inputs refuses it, as it refuses a mapped one.
      await expect(
        fire(host, { config: undeclaredConfig, input: ['source=github'] })
      ).rejects.toThrow("Workflow 'undeclared-proof' declares no inputs");
    });
    expect(
      runs().map(run => ({
        status: run.status,
        item: run.item,
        inputs: JSON.parse(run.metadata).inputs,
      }))
    ).toEqual(
      Array(2).fill({
        status: 'completed',
        item: 'issue-946',
        inputs: { key: 'issue-946', source: 'github' },
      })
    );
  }, 30_000);

  test('an inherited item is refused in another project, and an item named there starts', async () => {
    const fixture = await heldTriggerRun('item-cross');
    fixture.writeWorkflow('echo done');
    const otherConfig = await writeOtherProject(fixture.root, fixture.configPath);
    const runs = () =>
      readRows<{ workflow_name: string; status: string; item: string | null }>(
        fixture.archonHome,
        `SELECT r.workflow_name, r.status, i.key || ' in ' || i.project_key AS item
           FROM remote_agent_workflow_runs r LEFT JOIN remote_agent_items i ON i.id = r.item_id
          ORDER BY r.workflow_name`
      );

    await inProcess(fixture.archonHome, async host => {
      const [first] = await fixture.fire(host, { item: 'item-1' });
      const node = nodeOf(String(first));
      // The run fires into the other project with no item while that project is unregistered
      // and again once it is registered, and in between with an item named. Each refusal is
      // before a receipt.
      await expect(fire(host, { config: otherConfig }, node)).rejects.toMatchObject({
        refusal: { code: 'fire_refused' },
      });
      const [other] = await fire(
        host,
        { config: otherConfig, deliveryId: 'delivery-1', item: 'item-1' },
        node
      );
      // A redelivery of the accepted start replays, though it names no item.
      expect(await fire(host, { config: otherConfig, deliveryId: 'delivery-1' }, node)).toEqual([]);
      await expect(fire(host, { config: otherConfig }, node)).rejects.toMatchObject({
        refusal: { code: 'fire_refused' },
      });
      for (const requestId of [first, other])
        expect((await execute(host, fixture.hostId, String(requestId))).success).toBe(true);
    });
    expect(runs().map(run => run.status)).toEqual(['completed', 'completed']);
    // Each run is on an item-1, and the two are in different projects.
    expect(runs().map(run => run.item?.split(' in ')[0])).toEqual(['item-1', 'item-1']);
    expect(new Set(runs().map(run => run.item)).size).toBe(2);
    expect(
      readRows<{ count: number }>(
        fixture.archonHome,
        'SELECT COUNT(*) AS count FROM remote_agent_start_receipts'
      )
    ).toEqual([{ count: 2 }]);
  }, 30_000);

  test('--priority gives the fired item priority, and a fire on no item is refused with it', async () => {
    const fixture = await heldTriggerRun('priority');
    fixture.writeWorkflow('echo done');
    await inProcess(fixture.archonHome, async host => {
      // A flag that asks for the impossible is a wrong use, not a refusal.
      await expect(fixture.fire(host, { noItem: true, priority: true })).rejects.toMatchObject({
        code: 'priority_without_item',
      });
      expect(fixture.requests()).toEqual([]);
      const [requestId] = await fixture.fire(host, { item: 'urgent', priority: true });
      expect((await execute(host, fixture.hostId, String(requestId))).success).toBe(true);
    });
    expect(
      readRows<{ key: string }>(
        fixture.archonHome,
        `SELECT i.key FROM remote_agent_item_priorities p
           JOIN remote_agent_items i ON i.id = p.item_id`
      )
    ).toEqual([{ key: 'urgent' }]);
  });

  test('keyed replay without inputs drains the frozen host and queued source after binding edits', async () => {
    const root = realpathSync(mkdtempSync(join(tmpdir(), 'archon-trigger-integration-')));
    tempRoots.push(root);
    const archonHome = join(root, 'home');
    const projectRoot = join(root, 'project');
    const workflowsDir = join(projectRoot, '.archon', 'workflows');
    mkdirSync(workflowsDir, { recursive: true });
    const release = join(root, 'release');
    writeFileSync(release, '');
    writeFileSync(join(workflowsDir, 'queued-trigger-proof.yaml'), workflow('ORIGINAL', release));
    const gitInit = Bun.spawn(['git', 'init', '-q'], { cwd: projectRoot });
    expect(await gitInit.exited).toBe(0);

    const configPath = join(root, 'trigger.json');
    const runConfigPath = join(root, 'run-config.json');
    writeFileSync(
      runConfigPath,
      JSON.stringify({ env: { TRIGGER_CONFIG_PROOF: 'original-config' } })
    );
    const config = {
      version: 1,
      sourceInstanceId: 'integration-timer',
      binding: {
        bindingId: 'queued-trigger-proof',
        bindingRevision: null,
        hostId: 'integration-host',
        runAsUserId: await seedUser(archonHome),
        resource: 'integration:shared-resource',
        overlap: 'queue',
        launch: {
          cwd: projectRoot,
          workflowName: 'queued-trigger-proof',
          configSource: runConfigPath,
          inputs: { count: 7 },
          isolation: { kind: 'in-place' },
        },
      },
      schedule: { intervalSeconds: 60, runAtLoad: false },
    };
    writeFileSync(configPath, JSON.stringify(config));
    const requests = () =>
      readRows<RequestRow>(
        archonHome,
        'SELECT id,status,launch FROM remote_agent_resource_start_requests ORDER BY queue_position'
      );

    // The first start is admitted and holds the slot until it runs, so the keyed one queues.
    const keyed = { config: configPath, deliveryId: 'queued-item' };
    const { value: firstId } = await inProcess(archonHome, async host =>
      String((await fire(host, { config: configPath }))[0])
    );
    const accepted = await inProcess(archonHome, async host => {
      expect(await fire(host, keyed)).toEqual([]);
    });
    const originalReceipt = JSON.parse(accepted.stdout) as { id: string };
    const queued = requests();
    expect(queued.map(row => row.status)).toEqual(['admitted', 'queued']);
    const queuedLaunch = JSON.parse(queued[1]?.launch ?? '') as {
      run: { metadata: { inputs?: { count?: unknown }; inputs_values?: { count?: unknown } } };
    };
    expect(queued[1]?.launch).not.toContain('original-config');
    expect(queuedLaunch.run.metadata.inputs?.count).toBe('7');
    expect(queuedLaunch.run.metadata.inputs_values?.count).toBe(7);
    await inProcess(archonHome, async host => {
      expect((await execute(host, 'integration-host', firstId)).success).toBe(true);
    });

    // Change the live authoring checkout after intake. Cold drain must execute the
    // finalized capture owned by the queued request, not discover these new bytes.
    writeFileSync(join(workflowsDir, 'queued-trigger-proof.yaml'), workflow('EDITED', release));
    writeFileSync(
      runConfigPath,
      JSON.stringify({ env: { TRIGGER_CONFIG_PROOF: 'edited-config' } })
    );
    config.binding.hostId = 'edited-host';
    config.binding.launch.inputs.count = 999;
    writeFileSync(configPath, JSON.stringify(config));

    // The replay drains the host its receipt retained, which admits the queued start.
    const replay = await inProcess(archonHome, async host => {
      const admitted = await fire(host, keyed);
      expect(admitted).toEqual([queued[1]?.id]);
      for (const requestId of admitted)
        expect((await execute(host, 'integration-host', requestId)).success).toBe(true);
    });
    expect(JSON.parse(replay.stdout)).toMatchObject({
      id: originalReceipt.id,
      deliveryId: 'queued-item',
      bindings: [
        expect.objectContaining({
          hostId: 'integration-host',
          requestStatus: 'admitted',
          intent: expect.objectContaining({
            launch: expect.objectContaining({ inputs: { count: 7 } }),
          }),
        }),
      ],
    });
    expect(readRows(archonHome, 'SELECT id FROM remote_agent_start_receipts')).toHaveLength(2);
    expect(requests()).toHaveLength(2);
    const runs = readRows<RunRow>(
      archonHome,
      'SELECT id,status,metadata,output_root FROM remote_agent_workflow_runs ORDER BY started_at, rowid'
    );
    expect(runs.map(run => run.status)).toEqual(['completed', 'completed']);
    for (const run of runs) {
      expect((JSON.parse(run.metadata) as { inputs?: { count?: unknown } }).inputs?.count).toBe(
        '7'
      );
      expect(
        (JSON.parse(run.metadata) as { inputs_values?: { count?: unknown } }).inputs_values?.count
      ).toBe(7);
      if (!run.output_root) throw new Error(`Run ${run.id} recorded no output root`);
      const artifacts = getRunArtifactsDirForRoot(run.output_root, run.id);
      expect(readFileSync(join(artifacts, 'result.txt'), 'utf8').trim()).toBe(
        'ORIGINAL-7-original-config'
      );
    }
    expect(requests().map(row => row.status)).toEqual(['admitted', 'admitted']);
  }, 30_000);

  /** A second git project with a fire-only binding into it, written next to the fixture's. */
  async function writeOtherProject(root: string, configPath: string): Promise<string> {
    const otherRoot = join(root, 'other');
    mkdirSync(join(otherRoot, '.archon', 'workflows'), { recursive: true });
    expect(await Bun.spawn(['git', 'init', '-q'], { cwd: otherRoot }).exited).toBe(0);
    writeFileSync(
      join(otherRoot, '.archon', 'workflows', 'other-proof.yaml'),
      'name: other-proof\ndescription: other proof.\nmutates_checkout: false\nnodes:\n  - id: done\n    bash: echo done\n'
    );
    const config = JSON.parse(readFileSync(configPath, 'utf8'));
    config.binding = {
      ...config.binding,
      bindingId: 'other-proof',
      resource: 'other:resource',
      launch: { ...config.binding.launch, cwd: otherRoot, workflowName: 'other-proof' },
    };
    const otherConfig = join(root, 'other.json');
    writeFileSync(otherConfig, JSON.stringify(config));
    return otherConfig;
  }
});
