// @archon-test-isolated
/**
 * The files sent with the message a start is made from, through the real `runStart` and drain:
 * the run has its own copies and is told of them, also when it repeats another run, and a start
 * that cannot have them is refused.
 */
import { afterEach, beforeEach, expect, test } from 'bun:test';
import { existsSync } from 'node:fs';
import { mkdir, mkdtemp, readdir, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { removeTempTree } from '@archon/paths/test-utils';
import { registerBuiltinProviders } from '@archon/providers/in-process';
import { resolveProjectPaths } from '@archon/workflows/run-paths';
import { closeDatabase, getDatabase, resetDatabase } from '../db/connection';
import { registerFolder } from '../handlers/clone';
import { invokeOperation } from '../operations/operation';
import { type OperatorDeps, operatorOperations } from '../operations/operator-operations';
import { runRestartDeps } from '../operations/run-restart-operation';
import { runStartDeps } from '../operations/run-start-operation';
import { setPlatformPolicies } from '../platforms/registry';
import { depsWith, operatorDepsWith } from '../test/operator-deps';
import type { AttachedFile } from '../types';
import { keptMessageRetry } from './kept-message-retry';
import { drainResourceStartHost } from './resource-start-host';
import { retryRefusedStart } from './retry-start';
import { createSqlWorkflowHost } from './sql-host';

const USER_ID = '22222222-2222-4222-8222-222222222222';
const HOST = 'host';
const saved = { home: process.env.ARCHON_HOME, databaseUrl: process.env.DATABASE_URL };
let root = '';
let project = '';
let codebaseId = '';
let host: ReturnType<typeof createSqlWorkflowHost>;

beforeEach(async () => {
  root = await realpath(await mkdtemp(join(tmpdir(), 'archon-start-files-')));
  process.env.ARCHON_HOME = join(root, 'home');
  delete process.env.DATABASE_URL;
  resetDatabase();
  registerBuiltinProviders();
  setPlatformPolicies([]);
  await getDatabase().query(
    `INSERT INTO remote_agent_users (id, display_name) VALUES ($1, 'Test')`,
    [USER_ID]
  );
  project = join(root, 'project');
  await mkdir(join(project, '.archon/workflows'), { recursive: true });
  host = createSqlWorkflowHost();
  ({ codebaseId } = await registerFolder(host.records.codebases, project));
});

afterEach(async () => {
  await closeDatabase();
  for (const [key, value] of [
    ['ARCHON_HOME', saved.home],
    ['DATABASE_URL', saved.databaseUrl],
  ] as const) {
    if (value === undefined) Reflect.deleteProperty(process.env, key);
    else process.env[key] = value;
  }
  await removeTempTree(root);
});

const workflow = (name: string, inputs = ''): Promise<void> =>
  writeFile(
    join(project, '.archon/workflows', `${name}.yaml`),
    `name: ${name}\ndescription: ${name}\n${inputs}nodes:\n  - id: a\n    bash: echo a\n`
  );

/** An uploaded file named `name` holding `content`. */
async function upload(name: string, content: string): Promise<AttachedFile> {
  const path = join(root, crypto.randomUUID());
  await writeFile(path, content);
  return { path, name, mimeType: 'text/plain', size: content.length };
}

const drain = () =>
  drainResourceStartHost({ ...host, hostId: HOST, startAdmitted: async () => null });

/** What `runStart` and `runRestart` both read. */
const shared = () => ({
  runTargets: { store: host.deps.store, codebases: host.records.codebases },
  operations: depsWith<OperatorDeps['operations']>(
    { assertRunActionAllowed: async () => undefined },
    'run operation'
  ),
  drainsHost: () => true,
  hostWaking: 'wakes' as const,
});

/** `runStart` from a message with `files`, drained by `started`. */
const start = (
  input: Record<string, unknown>,
  files: AttachedFile[],
  // A refusal is read back from the receipt, as the server's host does.
  started: () => Promise<void> = () => drain().catch(() => undefined)
) =>
  invokeOperation(
    operatorOperations.runStart,
    operatorDepsWith({
      ...shared(),
      runStart: {
        ...runStartDeps(host, {
          hostId: async () => HOST,
          started,
          runAs: async () => USER_ID,
          distinctUsers: () => false,
        }).runStart,
        files,
      },
    }),
    { project: codebaseId, ...input },
    { kind: 'user', userId: USER_ID },
    'chat'
  );

const restart = (run: string) =>
  invokeOperation(
    operatorOperations.runRestart,
    operatorDepsWith({
      ...shared(),
      ...runRestartDeps(host, {
        hostId: async () => HOST,
        started: () => drain().catch(() => undefined),
      }),
    }),
    { run },
    { kind: 'user', userId: USER_ID },
    'chat'
  );

/** End run `id`, which nothing executes, so that it can be repeated. */
const end = (id: string) =>
  getDatabase().query(`UPDATE remote_agent_workflow_runs SET status = 'failed' WHERE id = $1`, [
    id,
  ]);

async function runsFolder(): Promise<string> {
  const { artifactsRoot } = await resolveProjectPaths(host.deps, project, 'x', codebaseId);
  return join(artifactsRoot, 'runs');
}
const filesOf = async (startId: string) => join(await runsFolder(), startId, 'message-files');

async function onlyStart(): Promise<{ receiptId: string; startId: string }> {
  const [receipt] = await host.deps.store.listStartReceipts(1);
  const inspected = receipt && (await host.deps.store.getStartReceipt(receipt.id));
  return { receiptId: inspected?.id ?? '', startId: inspected?.bindings[0]?.startId ?? '' };
}

test('a run has its own copy of each file, whatever its name, and its message says where', async () => {
  await workflow('read');
  const files = [
    await upload('a.txt', 'first'),
    await upload('a.txt', 'second'),
    await upload('..', 'dots'),
  ];
  await start({ workflow: 'read', message: 'read these' }, files, async () => undefined);
  for (const { path } of files) await rm(path);
  await drain();

  const { startId } = await onlyStart();
  const folder = await filesOf(startId);
  const contents = await Promise.all(
    (await readdir(folder)).sort().map(name => readFile(join(folder, name), 'utf8'))
  );
  expect(contents).toEqual(['first', 'second', 'dots']);
  expect(await readdir(join(folder, '..'))).toEqual(['message-files']);
  const run = await host.deps.store.getWorkflowRun(startId);
  expect(run?.user_message).toContain('read these');
  for (const told of [folder, ...(await readdir(folder))])
    expect(run?.user_message).toContain(told);
});

test('a file that cannot be copied fails the start, which leaves no record and no folder', async () => {
  await workflow('read');
  const files = [await upload('a.txt', 'first'), await upload('b.txt', 'second')];
  await rm(files[1]?.path ?? '');
  await expect(start({ workflow: 'read', message: 'go' }, files)).rejects.toThrow('b.txt');
  expect(await host.deps.store.listStartReceipts(1)).toEqual([]);
  expect(await readdir(await runsFolder())).toEqual([]);
});

test("a retry of a refused start gets the files, and is refused once the refused start's are gone", async () => {
  const retry = async (receiptId: string) => {
    expect(await retryRefusedStart(host, keptMessageRetry(host, {}), receiptId)).toMatchObject({
      kind: 'retried',
    });
    await drain().catch(() => undefined);
    return onlyStart();
  };
  const refuse = async (name: string) => {
    const files = [await upload('a.txt', 'first')];
    expect(await start({ workflow: name, message: 'go' }, files)).toMatchObject({ ok: false });
    await workflow(name);
    return onlyStart();
  };

  const kept = await refuse('kept');
  const retried = await retry(kept.receiptId);
  expect(retried.startId).not.toBe(kept.startId);
  const folder = await filesOf(retried.startId);
  expect(await readFile(join(folder, '1-a.txt'), 'utf8')).toBe('first');
  const run = await host.deps.store.getWorkflowRun(retried.startId);
  expect(run?.user_message).toContain(folder);

  const gone = await refuse('gone');
  await rm(await filesOf(gone.startId), { recursive: true });
  const again = await retry(gone.receiptId);
  expect(await host.deps.store.getWorkflowRun(again.startId)).toBeNull();
  const receipt = await host.deps.store.getStartReceipt(again.receiptId);
  expect(receipt?.bindings[0]).toMatchObject({ status: 'rejected' });
});

test('the input a message fills tells of the files when it is given directly, and files alone do not fill it', async () => {
  await workflow('task', 'inputs:\n  task: { required: true, from: message }\n');
  const files = [await upload('a.txt', 'first')];
  expect(await start({ workflow: 'task' }, files)).toMatchObject({
    refusal: { code: 'missing_inputs' },
  });
  const outcome = await start({ workflow: 'task', inputs: { task: 'fix it' } }, files);
  expect(outcome).toMatchObject({ ok: true });
  const runId = outcome.ok ? (outcome.result.runId ?? '') : '';
  const run = await host.deps.store.getWorkflowRun(runId);
  const folder = await filesOf(runId);
  expect(existsSync(folder)).toBe(true);
  const { inputs } = run?.metadata as { inputs: { task: string } };
  expect(inputs.task).toContain('fix it');
  expect(inputs.task).toContain(folder);
});

/** An ended run of workflow `task`, started from the message `fix it` with one file. */
async function endedRunWithFile(): Promise<string> {
  await workflow('task', 'inputs:\n  task: { required: true, from: message }\n');
  await start({ workflow: 'task', message: 'fix it' }, [await upload('a.txt', 'first')]);
  const { startId } = await onlyStart();
  await end(startId);
  return startId;
}

/** The message of run `id` and the input it filled. */
async function told(id: string): Promise<{ message: string; task: string }> {
  const run = await host.deps.store.getWorkflowRun(id);
  const { inputs } = run?.metadata as { inputs: { task: string } };
  return { message: run?.user_message ?? '', task: inputs.task };
}

test('a restart has its own copies and is told only of them, also once the first run is cleaned up', async () => {
  const first = await endedRunWithFile();
  expect(await restart(first)).toMatchObject({ ok: true });
  const { startId: second } = await onlyStart();
  await end(second);
  await rm(await filesOf(first), { recursive: true });
  expect(await restart(second)).toMatchObject({ ok: true });
  const { startId: third } = await onlyStart();

  const folder = await filesOf(third);
  expect(await readFile(join(folder, '1-a.txt'), 'utf8')).toBe('first');
  for (const text of Object.values(await told(third))) {
    expect(text).toContain('fix it');
    expect(text).toContain(folder);
    for (const earlier of [first, second]) expect(text).not.toContain(earlier);
  }
});

test('a restart is refused when the files of its run are gone', async () => {
  const first = await endedRunWithFile();
  await rm(await filesOf(first), { recursive: true });
  expect(await restart(first)).toMatchObject({ ok: false, refusal: { code: 'refused' } });
  const { startId } = await onlyStart();
  expect(startId).not.toBe(first);
  expect(await host.deps.store.getWorkflowRun(startId)).toBeNull();
});

test('a start that supersedes a run takes its files with the input they came with, beside its own, and not with a new message', async () => {
  const first = await endedRunWithFile();
  await start({ workflow: 'task', supersedes: first }, []);
  const { startId: second } = await onlyStart();
  const folder = await filesOf(second);
  expect(await readFile(join(folder, '1-a.txt'), 'utf8')).toBe('first');
  const { task } = await told(second);
  expect(task).toContain('fix it');
  expect(task).toContain(folder);
  expect(task).not.toContain(first);

  await end(second);
  await start({ workflow: 'task', supersedes: second }, [await upload('a.txt', 'second')]);
  const { startId: third } = await onlyStart();
  const both = await filesOf(third);
  const names = (await readdir(both)).sort();
  expect(await Promise.all(names.map(name => readFile(join(both, name), 'utf8')))).toEqual([
    'first',
    'second',
  ]);
  for (const name of names) expect((await told(third)).task).toContain(name);

  await end(third);
  await start({ workflow: 'task', supersedes: third, message: 'do this' }, []);
  const { startId: fourth } = await onlyStart();
  expect(await told(fourth)).toEqual({ message: 'do this', task: 'do this' });
  expect(existsSync(await filesOf(fourth))).toBe(false);
});
