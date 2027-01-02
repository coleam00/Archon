// @archon-test-isolated
/**
 * A trigger start whose checkout is found held only at its claim: a read-only run joined it after
 * admission, or a run works in a worktree Archon has no record of, so admission knew the branch
 * and not the path. It waits, keeping the slot and item admission gave it, and runs once the
 * holder ends. Real git and SQLite; the admitted start runs here as its `start execute` owner
 * would.
 */
import { expect, test } from 'bun:test';
import { existsSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { getDatabase } from '@archon/core/db/connection';
import type { WorkflowHost } from '@archon/core/workflows/host-store';
import { readStartWait } from '@archon/workflows/schemas/start-wait';
import {
  drain,
  execute,
  heldTriggerRun,
  inProcess,
  registerTriggerScratch,
} from '../test-support/trigger-scratch';
import { operatorOperationCommand } from './operator-operations';

registerTriggerScratch();

test('a trigger start whose checkout is held at its claim waits, says for which run, and runs there once it is free', async () => {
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
  const { archonHome, hostId } = fixture;
  const run = async (id: string) =>
    (await inProcess(archonHome, host => host.deps.store.getWorkflowRun(id))).value;
  const admit = async (item?: string) =>
    String((await inProcess(archonHome, host => fixture.fire(host, { item }))).value[0]);
  const start = async (id: string) =>
    (await inProcess(archonHome, host => execute(host, hostId, id))).value.success;
  const printed = async (command: (host: WorkflowHost) => Promise<unknown>) =>
    JSON.parse((await inProcess(archonHome, command)).stdout);

  // The first start makes the branch's worktree.
  const first = await admit();
  expect(await start(first)).toBe(true);
  const path = (await run(first))?.working_path;
  if (!path || !existsSync(path)) throw new Error('Expected the worktree to be kept');

  const hold = async (mutatesCheckout: boolean) =>
    (
      await inProcess(archonHome, async ({ deps: { store } }) => {
        const holder = await store.createWorkflowRun({ workflow_name: 'hand', user_message: '' });
        await store.claimPendingWorkflowRun(holder.id, path, { mutatesCheckout });
        return holder.id;
      })
    ).value;

  const waitsThenRuns = async (mutatesCheckout: boolean, item?: string) => {
    writeFileSync(ran, '');
    // A writer is there before the start, in a worktree admission has no record of. A read-only
    // run joins between admission and claim.
    if (mutatesCheckout)
      await inProcess(archonHome, () =>
        getDatabase().query('DELETE FROM remote_agent_isolation_environments')
      );
    const before = mutatesCheckout ? await hold(mutatesCheckout) : undefined;
    const id = await admit(item);
    const holder = before ?? (await hold(mutatesCheckout));
    const { waiting, ranWhileWaiting, started } = (
      await inProcess(archonHome, async host => {
        const { store } = host.deps;
        const execution = execute(host, hostId, id);
        for (let tries = 0; ; tries++) {
          const row = await store.getWorkflowRun(id);
          const recorded = row ? readStartWait(row) : undefined;
          if (recorded) {
            const ranWhileWaiting = await Bun.file(ran).text();
            await store.cancelWorkflowRun(holder);
            return { waiting: recorded, ranWhileWaiting, started: (await execution).success };
          }
          if (tries > 400) throw new Error('The start did not record a wait');
          await Bun.sleep(25);
        }
      })
    ).value;
    expect(waiting).toMatchObject({ kind: 'checkout', heldBy: holder });
    expect(ranWhileWaiting).toBe('');
    expect(started).toBe(true);
    const ended = await run(id);
    expect(ended).toMatchObject({ status: 'completed', working_path: path });
    expect(ended && readStartWait({ ...ended, status: 'pending' })).toBeUndefined();
    expect(await Bun.file(ran).text()).toBe('ran\n');
    if (item !== undefined) {
      // It ran once, after its wait: the wait leaves no gap in what the item spent.
      const { spend } = await printed(host =>
        operatorOperationCommand(host, 'itemGet', { run: id }, true, process.env)
      );
      expect(spend.coverage.usd.gaps).toEqual([]);
    }
  };
  await waitsThenRuns(false);
  await waitsThenRuns(false, 'issue-1');
  await waitsThenRuns(true);
  await waitsThenRuns(true, 'issue-2');

  // The worktree is registered again, so admission sees a live run there: the start waits, and
  // is judged again when its turn comes.
  writeFileSync(ran, '');
  const holder = await hold(true);
  const drained = async () => (await inProcess(archonHome, host => drain(host, hostId))).value;
  expect((await inProcess(archonHome, host => fixture.fire(host))).value).toEqual([]);
  expect(await drained()).toEqual([]);
  expect(fixture.requests().at(-1)?.status).toBe('queued');
  await inProcess(archonHome, host => host.deps.store.cancelWorkflowRun(holder));
  const [turn] = await drained();
  expect(await run(String(turn))).toMatchObject({ status: 'completed', working_path: path });
  expect(await Bun.file(ran).text()).toBe('ran\n');
}, 60_000);
