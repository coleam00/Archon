// @archon-test-isolated
import { afterEach, describe, expect, test } from 'bun:test';
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { removeTempTree } from '@archon/paths/test-utils';
import { dryRunResultSchema, type DryRunResult } from '@archon/workflows/dry-run';
import { workflowDryRunCommand } from './workflow-run-owned';
import { captureWorkflowCommand } from '../test-support/command';

const roots: string[] = [];

afterEach(async () => {
  for (const root of roots.splice(0)) await removeTempTree(root);
});

interface Fixture {
  scratch: string;
  target: string;
  home: string;
}

/** A target checkout, a scratch directory beside it, and the Archon home. */
function fixture(): Fixture {
  const root = mkdtempSync(join(tmpdir(), 'archon-dry-run-source-'));
  roots.push(root);
  const fx = {
    scratch: join(root, 'scratch'),
    target: join(root, 'target'),
    home: join(root, 'home'),
  };
  for (const dir of Object.values(fx)) mkdirSync(dir, { recursive: true });
  // A dry run refuses an AI node without a provider when the install has no default.
  writeFileSync(join(fx.home, 'config.yaml'), 'defaultAssistant: claude\n');
  return fx;
}

function write(path: string, text: string): void {
  mkdirSync(join(path, '..'), { recursive: true });
  writeFileSync(path, text);
}

/** `workflow dry-run <workflow> --default-stubs --json` from the target. */
async function dryRun(fx: Fixture, workflow: string): Promise<DryRunResult> {
  const result = await captureWorkflowCommand(fx.home, async () => {
    await workflowDryRunCommand(fx.target, workflow, '', { defaultStubs: true, json: true });
  });
  const json = result.stdout;
  if (!json.trim()) throw new Error(`No dry-run result in output:\n${result.output}`);
  return dryRunResultSchema.parse(JSON.parse(json));
}

