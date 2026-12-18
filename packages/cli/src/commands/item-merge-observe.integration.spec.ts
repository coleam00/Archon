// @archon-test-isolated
/**
 * A merge made outside `archon forge pr.merge` is recorded when a run on the item ends: the
 * real CLI runs a workflow whose script records the item's change, by opening its pull
 * request with `forge('pr.create')` or with `recordChange`, and the forge plugin then
 * reports that pull request merged, as `gh pr merge` would leave it. The forge's token is
 * set only in the project's config env, so the end reads the forge as the run's own nodes do.
 * A merge the script records itself with `recordMerge` lands on its own item through the CLI.
 */
import { expect, test } from 'bun:test';
import { Database } from 'bun:sqlite';
import { mkdir, mkdtemp, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { trackTempRoots } from '@archon/paths/test-utils';
import { itemWindowSchema } from '@archon/workflows/item-window';

const track = trackTempRoots();
const cli = join(import.meta.dir, '..', 'cli.ts');
const plugin = join(import.meta.dir, 'fixtures', 'merged-pr-forge-plugin.ts');

test("a run's end records the merge of its item's change, however it was merged", async () => {
  const root = track(await mkdtemp(join(tmpdir(), 'item-merge-observe-')));
  const project = join(root, 'project');
  const home = join(root, 'home');
  await mkdir(join(project, '.archon', 'workflows'), { recursive: true });
  await mkdir(home, { recursive: true });
  await writeFile(
    join(home, 'config.yaml'),
    `forge:\n  scanPath: false\n  plugins:\n    - plugin: merged-pr\n      command: ${JSON.stringify(process.execPath)}\n      args: [${JSON.stringify(plugin)}]\n`
  );
  await writeFile(
    join(project, '.archon', 'config.yaml'),
    'env:\n  MERGED_PR_TOKEN: project-only\n'
  );
  await writeFile(
    join(project, '.archon', 'workflows', 'propose.yaml'),
    `name: propose
description: Record the item's pull request
worktree:
  enabled: false
nodes:
  - id: propose
    runtime: bun
    script: |
      import { forge, item, recordChange, recordMerge } from 'archon:script';
      const key = item()?.item.key;
      if (key === 'recorded') recordChange('https://forge.example/o/r/pull/9');
      else if (key === 'by-hand') recordMerge({ change: 'https://forge.example/o/r/pull/11', at: '2026-12-01T09:00:00Z' });
      else {
        const repo = { host: 'forge.example', path: 'o/r' };
        forge('pr.create', { repo, headRepo: repo, head: 'feat/7', headRevision: 'b'.repeat(40), base: 'release/1', title: 'Ship it', body: '', draft: false });
      }
`
  );
  expect(Bun.spawnSync(['git', 'init', '-q'], { cwd: project }).exitCode).toBe(0);
  const env = {
    ...process.env,
    ARCHON_HOME: home,
    DATABASE_URL: '',
    WORKFLOW_ID: '',
    ARCHON_NODE_EXECUTION: '',
    ARCHON_TELEMETRY_DISABLED: '1',
  };
  const run = async (args: string[]): Promise<{ code: number; stdout: string; stderr: string }> => {
    const child = Bun.spawn([process.execPath, cli, ...args], {
      cwd: project,
      env,
      stdin: 'ignore',
      stdout: 'pipe',
      stderr: 'pipe',
    });
    const [code, stdout, stderr] = await Promise.all([
      child.exited,
      new Response(child.stdout).text(),
      new Response(child.stderr).text(),
    ]);
    return { code, stdout, stderr };
  };

  const added = await run(['project', 'add', '--path', project, '--folder', '--name', 'project']);
  expect(added.code, added.stdout + added.stderr).toBe(0);
  for (const key of ['created', 'recorded', 'by-hand']) {
    const started = await run([
      ...['workflow', 'run', '--workflow', 'propose', '--project', 'project', '--item', key],
    ]);
    expect(started.code, started.stdout + started.stderr).toBe(0);
  }

  const read = await run(['workflow', 'items', '--json']);
  expect(read.code, read.stderr).toBe(0);
  const items = itemWindowSchema.parse(JSON.parse(read.stdout)).items;
  const byKey = new Map(items.map(entry => [entry.item.key, entry]));
  for (const [key, number] of [
    ['created', 7],
    ['recorded', 9],
  ] as const) {
    expect(byKey.get(key)?.merged).toMatchObject({
      change: `https://forge.example/o/r/pull/${String(number)}`,
      commit: 'a'.repeat(40),
      at: '2026-11-30T12:00:00.000Z',
      via: 'engine',
      fromRun: null,
    });
    expect(byKey.get(key)?.landing).toMatchObject({ branch: 'release/1' });
  }
  const byHand = byKey.get('by-hand');
  expect(byHand?.merged).toMatchObject({
    change: 'https://forge.example/o/r/pull/11',
    at: '2026-12-01T09:00:00.000Z',
    via: 'cli',
    fromRun: { runId: byHand?.runs[0]?.id, nodePath: 'propose' },
  });

  const db = new Database(join(home, 'archon.db'), { readonly: true });
  try {
    // Besides the pull request the script opened, the forge was only read.
    const operations = db
      .query<{ data: string }, []>(
        `SELECT data FROM remote_agent_workflow_events WHERE event_type = 'integration_operation'`
      )
      .all()
      .map(({ data }) => (JSON.parse(data) as { operation: string }).operation)
      .filter(operation => operation !== 'pr.create');
    expect(operations.length).toBeGreaterThan(0);
    expect(operations.every(op => ['resolve', 'pr.view'].includes(op))).toBe(true);
  } finally {
    db.close();
  }
}, 120_000);
