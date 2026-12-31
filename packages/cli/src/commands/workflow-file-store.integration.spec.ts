// @archon-test-isolated
import { multiAttentionWorkflows } from '../test-support/multi-attention-fixture';
import { attentionQueueItemSchema, isHeldByRun } from '@archon/workflows/attention-queue';
import {
  resourceStartDispositionSchema,
  type ResourceStartDisposition,
} from '@archon/workflows/schemas/resource-start';
import { z } from '@hono/zod-openapi';
import { runAttention } from '@archon/workflows/schemas/workflow-run';
import { workflowEventRowSchema } from '@archon/workflows/schemas/workflow-event';
import { expect, test, setSystemTime } from 'bun:test';
import { createFileWorkflowStore } from '@archon/workflows/file-store';
import { readdir } from 'node:fs/promises';
import { existsSync, mkdirSync, writeFileSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { type StateCommandOptions, stateCommand } from './state';
import { triggerCommand } from './trigger';
import { operatorOperationCommand } from './operator-operations';
import { workflowAttentionCommand } from './workflow-attention';
import {
  type Result,
  fixture,
  inProcess,
  registerFileStoreScratch,
  registerProject,
  startRun,
  workflow,
} from '../test-support/file-store-scratch';
import { commandHostOf } from '../utils/command-host';

// The file-backed store, proven in this process against the real file host the CLI builds
// from `store: files`, with every SQL open trapped. Where the CLI process is the subject
// (cli.ts routing and startup refusals, a followed run, a detached executor, nested CLIs), the
// case is in workflow-file-store-process.integration.spec.ts; how a sub-run or include takes a
// resource slot is in workflow-file-store-admission.integration.spec.ts.
registerFileStoreScratch();
test('a run paused at its attention wait is answered and resumed by later hosts over the store', async () => {
  const f = fixture();
  // The pause, the approval and the resume each build their own file host, so each reads only
  // what the store persisted.
  await registerProject(f);
  const started = await startRun(f, 'portable');
  expect(started, started.output + started.error).toMatchObject({ code: 0 });
  const listed = await workflow(f, ['runs'], { json: true });
  expect(listed.code).toBe(0);
  const rows = JSON.parse(listed.output).runs;
  expect(rows).toHaveLength(1);
  expect(rows[0].status).toBe('paused');
  const id = rows[0].id;
  const paused = await (
    await createFileWorkflowStore({ root: join(f.home, 'store') })
  ).getWorkflowRun(id);
  const question = paused && runAttention(paused);
  if (question?.kind !== 'attention') throw new Error('Run not at its attention wait');
  const { ref } = question;
  const approved = await workflow(f, ['answer'], {
    ref,
    choose: ['approve'],
    text: 'Ship it',
    json: true,
  });
  expect(approved.code, approved.output + approved.error).toBe(0);
  expect(JSON.parse(approved.output)).toMatchObject({
    ok: true,
    ref,
    answered: 'run',
    runId: id,
  });
  const resumed = await workflow(f, ['run'], { 'internal-resume-run': id });
  expect(resumed.code, resumed.output + resumed.error).toBe(0);
  expect(resumed.error).toContain('[after] Started\n');
  expect(resumed.error).toMatch(/\[after\] Completed \(\d/);
  expect(resumed.error).not.toContain('[before] Started');
  const get = await workflow(f, ['get', id], { json: true, events: true });
  expect(get.code).toBe(0);
  expect(JSON.parse(get.output)).toMatchObject({ id, status: 'completed' });
  const final = await workflow(f, ['runs'], { json: true });
  expect(JSON.parse(final.output).runs).toMatchObject([{ id, status: 'completed' }]);
  const cleanup = await workflow(f, ['cleanup']);
  expect(cleanup, cleanup.output + cleanup.error).toMatchObject({ code: 0 });
  expect(readFileSync(join(f.project, 'before-count'), 'utf8')).toBe('executed\n');
  expect(readFileSync(join(f.project, 'result.txt'), 'utf8')).toBe('finished\n');
  const log = readFileSync(join(f.home, 'store/runs', id, 'log.jsonl'), 'utf8')
    .trim()
    .split('\n')
    .flatMap(line => {
      const record: unknown = JSON.parse(line);
      if (typeof record !== 'object' || record === null || !('events' in record))
        throw new Error('Invalid commit line');
      return workflowEventRowSchema.array().parse(record.events);
    });
  expect(log.filter(event => event.event_type === 'workflow_completed')).toHaveLength(1);
  expect(log.filter(event => event.event_type === 'wait_answered')).toHaveLength(1);
  expect(existsSync(join(f.home, 'archon.db'))).toBe(false);
}, 60000);
test('trigger check refuses a run-ended binding on the file store', async () => {
  const f = fixture('store: files\n');
  mkdirSync(join(f.home, 'triggers'));
  writeFileSync(
    join(f.home, 'triggers', 'build-after-plan.json'),
    JSON.stringify({
      version: 1,
      sourceInstanceId: 'build-after-plan',
      binding: {
        bindingId: 'build',
        bindingRevision: null,
        hostId: 'host',
        runAsUserId: 'operator',
        resource: 'build',
        overlap: 'queue',
        launch: {
          cwd: f.project,
          workflowName: 'build',
          inputs: {},
          isolation: { kind: 'default' },
        },
      },
      on: { runEnded: { workflowName: 'plan', outcome: 'planned' } },
    })
  );

  const checked = await inProcess(host => triggerCommand(host, 'check', [], {}));
  expect(checked.code, checked.output + checked.error).not.toBe(0);
  expect(checked.output + checked.error).toContain('store: files does not support it');
}, 60000);
test('JSON resume returns a refusal status to the process', async () => {
  const f = fixture();
  await registerProject(f);
  const id = randomUUID();
  const result = await inProcess(host =>
    operatorOperationCommand(host, 'runResume', { run: id }, true, process.env, f.project)
  );
  expect(result.code).toBe(2);
  expect(JSON.parse(result.output)).toMatchObject({
    ok: false,
    refusal: { code: 'unknown_run' },
  });
}, 30000);
test('capacity list answers over files, where no provider attempt holds capacity', async () => {
  const f = fixture('store: files\nconcurrency:\n  resources:\n    build: 2\n');
  const listed = await inProcess(host =>
    operatorOperationCommand(host, 'capacityList', {}, true, process.env, f.project)
  );
  expect(listed.code, listed.error).toBe(0);
  expect(JSON.parse(listed.output)).toMatchObject({
    resources: [{ resource: 'build', limit: 2 }],
    attempts: [],
  });
}, 30000);
test('timer fire admits, queues, skips and drains through files without SQL', async () => {
  const f = fixture();
  writeFileSync(
    join(f.project, '.archon/workflows/timer.yaml'),
    `name: timer
description: timer resource
worktree:
  enabled: false
nodes:
  - id: proof
    bash: echo timer >> timer-count
  - id: hold
    depends_on: [proof]
    wait:
      duration_ms: 600000
`
  );
  // A trigger starts only in a registered project.
  await registerProject(f);
  const identity = await inProcess(host => triggerCommand(host, 'whoami', [], {}));
  expect(identity, identity.output + identity.error).toMatchObject({ code: 0 });
  const runAsUserId = JSON.parse(identity.output).runAsUserId;
  const config = (overlap: 'queue' | 'skip'): string => {
    const path = join(f.root, `timer-${overlap}.json`);
    writeFileSync(
      path,
      JSON.stringify({
        version: 1,
        sourceInstanceId: 'timer',
        schedule: { intervalSeconds: 60, runAtLoad: false },
        binding: {
          bindingId: 'timer',
          bindingRevision: null,
          hostId: 'timer-host',
          runAsUserId,
          resource: 'timer',
          capacity: 1,
          overlap,
          launch: {
            cwd: f.project,
            workflowName: 'timer',
            inputs: {},
            isolation: { kind: 'in-place' },
          },
        },
      })
    );
    return path;
  };
  const queueConfig = config('queue'),
    skipConfig = config('skip');
  const disposition = (result: Result): ResourceStartDisposition => {
    expect(result, result.output + result.error).toMatchObject({ code: 0 });
    // A start run here in the foreground prints its progress first; the receipt follows it.
    return z
      .object({ bindings: z.tuple([z.object({ disposition: resourceStartDispositionSchema })]) })
      .parse(JSON.parse(result.output.slice(result.output.search(/^\{$/m)))).bindings[0]
      .disposition;
  };
  /** A fire in this process; an admitted start runs here in the foreground until it pauses. */
  const fire = async (path: string): Promise<ResourceStartDisposition> =>
    disposition(
      await inProcess(host => triggerCommand(host, 'fire', [], { binding: path }, { env: {} }))
    );
  const drain = () => inProcess(host => triggerCommand(host, 'drain', [], { host: 'timer-host' }));
  async function paused(id: string): Promise<void> {
    const deadline = Date.now() + 15000;
    while (Date.now() < deadline) {
      const result = await workflow(f, ['get', id], { json: true });
      expect(result, result.output + result.error).toMatchObject({ code: 0 });
      const row = JSON.parse(result.output);
      if (row.status === 'paused') return;
      expect(row.status).not.toBe('failed');
      await Bun.sleep(25);
    }
    throw new Error(`Timer run ${id} did not pause`);
  }
  const first = await fire(queueConfig);
  expect(first.status).toBe('admitted');
  if (first.status !== 'admitted') throw new Error('First timer was not admitted');
  await paused(first.runId);
  // The paused run gave back its slot but still holds the directory, so later fires for it
  // wait in the queue instead of being refused the checkout.
  const queued = await fire(queueConfig);
  expect(queued).toMatchObject({ status: 'queued', blocker: { kind: 'run', id: first.runId } });
  const skipped = await fire(skipConfig);
  expect(skipped).toMatchObject({ status: 'skipped', blocker: { kind: 'run', id: first.runId } });
  const held = await drain();
  expect(held, held.output + held.error).toMatchObject({ code: 0 });
  expect(existsSync(join(f.home, 'store/runs', queued.requestId))).toBe(false);
  expect(existsSync(join(f.home, 'store/runs', skipped.requestId))).toBe(false);
  const cancelled = await workflow(f, ['abandon'], { run: first.runId });
  expect(cancelled, cancelled.output + cancelled.error).toMatchObject({ code: 0 });
  const drained = await drain();
  expect(drained, drained.output + drained.error).toMatchObject({ code: 0 });
  await paused(queued.requestId);
  const cancelledNext = await workflow(f, ['abandon'], { run: queued.requestId });
  expect(cancelledNext, cancelledNext.output + cancelledNext.error).toMatchObject({ code: 0 });
  expect(readFileSync(join(f.project, 'timer-count'), 'utf8')).toBe('timer\ntimer\n');
  expect(existsSync(join(f.home, 'archon.db'))).toBe(false);
}, 60000);

test('state commands use files, retain scope and CAS, and cleanup preserves latest tombstones', async () => {
  const f = fixture();
  expect(Bun.spawnSync(['git', 'init', '-q', f.project]).exitCode).toBe(0);
  /** `archon state <subcommand> <name>` with `input` on stdin, given the options it parses to. */
  function state(
    subcommand: string,
    name: string[],
    options: Omit<StateCommandOptions, 'cwd'>,
    input = '',
    env?: NodeJS.ProcessEnv
  ) {
    return inProcess(host =>
      stateCommand(
        commandHostOf(host),
        subcommand,
        name,
        { cwd: f.project, ...options },
        { storeKind: 'files', readInput: async () => input, ...(env ? { env } : {}) }
      )
    );
  }
  const project = { project: 'owner/repo' };
  const put = await state('put', ['notes'], { ...project, ifRevision: '0' }, '{"seen":[]}');
  expect(put, put.output + put.error).toMatchObject({ code: 0 });
  expect(JSON.parse(put.output)).toMatchObject({
    revision: 1,
    writer: { kind: 'surface', via: 'cli' },
  });
  const patch = await state(
    'patch',
    ['notes'],
    project,
    '{"ops":[{"op":"append","path":"/seen","value":1}]}'
  );
  expect(patch, patch.output + patch.error).toMatchObject({ code: 0 });
  const get = await state('get', ['notes'], project);
  expect(JSON.parse(get.output)).toMatchObject({ revision: 2, value: { seen: [1] } });
  const conflict = await state('put', ['notes'], { ...project, ifRevision: '1' }, '{}');
  expect(conflict.code).toBe(3);
  const mismatch = await state(
    'patch',
    ['notes'],
    {},
    '{"ops":[{"op":"set","path":"/wrong","value":true}]}',
    { ...process.env, WORKFLOW_ID: 'unknown-run', ARCHON_NODE_EXECUTION: '{}' }
  );
  expect(mismatch.code).toBe(5);
  expect(JSON.parse(mismatch.output).error).toContain('files does not know WORKFLOW_ID');
  const log = await state('log', ['notes'], project);
  expect(JSON.parse(log.output).revisions.map((row: { revision: number }) => row.revision)).toEqual(
    [2, 1]
  );
  expect(
    (await state('put', ['notes'], { install: true, raw: true, ifRevision: '0' }, 'hello')).code
  ).toBe(0);
  const raw = await state('get', ['notes'], { install: true, raw: true });
  expect(raw.output).toBe('hello');
  const deleted = await state('delete', ['notes'], project);
  expect(deleted.code).toBe(0);
  const list = await state('list', [], project);
  expect(JSON.parse(list.output)).toMatchObject({
    documents: [{ name: 'notes', revision: 3, deleted: true }],
  });
  // The immutable fixture is born old rather than rewritten to age it.
  const root = join(f.home, 'store');
  const store = await createFileWorkflowStore({ root });
  const input = {
    scope: { kind: 'install' } as const,
    writer: { kind: 'surface', via: 'cli' } as const,
  };
  setSystemTime(new Date('2000-01-01T00:00:00Z'));
  try {
    for (const name of ['old-live', 'old-deleted']) {
      await store.putStateDocument({ ...input, name, value: {}, ifRevision: 0 });
      if (name === 'old-live')
        await store.putStateDocument({ ...input, name, value: { latest: true }, ifRevision: 1 });
      else await store.deleteStateDocument({ ...input, name });
    }
  } finally {
    setSystemTime();
  }
  const before = await readdir(join(root, 'state'), { recursive: true });
  const cleanup = await workflow(f, ['cleanup'], { days: '7', yes: true });
  expect(cleanup, cleanup.output + cleanup.error).toMatchObject({ code: 0 });
  expect(cleanup.output).toContain('2 state revision');
  for (const name of ['old-live', 'old-deleted'])
    expect(
      (await store.listStateRevisions({ kind: 'install' }, name)).map(row => row.revision)
    ).toEqual([2]);
  expect(await store.getStateDocument({ kind: 'install' }, 'old-deleted')).toBeNull();
  const after = await readdir(join(root, 'state'), { recursive: true });
  expect(before.filter(path => !after.includes(path))).toHaveLength(2);
  expect(existsSync(join(f.home, 'archon.db'))).toBe(false);
}, 30000);

test('independent questions survive separate hosts over the store and apply second first', async () => {
  const f = fixture();
  for (const [name, yaml] of Object.entries(multiAttentionWorkflows))
    writeFileSync(join(f.project, '.archon/workflows', `${name}.yaml`), yaml);
  // The questions outlive the host that opened them: each queue read and each answer builds
  // its own file host over the store, so it reads only what the store persisted.
  await registerProject(f);
  const started = await startRun(f, 'questions');
  expect(started, started.output + started.error).toMatchObject({ code: 0 });
  const attention = (runId?: string) =>
    inProcess(host => workflowAttentionCommand(host, f.project, runId, { json: true, labels: [] }));
  const queue = async () => {
    const result = await attention();
    expect(result, result.error).toMatchObject({ code: 0 });
    return attentionQueueItemSchema
      .array()
      .parse(JSON.parse(result.output).items)
      .filter(isHeldByRun);
  };
  const items = (await queue()).sort((a, b) => a.run.fanOut!.index - b.run.fanOut!.index);
  expect(items).toHaveLength(2);
  const [first, second] = items;
  for (const item of items) {
    const read = await attention(item.run.id);
    expect(read, read.error).toMatchObject({ code: 0 });
    expect(JSON.parse(read.output).item).toEqual(item);
  }
  const answer = async (item: typeof first, choose: string) => {
    if (item.kind !== 'ask') throw new Error('Expected attention');
    const answered = await workflow(f, ['answer'], { ref: item.ref, choose: [choose] });
    expect(answered, answered.output + answered.error).toMatchObject({ code: 0 });
    // An answer only records; the resume continues the sub-run.
    const resumed = await workflow(f, ['run'], { 'internal-resume-run': item.run.id });
    expect(resumed, resumed.output + resumed.error).toMatchObject({ code: 0 });
  };
  await answer(second, 'defer');
  expect(await queue()).toEqual([first]);
  const store = await createFileWorkflowStore({ root: join(f.home, 'store') });
  const parentId = first.run.fanOut!.parentRunId;
  expect((await store.getWorkflowRun(parentId))?.status).toBe('paused');
  expect((await store.getWorkflowRun(second.run.id))?.status).toBe('completed');
  expect(
    (await store.listWorkflowEvents(first.run.id)).filter(e => e.step_name === 'apply')
  ).toEqual([]);
  await answer(first, 'accept');
  expect(await queue()).toEqual([]);
  expect((await store.getWorkflowRun(parentId))?.status).toBe('completed');
  expect((await store.findChildRuns(parentId)).map(r => r.id).sort()).toEqual(
    items.map(i => i.run.id).sort()
  );
  expect(
    (await store.listWorkflowEvents(parentId)).find(
      e => e.event_type === 'node_completed' && e.step_name === 'answers'
    )?.data.structured_output
  ).toEqual([
    { key: 'first', decision: 'accept' },
    { key: 'second', decision: 'defer' },
  ]);
  for (const item of items) {
    const events = await store.listWorkflowEvents(item.run.id);
    expect(events.filter(e => e.event_type === 'wait_answered')).toHaveLength(1);
    expect(
      events.filter(e => e.event_type === 'node_completed' && e.step_name === 'apply')
    ).toHaveLength(1);
  }
}, 30_000);
