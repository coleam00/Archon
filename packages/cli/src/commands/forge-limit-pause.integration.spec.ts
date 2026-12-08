// @archon-test-isolated
/**
 * A merge the forge refuses as rate-limited pauses the run until the limit ends, and lands
 * when the run continues: the real CLI runs a workflow whose script calls `forge('pr.merge')`,
 * the real `archon forge` host records the refusal in the run's audit with the calling node
 * attempt, and the engine reads that audit to pause the run instead of failing it. At the
 * reset the run continues by itself, runs the node again, and the merge lands on the item.
 */
import { expect, test } from 'bun:test';
import { Database } from 'bun:sqlite';
import { mkdir, mkdtemp, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { trackTempRoots } from '@archon/paths/test-utils';
import { itemWindowSchema } from '@archon/workflows/item-window';

const track = trackTempRoots();
const cli = join(import.meta.dir, 'fixtures', 'workflow-cli-without-title.ts');
const plugin = join(import.meta.dir, 'fixtures', 'rate-limited-merge-forge-plugin.ts');

test('a merge refused by a forge rate limit pauses the run, and lands by itself at the reset', async () => {
  const root = track(await mkdtemp(join(tmpdir(), 'forge-limit-pause-')));
  const project = join(root, 'project');
  const home = join(root, 'home');
  await mkdir(join(project, '.archon', 'workflows'), { recursive: true });
  await mkdir(home, { recursive: true });
  await writeFile(
    join(home, 'config.yaml'),
    `forge:\n  scanPath: false\n  plugins:\n    - plugin: rate-limited-merge\n      command: ${JSON.stringify(process.execPath)}\n      args: [${JSON.stringify(plugin)}, ${JSON.stringify(join(root, 'refused'))}]\n`
  );
  await writeFile(
    join(project, '.archon', 'workflows', 'land.yaml'),
    `name: land
description: Merge the item's pull request
worktree:
  enabled: false
nodes:
  - id: merge
    runtime: bun
    script: |
      import { forge } from 'archon:script';
      const ref = { repo: { host: 'forge.example', path: 'o/r' }, number: 7 };
      forge('pr.merge', { ref, method: 'squash', conditions: { head: 'b'.repeat(40) } });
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
  // The CLI that started the run is its continuation host: it waits for the reset the forge
  // reported, two seconds out, then runs the refused node again, with no operator action.
  const started = await run(['workflow', 'run', 'land', '--item', 'pr-7', '--folder']);
  expect(started.code, started.stdout + started.stderr).toBe(0);

  const db = new Database(join(home, 'archon.db'), { readonly: true });
  try {
    const events = (type: string) =>
      db
        .query<{ step_name: string | null; data: string }, [string]>(
          'SELECT step_name, data FROM remote_agent_workflow_events WHERE event_type = ? ORDER BY rowid'
        )
        .all(type)
        .map(row => ({
          step: row.step_name,
          data: JSON.parse(row.data) as Record<string, unknown>,
        }));
    const run = db
      .query<{ status: string }, []>('SELECT status FROM remote_agent_workflow_runs')
      .get();
    expect(run?.status).toBe('completed');
    // The host recorded both calls with the node and the attempt that made each.
    const merges = events('integration_operation').filter(e => e.data.operation === 'pr.merge');
    expect(merges).toHaveLength(2);
    expect(merges.map(e => e.step)).toEqual(['merge', 'merge']);
    expect(merges[0].data.result).toMatchObject({
      ok: false,
      error: { kind: 'rate_limited' },
      mutation: { outcome: 'refused' },
    });
    expect(merges[1].data.result).toMatchObject({ ok: true });
    expect(merges[0].data.attemptId).toEqual(expect.any(String));
    expect(merges[1].data.attemptId).not.toBe(merges[0].data.attemptId);
    // The failed attempt waited on the forge limit instead of failing the run.
    expect(events('node_failed')[0]?.data.forge_limit).toMatchObject({ operation: 'pr.merge' });
    expect(events('wait_started')).toEqual([
      { step: 'merge', data: expect.objectContaining({ kind: 'quota' }) },
    ]);
  } finally {
    db.close();
  }

  const read = await run(['workflow', 'items', '--json']);
  expect(read.code, read.stderr).toBe(0);
  const item = itemWindowSchema
    .parse(JSON.parse(read.stdout))
    .items.find(entry => entry.item.key === 'pr-7');
  expect(item?.merged).toMatchObject({
    change: 'https://forge.example/o/r/pull/7',
    commit: 'a'.repeat(40),
  });
}, 120_000);
