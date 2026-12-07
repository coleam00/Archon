// @archon-test-isolated
/**
 * A trigger start whose checkout is found only after admission: its branch is checked out in a
 * worktree Archon has no record of, so admission knows the branch and not the path. Real git and
 * SQLite; the admitted start runs here as its `trigger execute` owner would.
 */
import { expect, test } from 'bun:test';
import { existsSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { getDatabase } from '@archon/core/db/connection';
import {
  execute,
  heldTriggerRun,
  inProcess,
  readRows,
  registerTriggerScratch,
} from '../test-support/trigger-scratch';

registerTriggerScratch();

test('a trigger start does not run in a checkout another run holds when only its branch was known', async () => {
  const fixture = await heldTriggerRun('late-path');
  const ran = join(fixture.root, 'ran');
  writeFileSync(
    fixture.workflowPath,
    `name: late-path-proof\ndescription: Writes.\nnodes:\n  - id: work\n    bash: echo ran >> '${ran}'\n`
  );
  for (const args of [
    ['checkout', '-q', '-b', 'trunk'],
    ['-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-q', '--allow-empty', '-m', 'base'],
  ])
    expect(await Bun.spawn(['git', ...args], { cwd: fixture.projectRoot }).exited).toBe(0);
  fixture.editConfig(config => {
    config.binding.launch.isolation = { kind: 'worktree', branch: 'topic' };
  });
  await inProcess(fixture.archonHome, async host => {
    const { store } = host.deps;
    const start = async () => {
      const [id] = await fixture.fire(host);
      const { success } = await execute(host, fixture.hostId, String(id));
      return { success, run: await store.getWorkflowRun(String(id)) };
    };
    // The first start makes the branch's worktree. Its record then goes and the worktree stays.
    const first = await start();
    expect(first.success).toBe(true);
    const path = first.run?.working_path;
    if (!path || !existsSync(path)) throw new Error('Expected the worktree to be kept');
    await getDatabase().query('DELETE FROM remote_agent_isolation_environments');
    writeFileSync(ran, '');

    const holder = await store.createWorkflowRun({ workflow_name: 'hand', user_message: '' });
    await store.claimPendingWorkflowRun(holder.id, path);
    const refused = await start();
    expect(refused).toMatchObject({ success: false, run: { status: 'cancelled' } });
    expect(await Bun.file(ran).text()).toBe('');
    const [cancelled] = readRows<{ data: string }>(
      fixture.databasePath,
      "SELECT data FROM remote_agent_workflow_events WHERE event_type = 'workflow_cancelled'"
    );
    expect(JSON.parse(cancelled?.data ?? '{}')).toMatchObject({ held_by_run_id: holder.id });

    await store.cancelWorkflowRun(holder.id);
    expect(await start()).toMatchObject({ success: true, run: { working_path: path } });
  });
}, 30_000);
