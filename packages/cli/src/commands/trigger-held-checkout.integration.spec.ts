// @archon-test-isolated
/**
 * A trigger start whose checkout is found held only at its claim: a read-only run joined it after
 * admission, or a run works in a worktree Archon has no record of, so admission knew the branch
 * and not the path. Real git and SQLite; the admitted start runs here as its `trigger execute`
 * owner would.
 */
import { expect, test } from 'bun:test';
import { existsSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { getDatabase } from '@archon/core/db/connection';
import type { WorkflowHost } from '@archon/core/workflows/host-store';
import {
  drain,
  execute,
  heldTriggerRun,
  inProcess,
  registerTriggerScratch,
} from '../test-support/trigger-scratch';
import { workflowAttentionCommand, workflowResumeCommand, workflowRunsCommand } from './workflow';

registerTriggerScratch();

test('a trigger start whose checkout is held at its claim fails, is seen, and resumes there once it is free', async () => {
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
  const { archonHome, projectRoot: cwd, hostId } = fixture;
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

  const refusedThenResumed = async (mutatesCheckout: boolean, item?: string) => {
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
    expect(await start(id)).toBe(false);
    expect(await Bun.file(ran).text()).toBe('');

    const error = expect.stringMatching(new RegExp(`^Run ${holder} holds .* resume ${id}$`));
    expect(await run(id)).toMatchObject({ status: 'failed', metadata: { error } });
    const { runs } = await printed(host => workflowRunsCommand(host, cwd, { json: true }));
    expect(runs).toContainEqual(
      expect.objectContaining({
        id,
        status: 'failed',
        metadata: expect.objectContaining({ error }),
      })
    );
    const { items } = await printed(host =>
      workflowAttentionCommand(host, cwd, undefined, { json: true, labels: [] })
    );
    // On an item the failure stops it; on no item it is listed as a failed run of its own,
    // which names a launch failure by its fixed reason, as the watch does.
    expect(items.filter((listed: { failed?: unknown }) => listed.failed)).toEqual([
      item === undefined
        ? expect.objectContaining({
            kind: 'run_failed',
            failedIn: expect.objectContaining({ runId: id }),
            failed: { error: 'launch failed before the first node' },
          })
        : expect.objectContaining({
            stoppedIn: expect.objectContaining({ runId: id }),
            failed: { error },
          }),
    ]);

    if (item !== undefined) {
      // It never ran, so it leaves no gap in what the item spent.
      const { spend } = await printed(host => workflowRunsCommand(host, cwd, { item, json: true }));
      expect(spend.coverage.usd).toMatchObject({ state: 'not_applicable', gaps: [] });
    }

    // Nothing starts it again by itself, and while the checkout is held neither does a resume.
    const resume = () => inProcess(archonHome, host => workflowResumeCommand(host, id, false, cwd));
    expect((await inProcess(archonHome, host => drain(host, hostId))).value).toEqual([]);
    await expect(resume()).rejects.toThrow(holder);
    await inProcess(archonHome, host => host.deps.store.cancelWorkflowRun(holder));
    expect((await inProcess(archonHome, host => drain(host, hostId))).value).toEqual([]);
    expect(await run(id)).toMatchObject({ status: 'failed' });
    await resume();
    expect(await run(id)).toMatchObject({ status: 'completed', working_path: path });
    expect(await Bun.file(ran).text()).toBe('ran\n');
  };
  await refusedThenResumed(false);
  await refusedThenResumed(false, 'issue-1');
  await refusedThenResumed(true);
  await refusedThenResumed(true, 'issue-2');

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