describe('the definitions a dry run reads on a git checkout', () => {
  function git(cwd: string, ...args: string[]): void {
    const done = Bun.spawnSync(['git', '-C', cwd, ...args]);
    if (done.exitCode !== 0) throw new Error(done.stderr.toString());
  }
  const commit = (cwd: string, message: string) =>
    git(cwd, '-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-qam', message);
  const sample = (node: string) =>
    `name: sample\ndescription: sample\nnodes:\n  - id: ${node}\n    bash: echo ${node}\n`;

  /** A remote with `main`, a clone of it as the target, and a second clone landing on it. */
  function landedFixture(): { fx: Fixture; upstream: string } {
    const fx = fixture();
    const remote = join(fx.scratch, 'remote.git');
    Bun.spawnSync(['git', 'init', '-q', '--bare', '--initial-branch=main', remote]);
    const upstream = join(fx.scratch, 'upstream');
    Bun.spawnSync(['git', 'clone', '-q', remote, upstream]);
    write(join(upstream, '.archon', 'workflows', 'sample.yaml'), sample('old'));
    git(upstream, 'add', '-A');
    commit(upstream, 'old');
    git(upstream, 'push', '-q', 'origin', 'main');
    return { fx, upstream };
  }

  test('a dry run refuses definitions changed both locally and on the base, as the start does', async () => {
    const { fx, upstream } = landedFixture();
    await removeTempTree(fx.target);
    Bun.spawnSync(['git', 'clone', '-q', join(fx.scratch, 'remote.git'), fx.target]);
    write(join(upstream, '.archon', 'workflows', 'sample.yaml'), sample('landed'));
    commit(upstream, 'landed');
    git(upstream, 'push', '-q', 'origin', 'main');
    write(join(fx.target, '.archon', 'workflows', 'sample.yaml'), sample('local'));

    const result = await captureWorkflowCommand(fx.home, async () => {
      await workflowDryRunCommand(fx.target, 'sample', '', { defaultStubs: true });
    });

    expect(result.status).not.toBe(0);
    expect(result.output).toContain('.archon/workflows/sample.yaml: uncommitted in');
  });

  test("a dry run reads the registered project's default branch, as the start does", async () => {
    const { fx, upstream } = landedFixture();
    git(upstream, 'switch', '-qc', 'dev');
    write(join(upstream, '.archon', 'workflows', 'sample.yaml'), sample('dev'));
    commit(upstream, 'dev');
    git(upstream, 'push', '-q', 'origin', 'dev');
    await removeTempTree(fx.target);
    Bun.spawnSync(['git', 'clone', '-q', join(fx.scratch, 'remote.git'), fx.target]);
    await captureWorkflowCommand(fx.home, async host => {
      const { registerRepository } = await import('@archon/core/handlers/clone');
      await registerRepository(host.records.codebases, fx.target, { baseBranch: 'dev' });
    });

    const result = await dryRun(fx, 'sample');

    expect(result.trace.map(entry => entry.nodeId)).toEqual(['dev']);
  });

  test('a dry run traces the workflow landed on the base, as the real run would', async () => {
    const fx = fixture();
    const remote = join(fx.scratch, 'remote.git');
    Bun.spawnSync(['git', 'init', '-q', '--bare', '--initial-branch=main', remote]);
    const upstream = join(fx.scratch, 'upstream');
    Bun.spawnSync(['git', 'clone', '-q', remote, upstream]);
    write(join(upstream, '.archon', 'workflows', 'sample.yaml'), sample('old'));
    git(upstream, 'add', '-A');
    commit(upstream, 'old');
    git(upstream, 'push', '-q', 'origin', 'main');
    await removeTempTree(fx.target);
    Bun.spawnSync(['git', 'clone', '-q', remote, fx.target]);
    write(join(upstream, '.archon', 'workflows', 'sample.yaml'), sample('landed'));
    commit(upstream, 'landed');
    git(upstream, 'push', '-q', 'origin', 'main');

    const result = await dryRun(fx, 'sample');

    expect(result.trace.map(entry => entry.nodeId)).toEqual(['landed']);
  });

  test('a dry run starts with the pack settings landed on the base, as the real run would', async () => {
    const { fx, upstream } = landedFixture();
    const pack = join(upstream, '.archon', 'workflows', 'kit');
    write(join(pack, '.pack', 'pack.yaml'), 'inputs:\n  token: { required: true }\n');
    write(join(pack, 'packed', 'packed.yaml'), sample('packed').replace('sample', 'packed'));
    git(upstream, 'add', '-A');
    commit(upstream, 'pack');
    git(upstream, 'push', '-q', 'origin', 'main');
    await removeTempTree(fx.target);
    Bun.spawnSync(['git', 'clone', '-q', join(fx.scratch, 'remote.git'), fx.target]);
    write(join(upstream, '.archon', 'packs', 'kit.yaml'), 'settings:\n  token: landed\n');
    git(upstream, 'add', '-A');
    commit(upstream, 'settings');
    git(upstream, 'push', '-q', 'origin', 'main');

    // Without the landed file the required setting is unset, which refuses the dry run.
    const result = await dryRun(fx, 'packed');

    expect(result.outcome).toBe('completed');
  });
});

test('the JSON of a dry run gives what executed code returned once, as the output text', async () => {
  const fx = fixture();
  write(
    join(fx.target, '.archon', 'workflows', 'typed.yaml'),
    `name: typed
description: typed
nodes:
  - id: check
    bash: echo '{"answer":"computed"}'
    output_format: { type: object, properties: { answer: { type: string } } }
`
  );
  const printed = await captureWorkflowCommand(fx.home, async () => {
    await workflowDryRunCommand(fx.target, 'typed', '', { execCode: true, json: true });
  });
  // Read raw: the result schema would strip a field it does not know.
  expect((JSON.parse(printed.stdout) as DryRunResult).trace).toEqual([
    {
      nodeId: 'check',
      nodeType: 'bash',
      state: 'completed',
      reason: 'executed locally',
      resolvedText: `echo '{"answer":"computed"}'`,
      output: '{"answer":"computed"}',
    },
  ]);
});
