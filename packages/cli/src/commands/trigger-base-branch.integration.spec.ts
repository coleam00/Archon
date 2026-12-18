// @archon-test-isolated
// @archon-test-windows
import { setPlatformPolicies } from '@archon/core/platforms/registry';
import { expect, test } from 'bun:test';
import { mkdtemp, mkdir, writeFile, readFile, realpath } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { randomUUID } from 'node:crypto';
import { trackTempRoots } from '@archon/paths/test-utils';
import type { IsolationEnvironmentRow } from '@archon/isolation/types';
import { registerBuiltinProviders } from '@archon/providers/in-process';
import {
  drainResourceStartHost,
  startAdmittedResourceStart,
} from '@archon/core/workflows/resource-start-host';
import { HeadlessPlatform } from '@archon/core/workflows/headless-platform';
import {
  acceptance,
  NO_BUNDLED_DEFAULTS,
  triggerStoreFixtures,
} from '../test-support/trigger-store-fixture';
import { registerRepository } from '@archon/core/handlers/clone';
import { runProjectConfigRoot } from '@archon/workflows/workflow-source';

// A binding start over real git: definitions read from the base branch with the checkout's
// uncommitted config on top. Its own file because the clones and pushes are its whole cost.
const tempRoots = trackTempRoots();
const { hostForTest } = triggerStoreFixtures(tempRoots);

function gitIn(cwd: string, ...args: string[]): string {
  const result = Bun.spawnSync(['git', '-C', cwd, ...args]);
  if (result.exitCode !== 0) throw new Error(result.stderr.toString());
  return result.stdout.toString().trim();
}

