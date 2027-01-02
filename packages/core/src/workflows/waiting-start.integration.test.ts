// @archon-test-isolated
/**
 * A start a run's end or settled asks caused, waiting while its trigger file is registered
 * again, follows the file's start config: rebuilt when it is prepared, or taken from its
 * queue and prepared again, or refused on its item when the file no longer starts it.
 */
import { afterEach, beforeEach, expect, setSystemTime, spyOn, test } from 'bun:test';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync } from 'node:fs';
import { mkdir, mkdtemp, readFile, realpath, rename, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { getTriggerHostPath } from '@archon/paths/archon-paths';
import * as engineFingerprint from '@archon/paths/engine-fingerprint';
import { registerSecret } from '@archon/paths/credential-redaction';
import { removeTempTree } from '@archon/paths/test-utils';
import { registerBuiltinProviders } from '@archon/providers/in-process';
import { drainFailedItems } from '@archon/workflows/drain-failed-items';
import type { ItemAsk } from '@archon/workflows/schemas/item-ask';
import {
  asksCheckoutMetadata,
  type CheckoutHandoff,
  type PreparedWorkflowLaunch,
} from '@archon/workflows/schemas/resource-start';
import { readWorkflowRunConfigMetadata } from '@archon/workflows/run-config';
import { readWorkflowSourceState } from '@archon/workflows/schemas/run-metadata';
import { stoppedItems } from '@archon/workflows/queue-items-without-run';
import { pendingStartRefusal } from '@archon/workflows/start-refusal';
import { discoverWorkflowsWithConfig } from '@archon/workflows/workflow-discovery';
import { loadConfig } from '../config/config-loader';
import { sealWorkflowRunConfig, unsealWorkflowRunConfig } from '../config/run-config';
import { closeDatabase, getDatabase, resetDatabase } from '../db/connection';
import * as codebaseDb from '../db/codebases';
import { registerFolder } from '../handlers/clone';
import { installNoWakerItems } from '../operations/attention-queue';
import { setPlatformPolicies } from '../platforms/registry';
import { registeredProjectKeyForPath } from '../services/codebase-checkout-resolver';
import { drainResourceStartHost, startReceiptBindings } from './resource-start-host';
import { writeEventFiles } from './event-files.test-fixture';
import { ResourceStartDrainError, unrecordedFaults } from './resource-start-drain-error';
import type { RefusedStartFields } from '@archon/workflows/refused-start';
import { keptMessageRetry } from './kept-message-retry';
import { retryRefusedStart } from './retry-start';
import { createRunEndedStarts, getTriggersPath, launchProjectKey } from './run-ended';
import { createRunFailedStarts } from './run-failed';
import { createSqlWorkflowHost } from './sql-host';
import { startNamed } from './start-state';
import { drainedHosts } from './trigger-host';

const USER_ID = '22222222-2222-4222-8222-222222222222';
const originalArchonHome = process.env.ARCHON_HOME;
const originalDatabaseUrl = process.env.DATABASE_URL;
const originalTriggerHost = process.env.ARCHON_TRIGGER_HOST;
let root = '';
let project = '';

beforeEach(async () => {
  root = await realpath(await mkdtemp(join(tmpdir(), 'archon-rebuilt-binding-')));
  process.env.ARCHON_HOME = root;
  delete process.env.DATABASE_URL;
  // This home serves 'host' whatever the machine is named: a removed file's start is judged here.
  process.env.ARCHON_TRIGGER_HOST = 'host';
  resetDatabase();
  registerBuiltinProviders();
  setPlatformPolicies([]);
  await getDatabase().query(
    `INSERT INTO remote_agent_users (id, display_name) VALUES ($1, 'Test')`,
    [USER_ID]
  );
  project = join(root, 'project');
  await mkdir(join(project, '.archon/workflows'), { recursive: true });
  // The workflow whose run ends: a rebuilt start reads the inputs it declares.
  await writeFile(
    join(project, '.archon/workflows/stage-a.yaml'),
    'name: stage-a\ndescription: A\ninputs:\n  issue: { required: true }\nnodes:\n  - id: a\n    bash: echo a\n'
  );
});

afterEach(async () => {
  setSystemTime();
  await closeDatabase();
  if (originalArchonHome === undefined) delete process.env.ARCHON_HOME;
  else process.env.ARCHON_HOME = originalArchonHome;
  if (originalDatabaseUrl === undefined) delete process.env.DATABASE_URL;
  else process.env.DATABASE_URL = originalDatabaseUrl;
  if (originalTriggerHost === undefined) delete process.env.ARCHON_TRIGGER_HOST;
  else process.env.ARCHON_TRIGGER_HOST = originalTriggerHost;
  await removeTempTree(root);
});

/** The started stage, declaring `inputs` (each required). */
async function stage(inputs: string[], worktree = false): Promise<void> {
  const declared = inputs.length
    ? `inputs:\n${inputs.map(name => `  ${name}: { required: true }\n`).join('')}`
    : '';
  await writeFile(
    join(project, '.archon/workflows/stage-b.yaml'),
    `name: stage-b\ndescription: B\n${declared}${worktree ? '' : 'worktree:\n  enabled: false\n'}nodes:\n  - id: b\n    bash: echo b\n`
  );
}

/** The trigger file starting stage-b, with `on` and `capacity` as given. */
async function trigger(
  on: Record<string, unknown>,
  capacity = 5,
  source = 'stage-b',
  where: {
    file?: string;
    hostId?: string;
    isolation?: Record<string, unknown>;
  } = {}
): Promise<void> {
  await mkdir(getTriggersPath(), { recursive: true });
  await writeFile(
    join(getTriggersPath(), where.file ?? `${source}.json`),
    JSON.stringify({
      version: 1,
      sourceInstanceId: source,
      binding: {
        bindingId: source,
        bindingRevision: null,
        hostId: where.hostId ?? 'host',
        runAsUserId: USER_ID,
        resource: 'pool',
        capacity,
        overlap: 'queue',
        launch: {
          cwd: project,
          workflowName: 'stage-b',
          inputs: {},
          isolation: where.isolation ?? { kind: 'in-place' },
        },
      },
      on,
    })
  );
}

const afterA = (inputs: Record<string, unknown>) => ({
  runEnded: { workflowName: 'stage-a', outcome: 'done', inputs },
});

async function setup(kind: 'folder' | 'repo' = 'folder') {
  const host = createSqlWorkflowHost();
  const store = host.deps.store;
  if (kind === 'repo') {
    execFileSync('git', ['init', '-b', 'main', project]);
    execFileSync('git', ['-C', project, 'config', 'user.email', 'test@example.com']);
    execFileSync('git', ['-C', project, 'config', 'user.name', 'Test']);
    execFileSync('git', ['-C', project, 'commit', '--allow-empty', '-m', 'init']);
  }
  const codebaseId =
    kind === 'repo'
      ? (
          await host.records.codebases.createCodebase({
            name: 'project',
            default_cwd: project,
            default_branch: 'main',
            kind,
          })
        ).id
      : (await registerFolder(host.records.codebases, project, 'project')).codebaseId;
  const started: string[] = [];
  const refusedStarts: RefusedStartFields[] = [];
  const pass = (hostId = 'host') =>
    drainResourceStartHost({
      ...host,
      hostId,
      startAdmitted: async id => {
        started.push(id);
        return null;
      },
      startRefused: start => void refusedStarts.push(start),
    });
  const runs = { codebase_id: codebaseId, user_message: '', item_key: 'issue-1' };
  const projectKeyOf = launchProjectKey(cwd => registeredProjectKeyForPath(cwd, codebaseDb));
  const onDeps = {
    triggersDirectory: getTriggersPath,
    getItem: store.getItem.bind(store),
    projectKeyOf,
  };
  return { host, store, codebaseId, started, refusedStarts, pass, runs, onDeps };
}

type Setup = Awaited<ReturnType<typeof setup>>;

/** A completed run of stage-a on issue-1 given `issue`, and the receipt its end writes. */
async function endA(
  { store, runs, onDeps }: Setup,
  issue: string,
  metadata: Record<string, unknown> = {},
  asks: readonly ItemAsk[] = [],
  receiptOptions: {
    retries?: string;
    /** A second binding written on the same receipt, as the first with these fields. */
    sibling?: { bindingId: string };
  } = {}
): Promise<string> {
  const run = await store.createWorkflowRun({
    ...runs,
    workflow_name: 'stage-a',
    metadata: { inputs: { issue }, ...metadata },
  });
  await store.claimPendingWorkflowRun(run.id);
  await store.completeWorkflowRun(
    run.id,
    { duration_ms: 1 },
    undefined,
    asks.length > 0 ? { asks } : undefined
  );
  const ended = await store.getWorkflowRun(run.id);
  if (!ended) throw new Error('run missing');
  const starts = await createRunEndedStarts({
    ...onDeps,
    endedCheckout: () => Promise.reject(new Error('no checkout here')),
    readItemAnswers: () => Promise.reject(new Error('no answers here')),
  })({
    run: ended,
    declaredInputs: ['issue'],
    outcomeForm: { kind: 'enum', values: ['done'] },
    outcome: { kind: 'enum', value: 'done' },
    result: undefined,
    inputs: { issue },
  });
  const [receipt] = starts.receipts;
  if (!receipt) throw new Error('no start matched');
  const { retries, sibling } = receiptOptions;
  const accepted =
    retries === undefined ? receipt : { ...receipt, receipt: { ...receipt.receipt, retries } };
  const [first] = receipt.bindings;
  return (
    await store.acceptStartReceipt(
      sibling && first
        ? {
            receipt: accepted.receipt,
            outcome: 'matched',
            bindings: [first, { ...first, ...sibling }],
          }
        : accepted
    )
  ).receiptId;
}

async function startedInputs({ store }: Setup, receiptId: string) {
  const [binding, ...others] = (await store.getStartReceipt(receiptId))?.bindings ?? [];
  expect(others).toEqual([]);
  const requestId = binding?.disposition?.requestId;
  const run = requestId ? await store.getWorkflowRun(requestId) : null;
  return { status: binding?.disposition?.status, inputs: run?.metadata.inputs };
}

test('a pending start whose trigger file dropped an input starts with the inputs the file maps now', async () => {
  const setupped = await setup();
  await stage(['issue']);
  await trigger(afterA({ issue: { input: 'issue' } }));
  const receiptId = await endA(setupped, 'Fix the login page');

  await stage(['task']);
  await trigger(afterA({ task: { input: 'issue' } }));
  await setupped.pass();

  expect(await startedInputs(setupped, receiptId)).toEqual({
    status: 'admitted',
    inputs: { task: 'Fix the login page' },
  });
});

test('a pending start whose trigger file now reads an input the ended workflow does not declare is refused', async () => {
  const setupped = await setup();
  await stage(['issue']);
  await trigger(afterA({ issue: { input: 'issue' } }));
  const receiptId = await endA(setupped, 'Fix the login page');

  // As the completion refuses it: the read would map nothing on every start.
  await trigger(afterA({ issue: { input: 'ticket' } }));
  // The refusal fails no pass, so its host is told of it.
  await setupped.pass();

  expect(setupped.started).toEqual([]);
  expect(setupped.refusedStarts).toMatchObject([
    { receiptId, reason: 'inputs_unmapped', retryable: false },
  ]);
  expect((await setupped.store.getStartReceipt(receiptId))?.bindings[0]).toMatchObject({
    status: 'rejected',
    error: expect.stringContaining("reads 'ticket', which 'stage-a' does not declare"),
  });
  const stopped = await setupped.store.listStoppedItemRuns();
  expect(stopped.find(run => 'id' in run)?.metadata.item_stopped).toMatchObject({
    refused: [expect.objectContaining({ reason: 'inputs_unmapped', retryable: false })],
  });
});

test('a start its changed trigger file refuses is stored, and answers a retry, with a login in the reason masked', async () => {
  const setupped = await setup();
  await stage(['issue']);
  await trigger(afterA({ issue: { input: 'issue' } }));
  const receiptId = await endA(setupped, 'Fix the login page');

  await trigger(afterA({ issue: { input: 'https://user:hunter2@example.com/x' } }));
  await setupped.pass();

  const receipt = await setupped.store.getStartReceipt(receiptId);
  const stopped = await setupped.store.listStoppedItemRuns();
  const stop = stopped.find(run => 'id' in run)?.metadata.item_stopped;
  const retry = await retryRefusedStart(
    setupped.host,
    keptMessageRetry(setupped.host, {}),
    receiptId
  );
  // Before any `toMatchObject`: Bun's replaces each string an asymmetric matcher matched.
  expect(JSON.stringify([receipt, stop, retry])).not.toContain('hunter2');
  const reason = expect.stringContaining("reads 'https://***@example.com/x'");
  expect(receipt?.bindings[0]).toMatchObject({
    status: 'rejected',
    error: reason,
    refusal: { problem: reason, binding: { reason } },
  });
  expect(stop).toMatchObject({ refused: [{ binding: { reason } }] });
  expect(retry).toMatchObject({ kind: 'not_retryable', message: reason });
});

test('an unchanged trigger file starts the start as its receipt froze it', async () => {
  const setupped = await setup();
  await stage(['issue']);
  await trigger(afterA({ issue: { input: 'issue' } }));
  const receiptId = await endA(setupped, 'Fix the login page');
  // What the run recorded changes; the file does not, so nothing is read again.
  await getDatabase().query(
    `UPDATE remote_agent_workflow_runs SET metadata = $1 WHERE workflow_name = 'stage-a'`,
    [JSON.stringify({ inputs: { issue: 'something else' } })]
  );
  await setupped.pass();

  expect(await startedInputs(setupped, receiptId)).toEqual({
    status: 'admitted',
    inputs: { issue: 'Fix the login page' },
  });
});

// A row this binary cannot read: malformed JSON, or a field another binary wrote in a shape
// this one refuses. An unknown key would not do: a stored intent drops those and still reads.
for (const damage of ['malformed', 'retyped'] as const) {
  test(`an unreadable pending start is reported by its receipt and binding, and the others still start: ${damage}`, async () => {
    const setupped = await setup();
    await stage(['issue']);
    await trigger(afterA({ issue: { input: 'issue' } }));
    const damaged = await endA(setupped, 'Fix the login page');
    const healthy = await endA(setupped, 'Fix the signup page');
    const row = await getDatabase().query<{ intent: string }>(
      'SELECT intent FROM remote_agent_start_receipt_bindings WHERE receipt_id = $1',
      [damaged]
    );
    const intent =
      damage === 'malformed'
        ? '{'
        : JSON.stringify({ ...JSON.parse(row.rows[0]!.intent), overlap: 'future-policy' });
    await getDatabase().query(
      'UPDATE remote_agent_start_receipt_bindings SET intent = $2 WHERE receipt_id = $1',
      [damaged, intent]
    );

    // A caller naming receipts sees the damage of the ones it named, and only those.
    const named = (receiptIds: string[]) =>
      setupped.store.listPendingStartBindings({ hostId: 'host', receiptIds });
    expect(await named([damaged])).toMatchObject([
      { receiptId: damaged, error: expect.any(Error) },
    ]);
    expect(await named([healthy])).toMatchObject([{ receiptId: healthy, bindingId: 'stage-b' }]);

    for (const _pass of [1, 2]) {
      const error = await setupped.pass().catch((caught: unknown) => caught);
      if (!(error instanceof ResourceStartDrainError)) throw new Error('expected drain failure');
      expect(error.failures).toHaveLength(1);
      expect(error.failures[0]?.receiptId).toBe(damaged);
      const message = String(error.failures[0]?.error);
      expect(message).toContain(damaged);
      expect(message).toContain("'stage-b'");
      expect(message).toContain(damage === 'malformed' ? 'JSON' : 'overlap');
      // Never claimed: it stays pending for an operator to repair or remove.
      expect(
        (
          await getDatabase().query(
            'SELECT preparation_status FROM remote_agent_start_receipt_bindings WHERE receipt_id = $1',
            [damaged]
          )
        ).rows
      ).toEqual([{ preparation_status: 'pending' }]);
    }
    expect(await startedInputs(setupped, healthy)).toEqual({
      status: 'admitted',
      inputs: { issue: 'Fix the signup page' },
    });
    expect(setupped.started).toHaveLength(1);
    // With only the damaged binding left, attention still lists the host, naming the row.
    const failed = await setupped.store.listFailedHostDrains();
    expect(await drainFailedItems(setupped.store, failed, [])).toEqual([
      expect.objectContaining({
        host: expect.objectContaining({
          hostId: 'host',
          cause: expect.stringContaining(
            `Unreadable start binding 'stage-b' of receipt '${damaged}'`
          ),
        }),
        starts: [
          {
            kind: 'trigger',
            startId: expect.any(String),
            receiptId: damaged,
            bindingId: 'stage-b',
            workflow: null,
            reason: null,
          },
        ],
      }),
    ]);
  });
}

test('a readable start beside an unreadable sibling of its receipt is prepared, and the sibling stays reported', async () => {
  const setupped = await setup();
  await stage(['issue']);
  await trigger(afterA({ issue: { input: 'issue' } }));
  // A run's end writes one binding per receipt; a fire or webhook receipt carries several.
  const receiptId = await endA(setupped, 'Fix the login page', {}, [], {
    sibling: { bindingId: 'sibling' },
  });
  await getDatabase().query(
    "UPDATE remote_agent_start_receipt_bindings SET intent = '{' WHERE receipt_id = $1 AND binding_id = 'sibling'",
    [receiptId]
  );

  for (const _pass of [1, 2]) {
    const error = await setupped.pass().catch((caught: unknown) => caught);
    if (!(error instanceof ResourceStartDrainError)) throw new Error('expected drain failure');
    expect(error.failures).toHaveLength(1);
    expect(String(error.failures[0]?.error)).toContain(
      `Unreadable start binding 'sibling' of receipt '${receiptId}'`
    );
  }
  expect(setupped.started).toHaveLength(1);
  const receipt = await setupped.store.getStartReceipt(receiptId);
  expect(receipt?.bindings).toMatchObject([
    { bindingId: 'stage-b', disposition: { status: 'admitted' } },
  ]);
  expect(receipt?.damagedBindings).toMatchObject([{ bindingId: 'sibling' }]);
  expect(
    (
      await getDatabase().query(
        "SELECT preparation_status FROM remote_agent_start_receipt_bindings WHERE receipt_id = $1 AND binding_id = 'sibling'",
        [receiptId]
      )
    ).rows
  ).toEqual([{ preparation_status: 'pending' }]);
});

/** A launch no receipt made, and its start on the capacity-1 `pool`. */
const poolLaunch = (codebaseId: string, name: string): PreparedWorkflowLaunch => ({
  version: 2,
  run: {
    id: crypto.randomUUID(),
    workflow_name: name,
    codebase_id: codebaseId,
    user_message: '',
    metadata: {},
  },
  execution: { cwd: project, conversationId: name, isolation: { kind: 'in-place' } },
});
const poolStart = (launch: PreparedWorkflowLaunch) => ({
  resource: 'pool',
  capacity: 1,
  hostId: 'host',
  overlap: 'queue' as const,
  launch,
});

/** Fill the capacity-1 `pool` with a holder, and the release that frees it. */
async function holdPool({ store, codebaseId }: Setup): Promise<() => Promise<void>> {
  const holder = poolLaunch(codebaseId, 'holder');
  await store.admitResourceStart(poolStart(holder));
  return async () => {
    await store.claimPendingWorkflowRun(holder.run.id);
    await store.completeWorkflowRun(holder.run.id, { duration_ms: 1 });
  };
}

/** A start of stage-b queued behind the held pool, prepared from the file mapping `issue`. */
async function queueB(
  setupped: Setup,
  metadata: Record<string, unknown> = {},
  issue = 'Fix the login page',
  isolation: Record<string, unknown> = { kind: 'in-place' }
) {
  await stage(['issue']);
  await trigger(afterA({ issue: { input: 'issue' } }), 1, 'stage-b', { isolation });
  const release = await holdPool(setupped);
  const receiptId = await endA(setupped, issue, metadata);
  await setupped.pass();
  const [binding] = (await setupped.store.getStartReceipt(receiptId))?.bindings ?? [];
  expect(binding?.disposition?.status).toBe('queued');
  return { receiptId, release, requestId: String(binding?.disposition?.requestId) };
}

test.each([
  ['unchanged', async () => undefined],
  ['removed', () => rm(join(getTriggersPath(), 'stage-b.json'))],
])(
  'a queued start whose binding does not read never runs and is reported on every pass, its trigger file %s',
  async (_case, act) => {
    const setupped = await setup();
    const { receiptId, release, requestId } = await queueB(setupped);
    // Queued behind it on the same resource, and readable: it is not held up.
    const next = poolLaunch(setupped.codebaseId, 'next');
    await setupped.store.admitResourceStart(poolStart(next));
    await getDatabase().query(
      "UPDATE remote_agent_start_receipt_bindings SET intent = '{' WHERE receipt_id = $1",
      [receiptId]
    );
    await act();

    // While the slot is held, and once it is free.
    for (const free of [async () => undefined, release]) {
      await free();
      const error = await setupped.pass().catch((caught: unknown) => caught);
      if (!(error instanceof ResourceStartDrainError)) throw new Error('expected drain failure');
      expect(error.failures).toMatchObject([{ receiptId }]);
      expect(String(error.failures[0]?.error)).toContain(
        `Unreadable start binding 'stage-b' of receipt '${receiptId}'`
      );
      expect(await setupped.store.listFailedHostDrains()).toMatchObject([{ hostId: 'host' }]);
    }
    expect(setupped.started).toEqual([next.run.id]);
    expect(await stageRuns()).toEqual([]);
    expect((await setupped.store.getResourceStartRequest(requestId))?.status).toBe('withdrawn');
    expect((await setupped.store.getStartReceipt(receiptId))?.damagedBindings).toMatchObject([
      { bindingId: 'stage-b' },
    ]);
  }
);

const stageRuns = async () =>
  (
    await getDatabase().query<{ id: string }>(
      "SELECT id FROM remote_agent_workflow_runs WHERE workflow_name = 'stage-b'"
    )
  ).rows.map(row => row.id);

test("a queued start whose trigger file changed leaves the queue and starts once, with the new inputs and its item's run config", async () => {
  const setupped = await setup();
  const { receiptId, release, requestId } = await queueB(setupped);
  // The item's config changes while its start waits; the start prepared again reads it.
  const [{ item_id: itemId }] = (
    await getDatabase().query<{ item_id: string }>(
      "SELECT item_id FROM remote_agent_workflow_runs WHERE workflow_name = 'stage-a'"
    )
  ).rows;
  const item = await setupped.store.getItem(itemId);
  await setupped.store.recordItemRunConfigs({
    items: [{ projectKey: String(item?.projectKey), key: String(item?.key) }],
    config: sealWorkflowRunConfig({ docsPath: 'docs/stage' }, { kind: 'cli', label: 'test' }),
    via: 'cli',
    by: null,
    byProof: null,
    fromRun: null,
  });

  await stage(['task']);
  await trigger(afterA({ task: { input: 'issue' } }), 1);
  await release();
  await setupped.pass();

  const admitted = await startedInputs(setupped, receiptId);
  expect(admitted).toEqual({ status: 'admitted', inputs: { task: 'Fix the login page' } });
  const runs = await stageRuns();
  expect(runs).toHaveLength(1);
  expect(setupped.started).toEqual(runs);
  const run = await setupped.store.getWorkflowRun(String(runs[0]));
  const sealed = readWorkflowRunConfigMetadata(run?.metadata);
  expect(sealed && unsealWorkflowRunConfig(sealed).docsPath).toBe('docs/stage');
  // The start kept its id through the send-back, and its run has it.
  expect(String(runs[0])).toBe(requestId);
  expect(await startNamed(setupped.store, requestId)).toMatchObject({
    startId: requestId,
    receiptId,
    bindingId: 'stage-b',
    start: { status: 'admitted', runId: requestId },
  });
});

/** Give the receipt the revision an older Archon recorded: a hash of the file's binding alone. */
async function olderRevision(receiptId: string): Promise<void> {
  const file = JSON.parse(await readFile(join(getTriggersPath(), 'stage-b.json'), 'utf8'));
  await setRevision(
    receiptId,
    createHash('sha256').update(JSON.stringify(file.binding)).digest('hex')
  );
}

const setRevision = (receiptId: string, revision: string | null) =>
  getDatabase().query(
    'UPDATE remote_agent_start_receipt_bindings SET binding_revision = $1 WHERE receipt_id = $2',
    [revision, receiptId]
  );

test('a queued start runs as prepared, on its captured source, when only its workflow changed', async () => {
  const setupped = await setup();
  const { receiptId, release, requestId } = await queueB(setupped);
  await stage([]);
  await release();
  await setupped.pass();

  expect(await startedInputs(setupped, receiptId)).toEqual({
    status: 'admitted',
    inputs: { issue: 'Fix the login page' },
  });
  expect(setupped.started).toEqual([requestId]);
  const source = readWorkflowSourceState(
    (await setupped.store.getWorkflowRun(requestId))?.metadata
  );
  expect(source.kind === 'recorded' && existsSync(source.record.root)).toBe(true);
});

/** The request a queued receipt's binding holds now. */
const requestOf = async ({ store }: Setup, receiptId: string) =>
  (await store.getStartReceipt(receiptId))?.bindings[0]?.disposition?.requestId;

/** Where the source its queued request runs was captured, which each preparation does anew. */
const captureOf = async ({ store }: Setup, receiptId: string) => {
  const [binding] = (await store.getStartReceipt(receiptId))?.bindings ?? [];
  const request = await store.getResourceStartRequest(String(binding?.requestId));
  return (request?.launch.run.metadata.workflow_source as { root: string } | undefined)?.root;
};

const unrevised = (receiptId: string) => setRevision(receiptId, null);

test.each([
  ['an older revision', olderRevision],
  ['no revision', unrevised],
])('a queued start recorded with %s is rebuilt once, then kept', async (_case, revision) => {
  const setupped = await setup();
  const { receiptId, release, requestId } = await queueB(setupped);
  const captured = await captureOf(setupped, receiptId);
  await revision(receiptId);
  await setupped.pass();
  const rebuilt = await captureOf(setupped, receiptId);
  expect(rebuilt).toBeString();
  expect(rebuilt).not.toBe(captured);
  await setupped.pass();
  expect(await captureOf(setupped, receiptId)).toBe(rebuilt);
  // Prepared again, it is the same start.
  expect(await requestOf(setupped, receiptId)).toBe(requestId);

  await release();
  await setupped.pass();
  expect(await startedInputs(setupped, receiptId)).toEqual({
    status: 'admitted',
    inputs: { issue: 'Fix the login page' },
  });
  expect(setupped.started).toEqual([requestId]);
});

test.each([
  ['an older revision', olderRevision],
  ['no revision', unrevised],
])('a queued start recorded with %s follows a mapping-only change', async (_case, revision) => {
  const setupped = await setup();
  const { receiptId, release } = await queueB(setupped);
  await revision(receiptId);
  await stage(['task']);
  await trigger(afterA({ task: { input: 'issue' } }), 1);
  await release();
  await setupped.pass();

  expect(await startedInputs(setupped, receiptId)).toEqual({
    status: 'admitted',
    inputs: { task: 'Fix the login page' },
  });
  expect(await stageRuns()).toHaveLength(1);
});

test('a queued start whose file changed is prepared again, even when its inputs map the same', async () => {
  const setupped = await setup();
  // The run was given its item's key, so mapping the key instead maps the same value.
  const { receiptId, release, requestId } = await queueB(setupped, {}, 'issue-1');
  const captured = await captureOf(setupped, receiptId);
  await trigger(afterA({ issue: { item: 'key' } }), 1);
  await release();
  await setupped.pass();

  expect(await startedInputs(setupped, receiptId)).toEqual({
    status: 'admitted',
    inputs: { issue: 'issue-1' },
  });
  // The capture it was sent back with is released; its run reads the one it was prepared with.
  const kept = await captureOf(setupped, receiptId);
  expect(kept).not.toBe(captured);
  expect([captured, kept].map(root => existsSync(String(root)))).toEqual([false, true]);
  expect(setupped.started).toEqual([requestId]);
});

test.each([
  {
    change: 'edited',
    // An ordinary start would follow the new file; a retry must not.
    act: () => trigger(afterA({ issue: { item: 'key' } }), 3),
    error: 'changed since the start was refused',
  },
  {
    change: 'removed',
    // An ordinary start with no file runs as it is; a retry must not.
    act: () => rm(join(getTriggersPath(), 'stage-b.json')),
    error: 'the binding was removed',
  },
])(
  'a queued retry whose trigger file was $change is refused when it is prepared again',
  async ({ act, error }) => {
    const setupped = await setup();
    await stage(['issue']);
    await trigger(afterA({ issue: { input: 'issue' } }), 1);
    const release = await holdPool(setupped);
    // A retry of an earlier refused receipt, queued behind the held pool.
    const receiptId = await endA(setupped, 'Fix the login page', {}, [], {
      retries: crypto.randomUUID(),
    });
    await setupped.pass();
    expect(
      (await setupped.store.getStartReceipt(receiptId))?.bindings[0]?.disposition?.status
    ).toBe('queued');
    await act();
    await release();
    await setupped.pass();

    expect(await stageRuns()).toEqual([]);
    expect((await setupped.store.getStartReceipt(receiptId))?.bindings[0]).toMatchObject({
      status: 'rejected',
      error: expect.stringContaining(error),
    });
  }
);

test('a queued start whose file newly takes a checkout without a hand-off is refused on its item', async () => {
  const setupped = await setup();
  const { receiptId, release } = await queueB(setupped, {}, 'Fix the login page', {
    kind: 'default',
  });
  await trigger(
    {
      runEnded: {
        workflowName: 'stage-a',
        outcome: 'done',
        inputs: { issue: { input: 'issue' } },
        checkout: 'ended-run',
      },
    },
    1,
    'stage-b',
    { isolation: { kind: 'default' } }
  );
  await release();
  await setupped.pass();

  expect(await stageRuns()).toEqual([]);
  expect(setupped.started).toEqual([]);
  expect((await setupped.store.getStartReceipt(receiptId))?.bindings[0]).toMatchObject({
    status: 'rejected',
    error: expect.any(String),
  });
  const stopped = await setupped.store.listStoppedItemRuns();
  expect(stopped.find(run => 'id' in run)?.metadata.item_stopped).toMatchObject({
    refused: [expect.objectContaining({ reason: 'checkout_refused' })],
  });
});

test("a start's file is the one registering its source on its host", async () => {
  const setupped = await setup();
  const { receiptId, release } = await queueB(setupped);
  await stage(['task']);
  await rm(join(getTriggersPath(), 'stage-b.json'));
  await trigger(afterA({ issue: { input: 'issue' } }), 1, 'stage-b', {
    file: 'aa.json',
    hostId: 'elsewhere',
  });
  await trigger(afterA({ task: { input: 'issue' } }), 1, 'stage-b', { file: 'zz.json' });
  await release();
  await setupped.pass();

  expect(await startedInputs(setupped, receiptId)).toEqual({
    status: 'admitted',
    inputs: { task: 'Fix the login page' },
  });
});

const removedDetail = (hostId = 'host') =>
  `no trigger file registers 'stage-b' on host '${hostId}' any more: the binding was removed`;

/** The start refused on its item because its file was removed, and listed in attention. */
async function expectRemovedRefusal(
  setupped: Setup,
  receiptId: string,
  hostId?: string
): Promise<void> {
  expect(await stageRuns()).toEqual([]);
  expect(setupped.started).toEqual([]);
  expect((await setupped.store.getStartReceipt(receiptId))?.bindings[0]).toMatchObject({
    status: 'rejected',
    error: removedDetail(hostId),
  });
  // Read as attention reads it: the item is stopped, with the refusal.
  expect(await stoppedItems(setupped.store)).toMatchObject([
    {
      kind: 'stopped',
      item: { key: 'issue-1' },
      refused: [{ receiptId, reason: 'launch_preparation_failed', problem: removedDetail(hostId) }],
    },
  ]);
}

test('a queued start whose trigger file was removed is refused on its item', async () => {
  const setupped = await setup();
  const { receiptId, release } = await queueB(setupped);
  await rm(join(getTriggersPath(), 'stage-b.json'));
  await release();
  await setupped.pass();

  await expectRemovedRefusal(setupped, receiptId);
});

test('a pending start whose trigger file was removed is refused on its item', async () => {
  const setupped = await setup();
  await stage(['issue']);
  await trigger(afterA({ issue: { input: 'issue' } }));
  const receiptId = await endA(setupped, 'Fix the login page');
  await rm(join(getTriggersPath(), 'stage-b.json'));
  await setupped.pass();

  await expectRemovedRefusal(setupped, receiptId);
  // The retry the stop offers starts it once the binding is registered again unchanged.
  await trigger(afterA({ issue: { input: 'issue' } }));
  expect(
    await retryRefusedStart(setupped.host, keptMessageRetry(setupped.host, {}), receiptId)
  ).toMatchObject({ kind: 'retried' });
});

/**
 * A start on `elsewhere` queued behind the held pool, whose only trigger file this home read
 * (as `trigger add` does) and then lost; returns it and the release of the pool.
 */
async function queueElsewhere(setupped: Setup) {
  await stage(['issue']);
  await trigger(afterA({ issue: { input: 'issue' } }), 1, 'stage-b', { hostId: 'elsewhere' });
  expect(await drainedHosts(setupped.store)).toContain('elsewhere');
  const release = await holdPool(setupped);
  const receiptId = await endA(setupped, 'Fix the login page');
  await setupped.pass('elsewhere');
  const [binding] = (await setupped.store.getStartReceipt(receiptId))?.bindings ?? [];
  expect(binding?.disposition?.status).toBe('queued');
  await rm(join(getTriggersPath(), 'stage-b.json'));
  await release();
  return receiptId;
}

test('a queued start on a host whose only trigger file was removed is refused on its item', async () => {
  const setupped = await setup();
  const receiptId = await queueElsewhere(setupped);
  await setupped.pass('elsewhere');

  await expectRemovedRefusal(setupped, receiptId, 'elsewhere');
});

test('a start with no trigger file on a host only an observing event binding names is refused on its item', async () => {
  const setupped = await setup();
  await stage(['issue']);
  await trigger(afterA({ issue: { input: 'issue' } }), 1, 'stage-b', { hostId: 'elsewhere' });
  const receiptId = await endA(setupped, 'Fix the login page');
  // Gone before any command read the host from it.
  await rm(join(getTriggersPath(), 'stage-b.json'));
  await writeEventFiles([
    {
      sourceInstanceId: 'forge',
      module: 'archon:github',
      config: {},
      observe: { everySeconds: 60 },
      bindings: [{ binding: { bindingId: 'label', hostId: 'elsewhere' } }],
    },
  ]);
  await setupped.pass('elsewhere');

  await expectRemovedRefusal(setupped, receiptId, 'elsewhere');
});

test('a start of a host this home released runs as it is when its file is gone', async () => {
  const setupped = await setup();
  const receiptId = await queueElsewhere(setupped);
  const path = getTriggerHostPath();
  const file = JSON.parse(await readFile(path, 'utf8')) as Record<string, unknown>;
  await writeFile(path, JSON.stringify({ ...file, fileHostIds: [] }));
  await setupped.pass('elsewhere');

  expect(await startedInputs(setupped, receiptId)).toEqual({
    status: 'admitted',
    inputs: { issue: 'Fix the login page' },
  });
});

test('a start with no file, beside a file that names no source, waits and the drain names that file', async () => {
  const setupped = await setup();
  await stage(['issue']);
  await trigger(afterA({ issue: { input: 'issue' } }));
  const receiptId = await endA(setupped, 'Fix the login page');
  await rm(join(getTriggersPath(), 'stage-b.json'));
  await writeFile(join(getTriggersPath(), 'broken.json'), '{ not json');
  const reported = await setupped.pass().catch((error: unknown) => error);

  expect(reported).toBeInstanceOf(ResourceStartDrainError);
  expect((reported as ResourceStartDrainError).failures).toMatchObject([
    { receiptId, error: { message: expect.stringContaining('broken.json') } },
  ]);
  expect(setupped.started).toEqual([]);
  expect((await setupped.store.getStartReceipt(receiptId))?.bindings[0]?.status).toBe('pending');
});

test('a start refused after its causing run was deleted is listed, with the reason on its binding', async () => {
  const setupped = await setup();
  await stage(['issue']);
  await trigger(afterA({ issue: { input: 'issue' } }));
  const receiptId = await endA(setupped, 'Fix the login page');
  const ended = await getDatabase().query<{ id: string }>(
    "SELECT id FROM remote_agent_workflow_runs WHERE workflow_name = 'stage-a'"
  );
  const endedId = String(ended.rows[0]?.id);
  await getDatabase().query(
    "UPDATE remote_agent_workflow_runs SET started_at = datetime(started_at, '-30 days'), active_phase_started_at = NULL, completed_at = datetime(started_at, '-30 days') WHERE id = $1",
    [endedId]
  );
  expect(
    (await setupped.store.deleteOldWorkflowRuns(7, { limit: 100 })).runs.map(run => run.id)
  ).toEqual([endedId]);
  await stage(['task']);
  await trigger(afterA({ task: { input: 'issue' } }));
  await setupped.pass();

  expect(await stageRuns()).toEqual([]);
  expect((await setupped.store.getStartReceipt(receiptId))?.bindings[0]).toMatchObject({
    status: 'rejected',
    error: expect.stringContaining('stage-b.json'),
  });
  expect(await setupped.store.listRefusedStarts()).toMatchObject([
    { receiptId, workflow: 'stage-b', itemKey: 'issue-1' },
  ]);
});

test('on a replaced engine a refusal by the trigger file waits for the installed one, and an unreadable file is still tried', async () => {
  const setupped = await setup();
  await stage(['issue']);
  await trigger(afterA({ issue: { input: 'issue' } }));
  const receiptId = await endA(setupped, 'Fix the login page');
  const file = join(getTriggersPath(), 'stage-b.json');
  const registered = await readFile(file, 'utf8');
  const changed = spyOn(engineFingerprint, 'engineChangedSinceLoad').mockReturnValue(true);
  try {
    await writeFile(file, '{ not json');
    for (let pass = 0; pass < 2; pass += 1)
      await expect(setupped.pass()).rejects.toBeInstanceOf(ResourceStartDrainError);
    expect(await bindingIn(setupped, receiptId)).toMatchObject({
      status: 'pending',
      error: expect.stringMatching(/installed engine.*stage-b\.json/),
    });

    await rm(file);
    await expect(setupped.pass()).rejects.toBeInstanceOf(ResourceStartDrainError);
    expect(await bindingIn(setupped, receiptId)).toMatchObject({
      status: 'pending',
      error: expect.stringMatching(/installed engine/),
    });
    expect(setupped.refusedStarts).toEqual([]);

    await writeFile(file, registered);
    changed.mockReturnValue(false);
    await setupped.pass();
    expect(setupped.started).toHaveLength(1);
  } finally {
    changed.mockRestore();
  }
});

test('an unreadable trigger file of another source does not affect a start whose own file is found', async () => {
  const setupped = await setup();
  const { receiptId, release } = await queueB(setupped);
  await stage(['task']);
  await trigger(afterA({ task: { input: 'issue' } }), 1);
  await writeFile(join(getTriggersPath(), 'broken.json'), '{ not json');
  await release();
  await setupped.pass();

  expect(await startedInputs(setupped, receiptId)).toEqual({
    status: 'admitted',
    inputs: { task: 'Fix the login page' },
  });
});

// The 2026-12-09 incident: a pack dropped the stage its binding starts, beside a file that
// does not read. Nothing about bindings is checked at admission, so every run and hand start
// on the install is admitted; `run-ended-hand.integration.spec.ts` follows the feeding run's
// end to its refused start.
test('a binding whose stage is gone, beside a file that does not read, refuses no run or hand start', async () => {
  const { host, store, runs } = await setup();
  // stage-b, the workflow the binding starts, is not written: the pack dropped it.
  await writeFile(
    join(project, '.archon/workflows/stage-a.yaml'),
    'name: stage-a\ndescription: A\nworktree:\n  enabled: false\nnodes:\n  - id: a\n    bash: echo a\n'
  );
  await trigger(afterA({}));
  await writeFile(join(getTriggersPath(), 'broken.json'), '{ not json');
  const elsewhere = join(root, 'elsewhere');
  await mkdir(elsewhere, { recursive: true });
  const other = await registerFolder(host.records.codebases, elsewhere, 'elsewhere');
  const { workflows } = await discoverWorkflowsWithConfig(project, loadConfig);
  const stageA = workflows.find(found => found.workflow.name === 'stage-a')?.workflow;
  if (!stageA) throw new Error('stage-a did not load');

  // The feeding run on the item, and hand starts in this project and another.
  for (const created of [
    { ...runs, workflow_name: 'stage-a' },
    { codebase_id: runs.codebase_id, user_message: '', workflow_name: 'stage-a' },
    { codebase_id: other.codebaseId, user_message: '', workflow_name: 'stage-a' },
  ]) {
    const run = await store.createWorkflowRun(created);
    expect(pendingStartRefusal(stageA, run, {})).toBeUndefined();
  }
});

const askOf = (question: string): ItemAsk => ({
  question,
  context: 'Two ways to go.',
  options: [
    { id: 'keep', does: 'Keep it.', cost: 'More to keep.' },
    { id: 'drop', does: 'Drop it.', cost: 'Configs break.' },
  ],
  recommendation: { option: 'keep', why: 'Nothing depends on dropping it.' },
  artifacts: [],
});

/** Close the one ask a new `plan` run leaves on its item, and return the receipt it starts. */
async function settleAsk(
  { store, runs }: Setup,
  question = 'Keep the flag?',
  handoff?: CheckoutHandoff
): Promise<string> {
  const run = await store.createWorkflowRun({
    ...runs,
    ...(handoff ? { id: handoff.runId } : {}),
    workflow_name: 'plan',
    metadata: {
      inputs: { issue: 'Fix the login page' },
      ...(handoff ? asksCheckoutMetadata({ handoff, worktree: project }) : {}),
    },
  });
  await store.claimPendingWorkflowRun(run.id);
  await store.completeWorkflowRun(run.id, { duration_ms: 1 }, undefined, {
    asks: [askOf(question)],
  });
  const [ask] = await store.listItemAsks(String(run.item_id));
  if (!ask || !('id' in ask)) throw new Error('no ask');
  // The close writes the start its settlement causes, from the file as it is now.
  const closed = await store.withdrawItemAsk({
    askId: ask.id,
    via: 'cli',
    by: { declared: 'maintainer' },
    byProof: 'declared',
    fromRun: null,
  });
  const receiptId = closed.kind === 'closed' ? closed.startReceipts[0]?.receipt.id : undefined;
  if (!receiptId) throw new Error(`the settlement started nothing: ${JSON.stringify(closed)}`);
  return receiptId;
}

test('a pending start of settled asks is rebuilt from the answers when its file changed', async () => {
  const setupped = await setup();
  await stage(['notes']);
  const settled = (inputs: Record<string, unknown>) => ({
    asksSettled: { workflowName: 'plan', settled: 'any', inputs },
  });
  await trigger(settled({ notes: { answers: true } }));
  const receiptId = await settleAsk(setupped);

  await stage(['decision']);
  await trigger(settled({ decision: { answers: true } }));
  await setupped.pass();

  const { status, inputs } = await startedInputs(setupped, receiptId);
  expect(status).toBe('admitted');
  expect(inputs).toMatchObject({ decision: expect.stringContaining('Keep the flag?') });
});

/** A failed run of stage-a on issue-1 given an issue, and the receipt its failure writes. */
async function failA({ store, runs, onDeps }: Setup): Promise<string> {
  const inputs = { issue: 'Fix the login page' };
  const run = await store.createWorkflowRun({
    ...runs,
    workflow_name: 'stage-a',
    metadata: { inputs },
  });
  await store.claimPendingWorkflowRun(run.id);
  const claimed = await store.getWorkflowRun(run.id);
  if (!claimed) throw new Error('run missing');
  const [receipt] = await createRunFailedStarts({
    ...onDeps,
    endedCheckout: () => Promise.reject(new Error('no checkout here')),
    readItemAnswers: () => Promise.reject(new Error('no answers here')),
  })({ run: claimed, declaredInputs: ['issue'], inputs, failure: 1 });
  if (!receipt) throw new Error('no start matched');
  await store.failWorkflowRun(run.id, 'boom');
  return (await store.acceptStartReceipt(receipt)).receiptId;
}

// Each starts stage-b with an `issue` that is not the run's own input, until its file is edited.
for (const [event, workflowName, first, cause] of [
  ['runFailed', 'stage-a', { item: 'key' }, failA],
  ['asksSettled', 'plan', { answers: true }, settleAsk],
] as const) {
  const reading = (issue: Record<string, unknown>) => ({
    [event]: {
      workflowName,
      ...(event === 'asksSettled' ? { settled: 'any' } : {}),
      inputs: { issue },
    },
  });
  /** A pending start whose file is edited to read the run's input `name`, after a pass. */
  const editedToRead = async (name: string) => {
    const setupped = await setup();
    await writeFile(
      join(project, '.archon/workflows/plan.yaml'),
      'name: plan\ndescription: Plan\ninputs:\n  issue: { required: true }\nnodes:\n  - id: a\n    bash: echo a\n'
    );
    await stage(['issue']);
    await trigger(reading(first));
    const receiptId = await cause(setupped);
    await trigger(reading({ input: name }));
    await setupped.pass();
    return { setupped, receiptId };
  };

  test(`a pending ${event} start whose file now reads an undeclared input is refused`, async () => {
    const { setupped, receiptId } = await editedToRead('isue');
    expect(setupped.started).toEqual([]);
    expect(setupped.refusedStarts).toMatchObject([{ receiptId, reason: 'inputs_unmapped' }]);
    expect((await setupped.store.getStartReceipt(receiptId))?.bindings[0]).toMatchObject({
      status: 'rejected',
      error: expect.stringContaining(
        `input 'issue' reads 'isue', which '${workflowName}' does not declare`
      ),
    });
  });

  test(`a pending ${event} start whose file now reads a declared input starts with it`, async () => {
    const { setupped, receiptId } = await editedToRead('issue');
    expect(await startedInputs(setupped, receiptId)).toEqual({
      status: 'admitted',
      inputs: { issue: 'Fix the login page' },
    });
  });
}

test('a pending start of settled asks whose file newly takes a checkout without a hand-off is refused', async () => {
  const setupped = await setup();
  const { store } = setupped;
  await stage(['notes']);
  const settled = (checkout?: 'asking-run') => ({
    asksSettled: {
      workflowName: 'plan',
      settled: 'any',
      inputs: { notes: { answers: true } },
      ...(checkout === undefined ? {} : { checkout }),
    },
  });
  await trigger(settled(), 5, 'stage-b', { isolation: { kind: 'default' } });
  const receiptId = await settleAsk(setupped);
  // Only the checkout changes: the receipt keeps its revision and its revisioned file's mapping.
  await trigger(settled('asking-run'), 5, 'stage-b', { isolation: { kind: 'default' } });
  await setupped.pass();

  expect(await stageRuns()).toEqual([]);
  expect(setupped.started).toEqual([]);
  expect((await store.getStartReceipt(receiptId))?.bindings[0]).toMatchObject({
    status: 'rejected',
    error: expect.any(String),
  });
  const stopped = await store.listStoppedItemRuns();
  expect(stopped.find(run => 'id' in run)?.metadata.item_stopped).toMatchObject({
    refused: [expect.objectContaining({ reason: 'checkout_refused' })],
  });
});

test('a pending start of settled asks keeps the hand-off its asking run recorded', async () => {
  const setupped = await setup('repo');
  const { store } = setupped;
  await stage(['notes'], true);
  const settled = (inputs: Record<string, unknown>) => ({
    asksSettled: {
      workflowName: 'plan',
      settled: 'any',
      inputs,
      checkout: 'asking-run' as const,
    },
  });
  await trigger(settled({ notes: { answers: true } }), 5, 'stage-b', {
    isolation: { kind: 'default' },
  });
  const handoff = {
    runId: crypto.randomUUID(),
    branch: 'archon/plan-1',
    commit: 'b'.repeat(40),
  };
  const receiptId = await settleAsk(setupped, 'Keep the flag?', handoff);

  await stage(['notes', 'decision'], true);
  await trigger(settled({ notes: { answers: true }, decision: { answers: true } }), 5, 'stage-b', {
    isolation: { kind: 'default' },
  });
  await setupped.pass();

  const [binding] = (await store.getStartReceipt(receiptId))?.bindings ?? [];
  expect(binding?.disposition?.status).toBe('admitted');
  expect(binding?.intent).toMatchObject({
    checkoutFrom: handoff,
    launch: { isolation: { kind: 'worktree', branch: handoff.branch } },
  });
});

test('a returned start whose source cannot be removed is reported, and the start admitted after it still runs', async () => {
  const { host, store, codebaseId, started, pass } = await setup();
  const launch = (metadata: Record<string, unknown> = {}): PreparedWorkflowLaunch => ({
    version: 2,
    run: {
      id: crypto.randomUUID(),
      workflow_name: 'stage-b',
      codebase_id: codebaseId,
      user_message: '',
      metadata: metadata as PreparedWorkflowLaunch['run']['metadata'],
    },
    execution: { cwd: project, conversationId: 'test', isolation: { kind: 'in-place' } },
  });
  const start = { resource: 'pool', capacity: 1, hostId: 'host', overlap: 'queue' } as const;
  const holder = launch();
  const next = launch();
  for (const each of [holder, next]) await store.admitResourceStart({ ...start, launch: each });
  await store.cancelWorkflowRun(holder.run.id);
  const returned = launch({ workflow_source: 'unreadable' });
  const drain = host.deps.store.drainResourceStarts;
  let first = true;
  host.deps.store.drainResourceStarts = async options => {
    const decisions = await drain(options);
    if (!first) return decisions;
    first = false;
    return [{ status: 'returned', requestId: returned.run.id, launch: returned }, ...decisions];
  };
  const reported = await pass().catch((error: unknown) => error);
  expect(started).toEqual([next.run.id]);
  expect(reported).toBeInstanceOf(ResourceStartDrainError);
});

/** The triggers directory cannot be listed while `call` runs: a file is in its place. */
async function withBusyTriggers<T>(call: () => Promise<T>): Promise<T> {
  const away = `${getTriggersPath()}-away`;
  await rename(getTriggersPath(), away);
  await writeFile(getTriggersPath(), '');
  try {
    return await call();
  } finally {
    await rm(getTriggersPath());
    await rename(away, getTriggersPath());
  }
}

/** What attention lists of hosts that could not start waiting work. */
const listedHosts = async ({ store }: Setup) =>
  drainFailedItems(store, await store.listFailedHostDrains(), []);

/** Two pending starts of stage-b, oldest first. */
async function twoPending(setupped: Setup): Promise<[string, string]> {
  await stage(['issue']);
  await trigger(afterA({ issue: { input: 'issue' } }));
  return [await endA(setupped, 'one'), await endA(setupped, 'two')];
}

const bindingIn = async ({ store }: Setup, receiptId: string) =>
  (await store.getStartReceipt(receiptId))?.bindings[0];

test('a start a fault stopped keeps the reason and is listed, until a later drain starts it', async () => {
  const setupped = await setup();
  const receipts = await twoPending(setupped);
  const { host, store } = setupped;
  const reason = expect.stringContaining('ENOTDIR');

  // As the command that wrote it prepares it: no drain of the host is recorded.
  await withBusyTriggers(() =>
    startReceiptBindings(
      { ...host, hostId: 'host', startAdmitted: async () => null },
      new Set([receipts[0]])
    ).catch(() => undefined)
  );
  expect(await bindingIn(setupped, receipts[0])).toMatchObject({
    status: 'pending',
    error: reason,
  });
  const start = { kind: 'trigger', bindingId: 'stage-b', workflow: 'stage-b' };
  const [item, ...others] = await listedHosts(setupped);
  expect(others).toEqual([]);
  expect(item).toMatchObject({
    host: { hostId: 'host', cause: null, failedAt: null },
    pausedAt: (await store.getStartReceipt(receipts[0]))?.receivedAt,
    starts: [{ ...start, receiptId: receipts[0], reason }],
    drainWith: 'archon trigger drain --host host',
  });
  // With no waker running, `no_waker` lists only the other one: each start is listed once.
  expect(await installNoWakerItems(store, 'wakes_none')).toMatchObject([
    { starts: [{ ...start, receiptId: receipts[1], reason: null }] },
  ]);

  // A failed drain of the host lists its starts in the same one item.
  await withBusyTriggers(() => setupped.pass().catch(() => undefined));
  expect(await listedHosts(setupped)).toMatchObject([
    {
      host: { hostId: 'host', cause: reason },
      starts: receipts.map(receiptId => ({ ...start, receiptId, reason })),
    },
  ]);

  await setupped.pass();
  // Both starts are on one item, so the second waits its turn there.
  expect(setupped.started).toHaveLength(1);
  for (const [index, status] of ['admitted', 'queued'].entries())
    expect(await bindingIn(setupped, receipts[index]!)).toMatchObject({
      error: null,
      disposition: { status },
    });
  expect(await listedHosts(setupped)).toEqual([]);
  const { rows } = await getDatabase().query('SELECT id FROM remote_agent_start_receipts');
  expect(rows).toHaveLength(2);
});

test('a fault before the claim is stored on each start, once, and does not end the pass', async () => {
  const setupped = await setup();
  const receipts = await twoPending(setupped);
  const { host, store } = setupped;
  let faults = 0;
  let written = 0;
  const pass = () =>
    drainResourceStartHost({
      ...host,
      deps: {
        ...host.deps,
        store: {
          ...store,
          holdsKeeping: async () => {
            faults += 1;
            throw new Error('the store is busy');
          },
          resetStartBindingPreparation: async input => {
            written += 1;
            return store.resetStartBindingPreparation(input);
          },
        },
      },
      hostId: 'host',
      startAdmitted: async () => null,
    }).catch((error: unknown) => error);
  // Any hold makes a pass ask, of each start, what keeps it.
  await store.setHold({
    target: {
      scope: 'project',
      projectKey: 'elsewhere',
      project: { id: 'elsewhere', name: 'elsewhere' },
    } as never,
    setBy: 'operator',
    reason: null,
  });
  await pass();
  await pass();
  expect(faults).toBe(4);
  expect(written).toBe(2);
  for (const receiptId of receipts)
    expect(await bindingIn(setupped, receiptId)).toMatchObject({
      status: 'pending',
      error: 'the store is busy',
    });
});

test('while the holds cannot be read nothing starts, and each waiting start stores that, its secrets masked', async () => {
  registerSecret('hold-store-secret-1234');
  const setupped = await setup();
  const [receiptId] = await twoPending(setupped);
  const { host, store } = setupped;
  const pass = (listHolds: typeof store.listHolds) =>
    drainResourceStartHost({
      ...host,
      deps: { ...host.deps, store: { ...store, listHolds } },
      hostId: 'host',
      startAdmitted: async () => null,
    });
  await expect(
    pass(async () => {
      throw new Error('the holds are busy at hold-store-secret-1234');
    })
  ).rejects.toThrow();
  expect(await bindingIn(setupped, receiptId)).toMatchObject({
    status: 'pending',
    error: 'the holds are busy at [REDACTED]',
  });
  await pass(store.listHolds);
  expect(await bindingIn(setupped, receiptId)).toMatchObject({
    error: null,
    disposition: { status: 'admitted' },
  });
});

test('a reason the store does not take is reported as unrecorded, without the fault', async () => {
  const setupped = await setup();
  const [receiptId] = await twoPending(setupped);
  const { host, store } = setupped;
  const error = await withBusyTriggers(() =>
    startReceiptBindings(
      {
        ...host,
        deps: {
          ...host.deps,
          store: {
            ...store,
            resetStartBindingPreparation: async () => {
              throw new Error('disk full');
            },
          },
        },
        hostId: 'host',
        startAdmitted: async () => null,
      },
      new Set([receiptId])
    ).catch((caught: unknown) => caught)
  );
  expect(unrecordedFaults([error])).toEqual([new Error('disk full')]);
});

/** A drain of 'host' by a process of its own; with `fault`, preparing any start fails with it. */
async function passOfNewProcess({ started }: Setup, fault?: string): Promise<void> {
  const host = createSqlWorkflowHost();
  const store = fault
    ? {
        ...host.deps.store,
        completeStartBindingPreparation: async () => {
          throw new Error(fault);
        },
      }
    : host.deps.store;
  await drainResourceStartHost({
    ...host,
    deps: { ...host.deps, store },
    hostId: 'host',
    startAdmitted: async id => {
      started.push(id);
      return null;
    },
  });
}

/** One pending start of stage-b. */
async function onePending(setupped: Setup): Promise<string> {
  await stage(['issue']);
  await trigger(afterA({ issue: { input: 'issue' } }));
  return endA(setupped, 'one');
}

test('a start whose preparation failed once is started by a later process, at its time, and never listed', async () => {
  const setupped = await setup();
  const receiptId = await onePending(setupped);

  await passOfNewProcess(setupped, 'the fetch failed');
  const put = await bindingIn(setupped, receiptId);
  expect(put).toMatchObject({
    status: 'pending',
    error: 'the fetch failed',
    retry: { attempts: 1 },
  });
  expect(await listedHosts(setupped)).toEqual([]);
  await passOfNewProcess(setupped);
  expect(setupped.started).toEqual([]);

  setSystemTime(new Date(put?.retry?.at ?? ''));
  await passOfNewProcess(setupped);
  expect(setupped.started).toEqual([put?.startId ?? '']);
  expect(await bindingIn(setupped, receiptId)).toMatchObject({ error: null, retry: null });
});

test('a start whose preparation goes on failing is refused once with the last reason, and can be retried', async () => {
  const setupped = await setup();
  const receiptId = await onePending(setupped);

  for (const attempt of [1, 2, 3]) {
    await passOfNewProcess(setupped, `fault ${String(attempt)}`);
    const { status, retry } = (await bindingIn(setupped, receiptId)) ?? {};
    expect({ status, attempts: retry?.attempts }).toEqual({ status: 'pending', attempts: attempt });
    setSystemTime(new Date(retry?.at ?? ''));
  }
  await expect(passOfNewProcess(setupped, 'fault 4')).rejects.toThrow();
  expect(await bindingIn(setupped, receiptId)).toMatchObject({
    status: 'rejected',
    refusal: { reason: 'launch_preparation_failed', problem: 'fault 4' },
  });
  expect(
    await retryRefusedStart(setupped.host, keptMessageRetry(setupped.host, {}), receiptId)
  ).toMatchObject({ kind: 'retried' });
});
