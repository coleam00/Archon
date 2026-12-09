// @archon-test-isolated
/**
 * Resource admission for hand starts on the file-backed store, in this process against the
 * file host the CLI builds from `store: files`, with every SQL open trapped: a start is
 * checked against its declared capacity, waits for a slot, or ends when its config breaks.
 * Admission across separate CLI processes is in workflow-file-store-process.integration.spec.ts.
 */
import { expect, test } from 'bun:test';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { getArchonConfigPath } from '@archon/paths';
import {
  attempt,
  fixture,
  inPlace,
  inProcess,
  registerFileStoreScratch,
  routeWorkflow,
  until,
  waitingForSlot,
  workflow,
} from '../test-support/file-store-scratch';

registerFileStoreScratch();

/** Writes a workflow holding `resource` with one bash node. */
function resourceWorkflow(dir: string, name: string, resource: string, bash: string): void {
  writeFileSync(
    join(dir, `.archon/workflows/${name}.yaml`),
    `name: ${name}\ndescription: holds build\nresource: ${resource}\nmutates_checkout: false\nworktree:\n  enabled: false\nnodes:\n  - id: work\n    bash: ${bash}\n`
  );
}
const holdUntilRelease = 'touch held-started; while [ ! -f release ]; do sleep 0.1; done';
test('a hand start is checked against its own declared capacity, then the default 1', async () => {
  const f = fixture('store: files\n');
  // Runs in one checkout never overlap, so the later starts run in a second folder.
  const other = join(f.root, 'other');
  mkdirSync(join(other, '.archon/workflows'), { recursive: true });
  const pair = '{ name: build, capacity: 2 }';
  resourceWorkflow(f.project, 'held', pair, holdUntilRelease);
  resourceWorkflow(other, 'second', pair, 'echo ran > second-ran');
  resourceWorkflow(other, 'plain', 'build', 'echo ran > plain-ran');
  const outcome: Record<string, { code: number; error: string }> = {};
  const result = await inProcess(async host => {
    const run = (cwd: string, name: string) =>
      attempt(routeWorkflow(host, ['run', name], { ...inPlace, 'no-wait': true }, cwd));
    const held = run(f.project, 'held');
    try {
      await until(() => existsSync(join(f.project, 'held-started')));
      outcome.second = await run(other, 'second');
      outcome.plain = await run(other, 'plain');
    } finally {
      writeFileSync(join(f.project, 'release'), '');
      outcome.held = await held;
    }
  });
  expect(result.code, result.output + result.error).toBe(0);
  expect(outcome.second).toEqual({ code: 0, error: '' });
  expect(readFileSync(join(other, 'second-ran'), 'utf8')).toBe('ran\n');
  expect(outcome.plain?.code).not.toBe(0);
  expect(outcome.plain?.error).toContain("Resource 'build' is full");
  expect(existsSync(join(other, 'plain-ran'))).toBe(false);
  expect(outcome.held).toEqual({ code: 0, error: '' });
}, 60000);
test('a broken capacity config ends a waiting hand start instead of leaving it pending', async () => {
  const config = 'store: files\nconcurrency:\n  resources:\n    build: 1\n';
  const f = fixture(config);
  resourceWorkflow(f.project, 'held', 'build', holdUntilRelease);
  let refused: { code: number; error: string } | undefined;
  let holder: { code: number; error: string } | undefined;
  const result = await inProcess(async host => {
    const run = () => attempt(routeWorkflow(host, ['run', 'held'], inPlace, f.project));
    const held = run();
    try {
      await until(() => existsSync(join(f.project, 'held-started')));
      const waiting = run();
      await waitingForSlot(f, 'held');
      writeFileSync(getArchonConfigPath(f.home), config.replace('build: 1', 'build: 0'));
      refused = await waiting;
    } finally {
      writeFileSync(getArchonConfigPath(f.home), config);
      writeFileSync(join(f.project, 'release'), '');
      holder = await held;
    }
  });
  expect(result.code, result.output + result.error).toBe(0);
  expect(holder).toEqual({ code: 0, error: '' });
  expect(refused?.code).not.toBe(0);
  expect(`${refused?.error ?? ''}${result.output}${result.error}`).toContain(
    "Resource 'build' admission failed"
  );
  const listed = await workflow(f, ['runs'], { json: true });
  expect(
    JSON.parse(listed.output)
      .runs.map((r: { status: string }) => r.status)
      .sort()
  ).toEqual(['cancelled', 'completed']);
}, 60000);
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
  // The include and the sub-run both run inside the parent's slot. At capacity 1 a
  // second slot would refuse under --no-wait.
  const result = await workflow(f, ['run', 'outer'], { ...inPlace, 'no-wait': true });
  expect(result, result.output + result.error).toMatchObject({ code: 0 });
  expect(readFileSync(join(f.project, 'inner-ran'), 'utf8')).toBe('inner\n');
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
  const outcome: Record<string, { code: number; error: string }> = {};
  let ranBeforeRelease = true;
  const result = await inProcess(async host => {
    const run = (name: string) => attempt(routeWorkflow(host, ['run', name], inPlace, f.project));
    const held = run('held');
    let orchestrated: Promise<{ code: number; error: string }> | undefined;
    try {
      await until(() => existsSync(join(f.project, 'held-started')));
      orchestrated = run('orchestrate');
      await waitingForSlot(f, 'block');
      ranBeforeRelease = existsSync(join(f.project, 'inner-ran'));
    } finally {
      writeFileSync(join(f.project, 'release'), '');
      outcome.held = await held;
      if (orchestrated) outcome.orchestrated = await orchestrated;
    }
  });
  expect(result.code, result.output + result.error).toBe(0);
  expect(ranBeforeRelease).toBe(false);
  expect(outcome).toEqual({
    held: { code: 0, error: '' },
    orchestrated: { code: 0, error: '' },
  });
  expect(readFileSync(join(f.project, 'inner-ran'), 'utf8')).toBe('inner\n');
}, 60000);
