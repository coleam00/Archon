// @archon-test-isolated
/**
 * Resource slots inside a run on the file-backed store, in this process against the file host
 * the CLI builds from `store: files`, with every SQL open trapped: an include or a sub-run
 * declaring its parent's resource runs in the parent's slot, and a sub-run whose parent holds
 * none waits for one. Whether a start is admitted, queued or refused is `runStart`'s
 * (run-start.conformance.ts).
 */
import { expect, test } from 'bun:test';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { triggerCommand } from './trigger';
import { queuedStarts } from '../test-support/in-process-executor';
import {
  fixture,
  inProcess,
  registerFileStoreScratch,
  registerProject,
  startRun,
  until,
  waitingForSlot,
  workflow,
} from '../test-support/file-store-scratch';

registerFileStoreScratch();

const holdUntilRelease = 'touch held-started; while [ ! -f release ]; do sleep 0.1; done';
test('a workflow that includes or runs another declaring its resource holds one slot', async () => {
  const f = fixture('store: files\nconcurrency:\n  resources:\n    build: 1\n');
  writeFileSync(
    join(f.project, '.archon/workflows/block.yaml'),
    'name: block\ndescription: included\nresource: build\nnodes:\n  - id: inner\n    bash: echo inner > inner-ran\n'
  );
  writeFileSync(
    join(f.project, '.archon/workflows/outer.yaml'),
    'name: outer\ndescription: includes block\nresource: build\nworktree:\n  enabled: false\nnodes:\n  - id: blk\n    include: block\n  - id: sub\n    depends_on: [blk]\n    workflow: block\n'
  );
  await registerProject(f);
  // The include and the sub-run both run inside the parent's slot. At capacity 1 a second
  // slot would wait for the parent's forever.
  const result = await startRun(f, 'outer', { 'no-queue': true });
  expect(result, result.output + result.error).toMatchObject({ code: 0 });
  expect(readFileSync(join(f.project, 'inner-ran'), 'utf8')).toBe('inner\n');
  const listed = await workflow(f, ['runs'], { json: true });
  expect(
    JSON.parse(listed.output).runs.map((r: { workflow_name: string; status: string }) => [
      r.workflow_name,
      r.status,
    ])
  ).toContainEqual(['outer', 'completed']);
}, 60000);
test('a sub-run whose parent holds no slot on its resource waits for one', async () => {
  const f = fixture('store: files\nconcurrency:\n  resources:\n    build: 1\n');
  const write = (name: string, body: string): void =>
    writeFileSync(
      join(f.project, `.archon/workflows/${name}.yaml`),
      `name: ${name}\ndescription: ${name}\nmutates_checkout: false\nworktree:\n  enabled: false\nnodes:\n${body}`
    );
  write('held', `  - id: work\n    bash: ${holdUntilRelease}\nresource: build\n`);
  write('block', '  - id: inner\n    bash: echo inner > inner-ran\nresource: build\n');
  write('orchestrate', '  - id: sub\n    workflow: block\n');
  await registerProject(f);
  const start = async (name: string): Promise<{ requestId: string; hostId: string }> => {
    const started = await workflow(f, ['run'], {
      workflow: name,
      project: 'project',
      'no-worktree': true,
      'no-follow': true,
      json: true,
    });
    expect(started, started.output + started.error).toMatchObject({ code: 0 });
    expect(JSON.parse(started.output)).toMatchObject({ status: 'admitted' });
    const handed = queuedStarts().at(-1);
    if (!handed) throw new Error(`The start of ${name} was not handed off`);
    return handed;
  };
  // Both are admitted: `orchestrate` declares no resource. Their executors then run side by
  // side here, as two detached `trigger execute` processes would.
  const held = await start('held');
  const orchestrate = await start('orchestrate');
  let ranBeforeRelease = true;
  const result = await inProcess(async host => {
    const execute = ({ requestId, hostId }: { requestId: string; hostId: string }) =>
      triggerCommand(host, 'execute', [requestId], { host: hostId });
    const holding = execute(held);
    let orchestrated: Promise<unknown> | undefined;
    try {
      await until(() => existsSync(join(f.project, 'held-started')));
      orchestrated = execute(orchestrate);
      await waitingForSlot(f, 'block');
      ranBeforeRelease = existsSync(join(f.project, 'inner-ran'));
    } finally {
      writeFileSync(join(f.project, 'release'), '');
      await holding;
      await orchestrated;
    }
  });
  expect(result.code, result.output + result.error).toBe(0);
  expect(ranBeforeRelease).toBe(false);
  const listed = await workflow(f, ['runs'], { json: true });
  expect(
    JSON.parse(listed.output)
      .runs.map((r: { workflow_name: string; status: string }) => `${r.workflow_name}:${r.status}`)
      .sort()
  ).toEqual(['block:completed', 'held:completed', 'orchestrate:completed']);
  expect(readFileSync(join(f.project, 'inner-ran'), 'utf8')).toBe('inner\n');
}, 60000);