test("a binding start reads the base branch with the checkout's uncommitted config on top, and runs on that commit", async () => {
  const root = await realpath(tempRoots(await mkdtemp(join(tmpdir(), 'archon-trigger-base-'))));
  const remote = join(root, 'remote.git');
  const upstream = join(root, 'upstream');
  const project = join(root, 'project');
  Bun.spawnSync(['git', 'init', '-q', '--bare', '--initial-branch=dev', remote]);
  Bun.spawnSync(['git', 'clone', '-q', remote, upstream]);
  for (const repo of [upstream]) {
    gitIn(repo, 'config', 'user.name', 'Test');
    gitIn(repo, 'config', 'user.email', 'test@example.com');
  }
  const workflow = (marker: string) =>
    `name: portable\ndescription: Base trigger\nnodes:\n  - id: result\n    bash: echo ${marker} > ran.txt\n`;
  await mkdir(join(upstream, '.archon/workflows'), { recursive: true });
  await writeFile(join(upstream, '.archon/workflows/portable.yaml'), workflow('old'));
  await writeFile(
    join(upstream, '.archon/config.yaml'),
    `worktree:\n  initSubmodules: false\n${NO_BUNDLED_DEFAULTS}`
  );
  gitIn(upstream, 'add', '-A');
  gitIn(upstream, 'commit', '-qm', 'old');
  gitIn(upstream, 'push', '-q', 'origin', 'dev');
  // Windows runners set core.autocrlf=true, which would check the workflow out with CRLF
  // and break the byte comparison that proves the checkout was left alone.
  Bun.spawnSync(['git', 'clone', '-q', '-c', 'core.autocrlf=false', remote, project]);
  // Landed on the base, never pulled into the operator's checkout.
  await writeFile(join(upstream, '.archon/workflows/portable.yaml'), workflow('new'));
  gitIn(upstream, 'commit', '-qam', 'new');
  gitIn(upstream, 'push', '-q', 'origin', 'dev');
  const base = gitIn(upstream, 'rev-parse', 'HEAD');
  // The operator's own uncommitted config edit.
  const localConfig = `worktree:\n  initSubmodules: false\n${NO_BUNDLED_DEFAULTS}# local trial\n`;
  await writeFile(join(project, '.archon/config.yaml'), localConfig);
  const checkoutHead = gitIn(project, 'rev-parse', 'HEAD');

  const previousHome = process.env.ARCHON_HOME;
  process.env.ARCHON_HOME = join(root, 'home');
  registerBuiltinProviders();
  setPlatformPolicies([]);
  try {
    const host = await hostForTest();
    // The worktree lane registers the checkout it cuts; the test host keeps it in memory.
    const environments = new Map<string, IsolationEnvironmentRow>();
    host.records.isolation.create = async params => {
      const row = {
        ...params,
        id: randomUUID(),
        status: 'active',
        metadata: params.metadata ?? {},
      } as unknown as IsolationEnvironmentRow;
      environments.set(row.id, row);
      return row;
    };
    host.records.isolation.getById = async envId => environments.get(envId) ?? null;
    await registerRepository(host.records.codebases, project);
    const user = await host.records.users.findOrCreateUserByPlatformIdentity('cli', 'operator');
    if (!user) throw new Error('Expected test identity');
    await host.deps.store.acceptStartReceipt(
      acceptance(
        {
          bindingId: 'binding',
          bindingRevision: null,
          hostId: 'host',
          runAsUserId: user.id,
          resource: 'portable',
          capacity: 1,
          overlap: 'queue',
          launch: {
            cwd: project,
            workflowName: 'portable',
            inputs: {},
            isolation: { kind: 'default' },
          },
        },
        'base'
      )
    );
    const admitted: string[] = [];
    await drainResourceStartHost({
      ...host,
      hostId: 'host',
      startAdmitted: async id => {
        admitted.push(id);
        return null;
      },
    });
    const [id] = admitted;
    const prepared = await host.deps.store.getResourceStartRequest(id);
    expect(prepared?.launch.run.metadata.workflow_source).toMatchObject({
      origin: project,
      definitions: {
        from: 'base',
        remote: 'origin',
        branch: 'dev',
        commit: base,
        checkout: project,
        local_files: [{ path: '.archon/config.yaml', change: 'modified' }],
      },
    });
    // The run reads its config from the capture, and the capture holds the local edit.
    const configRoot = runProjectConfigRoot(prepared?.launch.run.metadata, project);
    expect(await readFile(join(configRoot, '.archon/config.yaml'), 'utf8')).toBe(localConfig);

    // Another change lands while the start waits: the run still cuts its worktree from the
    // commit its definitions were read at, not from the newer base.
    await writeFile(join(upstream, '.archon/workflows/portable.yaml'), workflow('newer'));
    gitIn(upstream, 'commit', '-qam', 'newer');
    gitIn(upstream, 'push', '-q', 'origin', 'dev');

    const result = await startAdmittedResourceStart({
      host,
      hostId: 'host',
      requestId: id,
      createDelivery: async (run, conversationId) => ({
        platform: new HeadlessPlatform(),
        conversationId,
        run,
      }),
    });
    expect(result.success).toBe(true);
    const worktree = (await host.deps.store.getWorkflowRun(id))?.working_path;
    if (!worktree) throw new Error('Expected a worktree');
    expect(await readFile(join(worktree, 'ran.txt'), 'utf8')).toBe('new\n');
    expect(gitIn(worktree, 'rev-parse', 'HEAD')).toBe(base);
    // The local edit is in the capture, never in the run's checkout.
    expect(await readFile(join(worktree, '.archon/config.yaml'), 'utf8')).not.toContain('local');
    expect(gitIn(project, 'rev-parse', 'HEAD')).toBe(checkoutHead);
    expect(await readFile(join(project, '.archon/workflows/portable.yaml'), 'utf8')).toBe(
      workflow('old')
    );
    expect(await readFile(join(project, '.archon/config.yaml'), 'utf8')).toBe(localConfig);
  } finally {
    if (previousHome === undefined) delete process.env.ARCHON_HOME;
    else process.env.ARCHON_HOME = previousHome;
  }
});
