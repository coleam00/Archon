// @archon-test-isolated
/**
 * A webhook delivery whose binding was rejected before its start was recorded (by its source
 * while mapping the event, for its run-as user, or while its wake was resolved) starts again when the delivery is
 * redelivered after the cause is fixed: through the real GitHub and Standard
 * Webhooks plugins, the real receive path and a real SQLite store. The message of a source that
 * can map it again, as Standard Webhooks can, is kept too, and `archon start retry` starts it
 * without its sender; a GitHub delivery only its redelivery brings back.
 */
import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { execFileSync } from 'node:child_process';
import { createHash, createHmac } from 'node:crypto';
import { mkdtemp, realpath, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { bundledSourcePlugins } from '@archon/adapters/sources/bundled';
import { closeDatabase, getDatabase, resetDatabase } from '@archon/core/db/connection';
import { sourceBells } from '@archon/core/db/source-bells';
import { attentionQueueSource } from '@archon/core/operations/attention-queue';
import { invokeOperation } from '@archon/core/operations/operation';
import { startOperationEntries } from '@archon/core/operations/start-operations';
import { startRetryDeps } from '@archon/core/operations/start-retry';
import { sweepKeptMessages } from '@archon/core/db/kept-messages';
import { keptMessageRetry } from '@archon/core/workflows/kept-message-retry';
import { retryRefusedStart } from '@archon/core/workflows/retry-start';
import {
  loadTestSourceHost,
  writeEventFiles,
} from '@archon/core/workflows/event-files.test-fixture';
import { getEventsPath } from '@archon/core/workflows/event-files';
import { withdrawSameFault } from '@archon/core/workflows/withdraw-start';
import type { WebhookSourceHostDependencies } from '@archon/core/workflows/source-plugins';
import { createSqlWorkflowHost } from '@archon/core/workflows/sql-host';
import { createWorkflowStore } from '@archon/core/workflows/store-adapter';
import { getLogLevel, setLogLevel, setLogSink } from '@archon/paths';
import { removeTempTree } from '@archon/paths/test-utils';
import { listAttentionQueue } from '@archon/workflows/attention-queue';
import type { MappingFault } from '@archon/workflows/schemas/mapping-fault';
import type { JsonValue } from '@archon/workflows/output-ref';
import { attentionItemWithoutRunLines } from '@archon/workflows/attention-text';

const PROJECT_ID = '33333333-3333-4333-8333-333333333333';
const USER_ID = '22222222-2222-4222-8222-222222222222';
/** A user id this install does not know. */
const NOBODY = '99999999-9999-4999-8999-999999999999';
const GITHUB_SECRET = 'redelivery-secret';
const STANDARD_SECRET = `whsec_${Buffer.from('standard-redelivery-secret').toString('base64')}`;
const ENV_KEYS = ['ARCHON_HOME', 'DATABASE_URL', 'REDELIVERY_GITHUB', 'REDELIVERY_STANDARD'];
const originalEnv = Object.fromEntries(ENV_KEYS.map(key => [key, process.env[key]]));
let root = '';

beforeEach(async () => {
  root = await realpath(await mkdtemp(join(tmpdir(), 'archon-webhook-redelivery-')));
  process.env.ARCHON_HOME = root;
  delete process.env.DATABASE_URL;
  process.env.REDELIVERY_GITHUB = GITHUB_SECRET;
  process.env.REDELIVERY_STANDARD = STANDARD_SECRET;
  resetDatabase();
  await getDatabase().query(
    `INSERT INTO remote_agent_users (id, display_name) VALUES ($1, 'Trigger actor')`,
    [USER_ID]
  );
  // A registered project whose checkout has the events' repository as a remote, so a wake has
  // items to look for its waits on.
  execFileSync('git', ['-C', root, 'init', '-q']);
  execFileSync('git', ['-C', root, 'remote', 'add', 'origin', 'https://github.com/owner/repo.git']);
  await getDatabase().query(
    `INSERT INTO remote_agent_codebases (id, name, default_cwd, ai_assistant_type) VALUES ($1, 'project', $2, 'claude')`,
    [PROJECT_ID, root]
  );
});

afterEach(async () => {
  await closeDatabase();
  for (const [key, value] of Object.entries(originalEnv))
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  await removeTempTree(root);
});

const store = () => createWorkflowStore();

/** `start retry` of one receipt, as the operation asks for it. */
const retryAlone = (receiptId: string) => {
  const host = createSqlWorkflowHost();
  return retryRefusedStart(host, keptMessageRetry(host, bundledSourcePlugins), receiptId);
};

function binding(overrides: Record<string, JsonValue>) {
  return {
    bindingId: 'react',
    hostId: 'host',
    runAsUserId: USER_ID,
    resource: 'repo:owner/repo',
    overlap: 'queue',
    launch: { cwd: root, workflowName: 'react', inputs: {}, isolation: { kind: 'default' } },
    ...overrides,
  };
}

/** A check event's binding; `overrides` break or fix its mapping. */
function checkBinding(overrides: Record<string, JsonValue>) {
  return binding({
    selector: { kind: 'check.changed', actions: ['changed'] },
    inputMapping: {},
    item: { field: 'check.unit.name', prefix: 'check-' },
    ...overrides,
  });
}

/** A receive host over the install's owned files. */
const receiveHost = (overrides: Partial<WebhookSourceHostDependencies> = {}) =>
  loadTestSourceHost(
    getEventsPath(),
    {
      acceptReceipt: (input, keep) => store().acceptStartReceipt(input, keep),
      isKnownUser: async id => id === USER_ID,
      hasDeliveryReceipt: (source, delivery) =>
        store().hasStartReceiptForDelivery(source, delivery),
      getReceipt: id => store().getStartReceipt(id),
      bells: sourceBells,
      ...overrides,
    },
    { bundled: bundledSourcePlugins }
  );

/** The receive host for a GitHub source with `bindings`: writing them again is the fix. */
async function github(bindings: ReturnType<typeof binding>[]) {
  await writeEventFiles([
    {
      sourceInstanceId: 'github',
      module: 'archon:github',
      config: { version: 1, webhookSecretEnv: 'REDELIVERY_GITHUB', host: 'github.com' },
      // Nothing observes here; a source with a binding a read serves must declare it.
      observe: { everySeconds: 180 },
      bindings: bindings.map(binding => ({ binding })),
    },
  ]);
  return receiveHost();
}

const checkRun = JSON.stringify({
  action: 'created',
  repository: { full_name: 'owner/repo' },
  sender: { id: 4242, login: 'event-author' },
  check_run: {
    id: 77,
    name: 'build',
    head_sha: 'opaque-revision-id',
    status: 'in_progress',
    conclusion: null,
    started_at: '2026-09-22T10:00:00Z',
    completed_at: null,
    pull_requests: [],
  },
});

function delivery(id: string, body = checkRun) {
  return {
    body,
    headers: {
      'x-hub-signature-256': `sha256=${createHmac('sha256', GITHUB_SECRET).update(body).digest('hex')}`,
      'x-github-delivery': id,
      'x-github-event': 'check_run',
    },
    receivedAt: new Date().toISOString(),
  };
}

interface ReceiptRow {
  id: string;
  delivery_id: string;
  retries_receipt_id: string | null;
}

async function receipts(): Promise<readonly ReceiptRow[]> {
  return (
    await getDatabase().query<ReceiptRow>(
      'SELECT id, delivery_id, retries_receipt_id FROM remote_agent_start_receipts ORDER BY received_at, rowid'
    )
  ).rows;
}

/** The binding rows of `receiptId`: status and stored refusal. */
async function bindingOf(receiptId: string) {
  const receipt = await store().getStartReceipt(receiptId);
  const [row] = receipt?.bindings ?? [];
  return { status: row?.status, refusal: row?.refusal };
}

/** Why the source refused the one binding of `receiptId`, in its words. */
async function preparationError(receiptId: string): Promise<string | undefined> {
  const row = await getDatabase().query<{ preparation_error: string }>(
    'SELECT preparation_error FROM remote_agent_start_receipt_bindings WHERE receipt_id = $1',
    [receiptId]
  );
  return row.rows[0]?.preparation_error;
}

/** The delivery a body is, whatever id GitHub sends it under. */
const deliveryOf = (body: string): string =>
  `payload:${createHash('sha256').update(body).digest('hex')}`;

/** The reason of a check wake that looked for its wait and found none open. */
const NO_OPEN_WAIT =
  "no open wait 'checks' about 'build' from 'host' on item 'check-build' in github.com/owner/repo";

const refusedStarts = async () =>
  (
    await listAttentionQueue(
      attentionQueueSource(store(), {
        findLatestByCodebaseAndWorkingPath: async () => null,
        listActive: async () => [],
      })
    )
  ).filter(item => 'kind' in item && item.kind === 'refused_start');

/** A mapping that refuses the check event, the fix, and what the fixed binding records. */
interface MappingCase {
  what: string;
  broken: Record<string, JsonValue>;
  fixed: Record<string, JsonValue>;
  reason: string;
  fault: MappingFault;
  started: 'pending' | 'unmatched';
}

describe('a GitHub delivery refused while its event was mapped', () => {
  test.each<MappingCase>([
    {
      what: 'item',
      broken: { item: { field: 'check.result' } },
      fixed: {},
      reason: "Item: field 'check.result' is missing",
      fault: { kind: 'item', field: 'check.result', problem: 'missing' },
      // Mapped now, the start is recorded for preparation.
      started: 'pending',
    },
    {
      what: 'input',
      broken: { inputMapping: { result: { source: 'field', field: 'check.result' } } },
      fixed: { inputMapping: { name: { source: 'field', field: 'check.unit.name' } } },
      reason: "Input 'result': Required event field check.result is unavailable",
      fault: { kind: 'input', input: 'result', field: 'check.result', problem: 'missing' },
      started: 'pending',
    },
    {
      what: 'wake',
      broken: { wake: { workflow: 'host', wait: 'checks', about: { field: 'check.result' } } },
      fixed: { wake: { workflow: 'host', wait: 'checks', about: { field: 'check.revision' } } },
      reason: "Wake: field 'check.result' is missing",
      fault: { kind: 'wake', field: 'check.result', problem: 'missing' },
      // About the commit now, the wake is left to the source's read of it.
      started: 'unmatched',
    },
  ])(
    'fixing its $what mapping and redelivering it evaluates it once',
    async ({ broken, fixed, reason, fault, started }) => {
      const refusing = await github([checkBinding(broken)]);
      expect(await refusing.receive('github', delivery('d-1'))).toBe('accepted');
      const [refused] = await receipts();
      const refusedId = refused?.id ?? '';
      // The refusal names the route that works for its source.
      expect(await bindingOf(refusedId)).toEqual({
        status: 'rejected',
        refusal: {
          reason: 'rejected_by_source',
          route: { kind: 'redeliver', deliveryId: 'd-1' },
          fault,
          problem: reason,
        },
      });
      expect(await preparationError(refusedId)).toBe(reason);

      const fixedHost = await github([checkBinding(fixed)]);
      expect(await fixedHost.receive('github', delivery('d-1'))).toBe('accepted');
      const [, retry] = await receipts();
      expect(retry).toEqual({
        id: expect.any(String),
        delivery_id: `${refusedId}:react`,
        retries_receipt_id: refusedId,
      });
      expect((await bindingOf(retry?.id ?? '')).status).toBe(started);
      if (started === 'unmatched')
        expect(await preparationError(retry?.id ?? '')).toBe('left_to_read');

      // A second redelivery after the one that evaluated it is a replay.
      expect(await fixedHost.receive('github', delivery('d-1'))).toBe('accepted');
      expect(await receipts()).toHaveLength(2);
    }
  );

  test('a refused binding that does not read fails the redelivery, after its sibling is evaluated', async () => {
    const broken = { item: { field: 'check.result' } };
    const refusing = await github([
      checkBinding(broken),
      checkBinding({ ...broken, bindingId: 'other' }),
    ]);
    await refusing.receive('github', delivery('d-1'));
    const [refused] = await receipts();
    const refusedId = refused?.id ?? '';
    // A refused binding stores no intent; one that is no JSON does not read.
    await getDatabase().query(
      "UPDATE remote_agent_start_receipt_bindings SET intent = '{' WHERE receipt_id = $1 AND binding_id = 'react'",
      [refusedId]
    );

    const fixed = await github([checkBinding({}), checkBinding({ bindingId: 'other' })]);
    await expect(fixed.receive('github', delivery('d-1'))).rejects.toThrow(
      `Unreadable start binding 'react' of receipt '${refusedId}'`
    );
    const [, ...retries] = await receipts();
    expect(retries).toMatchObject([{ delivery_id: `${refusedId}:other` }]);
  });

  test('attention and start retry name the redelivery, not a retry or a fire', async () => {
    const refusing = await github([
      checkBinding({ inputMapping: { result: { source: 'field', field: 'check.result' } } }),
    ]);
    await refusing.receive('github', delivery('d-1'));
    const [refused] = await receipts();
    const route =
      "fix what the refusal names, where a change to an event binding (on the CLI: `archon event list` names its file) applies on the running watcher's next pass, with no restart; then redeliver delivery d-1 from the GitHub webhook's Recent Deliveries";
    const items = await refusedStarts();
    expect(items).toEqual([
      expect.objectContaining({
        start: expect.objectContaining({
          retryable: false,
          route: { kind: 'redeliver', deliveryId: 'd-1' },
        }),
      }),
    ]);
    const [item] = items;
    const text = (item === undefined ? [] : attentionItemWithoutRunLines(item)).join('\n');
    expect(text).toContain(route);
    expect(text).not.toContain('archon start retry --start');
    expect(text).not.toContain('fire the binding');

    const retried = await retryAlone(refused?.id ?? '');
    expect(retried).toEqual({ kind: 'not_retryable', message: expect.stringContaining(route) });
    expect(await receipts()).toHaveLength(1);
  });

  test('redelivered with the mapping still broken, it is refused again with the current reason, which attention lists instead', async () => {
    const first = await github([checkBinding({ item: { field: 'check.result' } })]);
    await first.receive('github', delivery('d-1'));
    const still = await github([
      checkBinding({ inputMapping: { result: { source: 'field', field: 'check.result' } } }),
    ]);
    await still.receive('github', delivery('d-1'));
    const [refused, again] = await receipts();
    expect(again?.retries_receipt_id).toBe(refused?.id ?? '');
    expect(await preparationError(again?.id ?? '')).toBe(
      "Input 'result': Required event field check.result is unavailable"
    );
    // The item mapping failed first, so the first refusal named no item; the second does.
    expect((await refusedStarts()).map(item => 'start' in item && item.start.receiptId)).toEqual([
      again?.id,
    ]);

    // Fixed at last: the next redelivery follows the chain and starts once.
    const fixed = await github([checkBinding({})]);
    await fixed.receive('github', delivery('d-1'));
    await fixed.receive('github', delivery('d-1'));
    const all = await receipts();
    expect(all.map(entry => entry.retries_receipt_id)).toEqual([null, refused?.id, again?.id]);
    expect((await bindingOf(all[2]?.id ?? '')).status).toBe('pending');
    expect(await refusedStarts()).toEqual([]);
  });

  test('two concurrent redeliveries start it once', async () => {
    await (await github([checkBinding({ item: { field: 'check.result' } })])).receive(
      'github',
      delivery('d-1')
    );
    const fixed = await github([checkBinding({})]);
    expect(
      await Promise.all([
        fixed.receive('github', delivery('d-1')),
        fixed.receive('github', delivery('d-1')),
      ])
    ).toEqual(['accepted', 'accepted']);
    const all = await receipts();
    expect(all).toHaveLength(2);
    expect((await bindingOf(all[1]?.id ?? '')).status).toBe('pending');
  });

  test('one whose wake did not resolve names the redelivery and its reason, and the redelivery after the fix evaluates it', async () => {
    // Its launch.cwd is in no registered project: the engine rejects it while resolving the wake.
    await getDatabase().query('DELETE FROM remote_agent_codebases');
    const host = await github([
      checkBinding({
        wake: { workflow: 'host', wait: 'checks', about: { field: 'check.unit.name' } },
      }),
    ]);
    await host.receive('github', delivery('d-1'));
    const [refused] = await receipts();
    const refusedId = refused?.id ?? '';
    expect(await bindingOf(refusedId)).toEqual({
      status: 'rejected',
      refusal: {
        reason: 'rejected_by_source',
        route: { kind: 'redeliver', deliveryId: 'd-1' },
        problem: expect.stringContaining('is in no registered project'),
      },
    });
    const retried = await retryAlone(refusedId);
    expect(retried).toEqual({
      kind: 'not_retryable',
      message: expect.stringContaining('is in no registered project'),
    });
    expect('message' in retried && retried.message).toContain('then redeliver delivery d-1');

    // The project registered, the redelivery resolves the wake again: no wait is open.
    await getDatabase().query(
      `INSERT INTO remote_agent_codebases (id, name, default_cwd, ai_assistant_type) VALUES ($1, 'project', $2, 'claude')`,
      [PROJECT_ID, root]
    );
    await host.receive('github', delivery('d-1'));
    await host.receive('github', delivery('d-1'));
    const all = await receipts();
    expect(all.map(entry => entry.retries_receipt_id)).toEqual([null, refusedId]);
    expect((await bindingOf(all[1]?.id ?? '')).status).toBe('unmatched');
    expect(await preparationError(all[1]?.id ?? '')).toBe(NO_OPEN_WAIT);
  });

  test('a delivery is its body: another body is another delivery, whatever id it comes under', async () => {
    const host = await github([checkBinding({})]);
    const changed = JSON.stringify({ ...JSON.parse(checkRun), action: 'completed' });
    await host.receive('github', delivery('d-1'));
    // Sent again as it was, under its own id and under a new one, it starts nothing more.
    await host.receive('github', delivery('d-1'));
    await host.receive('github', delivery('d-2'));
    expect(await host.receive('github', delivery('d-1', changed))).toBe('accepted');
    expect((await receipts()).map(entry => entry.delivery_id)).toEqual([
      deliveryOf(checkRun),
      deliveryOf(changed),
    ]);
  });
});

test('a GitHub delivery starts its healthy binding, and the one with an unknown run-as user once it is fixed', async () => {
  const mapped = (fields: Record<string, JsonValue>) =>
    checkBinding({
      inputMapping: { name: { source: 'field', field: 'check.unit.name' } },
      ...fields,
    });
  const healthy = mapped({ bindingId: 'healthy' });
  const broken = await github([healthy, mapped({ runAsUserId: NOBODY })]);
  expect(await broken.receive('github', delivery('d-1'))).toBe('accepted');
  const rows = async () =>
    (await Promise.all((await receipts()).map(({ id }) => store().getStartReceipt(id)))).flatMap(
      receipt => receipt?.bindings ?? []
    );
  const first = await rows();
  expect(first.find(row => row.bindingId === 'healthy')?.status).toBe('pending');
  const refused = first.find(row => row.bindingId === 'react');
  expect(refused).toMatchObject({
    status: 'rejected',
    refusal: { fault: { kind: 'run_as', userId: NOBODY } },
    intent: { launch: { workflowName: 'react' } },
  });
  // Nothing of the event is stored with a start that was not made.
  expect(refused?.intent?.eventInputs).toBeUndefined();
  expect(await refusedStarts()).toMatchObject([{ item: { key: 'check-build' } }]);

  const fixed = await github([healthy, mapped({})]);
  await fixed.receive('github', delivery('d-1'));
  await fixed.receive('github', delivery('d-1'));
  const started = (await rows()).filter(row => row.status === 'pending');
  expect(started.map(row => row.bindingId).sort()).toEqual(['healthy', 'react']);
  expect(await refusedStarts()).toEqual([]);
});

describe('a redelivery of a delivery not refused while mapped stays a replay', () => {
  test('a binding it started, while the one refused while mapped is evaluated again', async () => {
    const refusing = { bindingId: 'other', item: { field: 'check.result' } };
    await (await github([checkBinding({ bindingId: 'started' }), checkBinding(refusing)])).receive(
      'github',
      delivery('d-1')
    );
    const [recorded] = await receipts();
    const fixed = await github([
      checkBinding({ bindingId: 'started' }),
      checkBinding({ bindingId: 'other' }),
    ]);
    await fixed.receive('github', delivery('d-1'));
    const all = await receipts();
    // Only the refused binding is retried; the started one stays a replay.
    expect(all.map(entry => entry.delivery_id)).toEqual([
      deliveryOf(checkRun),
      `${recorded?.id}:other`,
    ]);
  });

  test('one refused at preparation', async () => {
    const host = await github([checkBinding({})]);
    await host.receive('github', delivery('d-1'));
    const [recorded] = await receipts();
    await getDatabase().query(
      `UPDATE remote_agent_start_receipt_bindings SET preparation_status = 'rejected', refusal = $2 WHERE receipt_id = $1`,
      [recorded?.id ?? '', JSON.stringify({ reason: 'no_default_provider' })]
    );
    await host.receive('github', delivery('d-1'));
    expect(await receipts()).toHaveLength(1);
  });
});

describe('a Standard Webhooks message refused while its event was mapped', () => {
  /** The rule `react` maps input `name` from `pointer`; each of `others` is one more rule. */
  const standard = (pointer: string, ...others: Record<string, JsonValue>[]) =>
    standardRules({ inputMapping: { name: pointer } }, ...others);

  /** The receive host for a source with `rules`, each the fields that set it apart. */
  async function standardRules(...rules: Record<string, JsonValue>[]) {
    await writeEventFiles([
      {
        sourceInstanceId: 'standard',
        module: 'archon:standard-webhooks',
        config: { version: 1, signingSecretEnv: 'REDELIVERY_STANDARD' },
        bindings: rules.map(fields => ({ binding: binding(fields) })),
      },
    ]);
    return receiveHost();
  }

  function message(
    id: string,
    data: Record<string, JsonValue> = { name: 'build' },
    sentAt = Date.now()
  ) {
    const body = JSON.stringify({ data });
    const timestamp = String(Math.floor(sentAt / 1000));
    const key = Buffer.from(STANDARD_SECRET.slice('whsec_'.length), 'base64');
    const signature = createHmac('sha256', key)
      .update(`${id}.${timestamp}.${body}`)
      .digest('base64');
    return {
      body,
      headers: {
        'webhook-id': id,
        'webhook-timestamp': timestamp,
        'webhook-signature': `v1,${signature}`,
      },
      receivedAt: new Date(sentAt).toISOString(),
    };
  }

  test('resent with the same message id after the fix, it starts once', async () => {
    await (await standard('/data/missing')).receive('standard', message('msg-1'));
    const [refused] = await receipts();
    expect(await bindingOf(refused?.id ?? '')).toEqual({
      status: 'rejected',
      refusal: {
        reason: 'rejected_by_source',
        route: { kind: 'resend', messageId: 'msg-1' },
        fault: { kind: 'input', input: 'name', field: '/data/missing', problem: 'missing' },
        problem: "Input 'name': pointer /data/missing did not resolve",
      },
    });
    const fixed = await standard('/data/name');
    expect(await fixed.receive('standard', message('msg-1'))).toBe('accepted');
    expect(await fixed.receive('standard', message('msg-1'))).toBe('accepted');
    const all = await receipts();
    expect(all.map(entry => entry.retries_receipt_id)).toEqual([null, refused?.id]);
    expect((await bindingOf(all[1]?.id ?? '')).status).toBe('pending');
  });

  /** The entries attention lists for the project the binding launches in. */
  const entries = async () =>
    (await refusedStarts()).flatMap(item =>
      item.kind === 'refused_start' && item.project?.codebaseId === PROJECT_ID ? [item] : []
    );
  const withdraw = (request: string) =>
    withdrawSameFault(store(), { via: 'cli', by: null, byProof: null, fromRun: null }, request);
  const MARKER = 'body-text-that-must-not-leak';

  test('messages without the field are one entry in the project of the rule, until each is resent after the fix', async () => {
    const broken = await standard('/data/service');
    await broken.receive('standard', message('msg-1', { note: MARKER }));
    const [entry] = await entries();
    expect(entry).toMatchObject({
      messages: { source: 'standard', count: 1 },
      start: {
        bindingId: 'react',
        workflow: 'react',
        fault: { kind: 'input', input: 'name', field: '/data/service', problem: 'missing' },
        // Archon kept it, so a retry starts it.
        retryable: true,
      },
    });
    const cameFirst = entry?.messages?.firstReceivedAt;

    // One that fits starts its own run and answers none of the others.
    await broken.receive('standard', message('msg-2', { note: MARKER }));
    await broken.receive('standard', message('good', { service: 'api' }));
    await broken.receive('standard', message('msg-3', { note: MARKER }));
    // Sent again before the fix, a message is refused again and still counts once.
    await broken.receive('standard', message('msg-1', { note: MARKER }));
    const three = await entries();
    expect(three).toMatchObject([
      { ref: entry?.ref, messages: { count: 3, firstReceivedAt: cameFirst } },
    ]);
    expect((await receipts()).length).toBe(5);

    const fixed = await standard('/data/note');
    await fixed.receive('standard', message('msg-1', { note: MARKER }));
    await fixed.receive('standard', message('msg-1', { note: MARKER }));
    expect(await receipts()).toHaveLength(6);
    expect(await entries()).toMatchObject([{ ref: entry?.ref, messages: { count: 2 } }]);
  });

  test('one withdrawal closes the entry; a withdrawn message sent again starts nothing, and a new one opens it', async () => {
    const host = await standard('/data/service');
    await host.receive('standard', message('msg-1'));
    await host.receive('standard', message('msg-2'));
    const [entry] = await entries();
    expect(await withdraw(entry?.start.receiptId ?? '')).toMatchObject({ messages: 2 });
    expect(await entries()).toEqual([]);
    expect(await host.receive('standard', message('msg-1'))).toBe('accepted');
    expect(await receipts()).toHaveLength(2);
    expect(await entries()).toEqual([]);
    await host.receive('standard', message('msg-3'));
    expect(await entries()).toMatchObject([{ ref: entry?.ref, messages: { count: 1 } }]);
  });

  test('a message withdrawn while it is being sent again is answered as ever and starts nothing', async () => {
    await (await standard('/data/service')).receive('standard', message('msg-1'));
    const [refused] = await receipts();
    await standard('/data/name');
    // The withdrawal lands after the resend read the refusal, before it records its retry.
    const fixed = await receiveHost({
      getReceipt: async id => {
        const read = await store().getStartReceipt(id);
        await withdraw(refused?.id ?? '');
        return read;
      },
    });
    expect(await fixed.receive('standard', message('msg-1'))).toBe('accepted');
    expect(await receipts()).toHaveLength(1);
    expect(await entries()).toEqual([]);
  });

  test('no text of a message reaches attention or a log, also from a plugin that quotes it and names no fault', async () => {
    const logged: string[] = [];
    const sink = setLogSink(line => logged.push(line));
    const previous = getLogLevel();
    setLogLevel('trace');
    try {
      await (await standard('/data/service')).receive('standard', message('m', { note: MARKER }));
      const module = join(root, 'quoting.mjs');
      await writeFile(
        module,
        `export default ({ sourceInstanceId, bindings }) => ({
          bindings: [{ bindingId: 'react', event: 'x', workflow: 'react', cwd: ${JSON.stringify(root)}, reads: [], delivered: true, unserved: 'x' }],
          receive: async ({ body, receivedAt }) => ({ status: 'received', acceptance: {
            receipt: { id: crypto.randomUUID(), sourceInstanceId, deliveryId: 'q-1', contentDigest: 'q', receivedAt, occurredAt: null, sourceActor: null },
            outcome: 'unmatched', bindings: [],
            evaluatedBindings: [{ bindingId: 'react', bindingRevision: null, status: 'rejected', reason: 'cannot use ' + body }],
          } }),
        });`
      );
      await writeEventFiles([
        { sourceInstanceId: 'quoting', module, config: {}, bindings: [{ binding: binding({}) }] },
      ]);
      await (await receiveHost()).receive('quoting', message('q', { note: MARKER }));
      await (await standard('/data/other')).receive('standard', message('n', { note: MARKER }));
      const items = await refusedStarts();
      const faults = items.flatMap(item =>
        item.kind === 'refused_start' ? [item.start.fault?.kind] : []
      );
      expect(faults.sort()).toEqual(['input', 'input', 'unnamed']);
      const shown = items.map(item => ('run' in item ? [] : attentionItemWithoutRunLines(item)));
      expect(JSON.stringify([items, shown])).not.toContain(MARKER);
      // The retry's answer and the refused receipt, read again after it, quote nothing either.
      const [refused] = await receipts();
      const answer = await retrySameFault(refused?.id ?? '');
      const inspected = await Promise.all((await receipts()).map(({ id }) => inspect(id)));
      expect(answer).toMatchObject({ ok: true, result: { started: [], notStarted: [{}] } });
      expect(JSON.stringify([answer, inspected])).not.toContain(MARKER);
    } finally {
      setLogLevel(previous);
      setLogSink(sink);
    }
    expect(logged).not.toEqual([]);
    expect(logged.join('')).not.toContain(MARKER);
  });

  const retrySameFault = async (receipt: string, bindingId?: string) =>
    invokeOperation(
      startOperationEntries.startRetry,
      {
        ...startRetryDeps(createSqlWorkflowHost(), bundledSourcePlugins),
        hostWaking: 'wakes_none',
        drainsHost: () => false,
        userOf: async () => null,
      },
      {
        start: receipt,
        ...(bindingId === undefined ? {} : { binding: bindingId }),
        sameFault: true,
      },
      { kind: 'operator' },
      'test'
    );
  /** What `start inspect` prints of a receipt whose refusal its source worded without the event. */
  const inspect = async (id: string) => {
    const receipt = await store().getStartReceipt(id);
    return receipt?.sourceInstanceId === 'quoting' ? null : receipt;
  };
  const kept = async () =>
    (
      await getDatabase().query<{ receipt_id: string; body: string; headers: string }>(
        'SELECT receipt_id, body, headers FROM remote_agent_kept_messages ORDER BY body'
      )
    ).rows;
  const newest = async () => (await entries())[0]?.start.receiptId ?? '';
  /** The inputs of every start waiting to be prepared, in the order they were recorded. */
  const startedWith = async () => {
    const read = await Promise.all((await receipts()).map(({ id }) => store().getStartReceipt(id)));
    return read.flatMap(receipt =>
      (receipt?.bindings ?? []).flatMap(({ status, bindingId, intent }) =>
        status === 'pending' ? [[bindingId, intent?.eventInputs]] : []
      )
    );
  };
  const threeRefused = async () => {
    const host = await standard('/data/service');
    // Six minutes ago: a signature this old is no longer accepted.
    const then = Date.now() - 6 * 60_000;
    for (const [index, name] of ['one', 'two', 'three'].entries())
      await host.receive('standard', message(`msg-${name}`, { name }, then + index));
  };

  test('one command starts every message of the entry with the corrected rule, each once, after their signatures expired', async () => {
    await threeRefused();
    const [entry] = await entries();
    expect(entry).toMatchObject({ messages: { count: 3, kept: 3 } });
    const named = entry?.start.receiptId ?? '';
    const shown = entry === undefined ? [] : attentionItemWithoutRunLines(entry);
    expect(shown.join('\n')).toContain(
      `archon start retry --start ${entry?.start.startId ?? ''} --same-fault`
    );
    expect((await kept()).map(({ headers }) => Object.keys(JSON.parse(headers)))).toEqual([
      ['webhook-id'],
      ['webhook-id'],
      ['webhook-id'],
    ]);

    await standard('/data/name');
    // The command needs no signing secret, and the resend of an old signature stays refused.
    delete process.env.REDELIVERY_STANDARD;
    const answer = await retrySameFault(named);
    expect(answer).toMatchObject({
      ok: true,
      result: { bindingId: 'react', started: [{}, {}, {}], notStarted: [] },
    });
    expect(await startedWith()).toEqual([
      ['react', { name: 'one' }],
      ['react', { name: 'two' }],
      ['react', { name: 'three' }],
    ]);
    expect(await entries()).toEqual([]);
    expect(await kept()).toEqual([]);

    expect(await retrySameFault(named)).toMatchObject({
      ok: false,
      refusal: { code: 'not_refused' },
    });
    expect(await receipts()).toHaveLength(6);
    process.env.REDELIVERY_STANDARD = STANDARD_SECRET;
    const old = message('msg-new', { name: 'x' }, Date.now() - 6 * 60_000);
    const late = { ...old, receivedAt: new Date().toISOString() };
    expect(await (await receiveHost()).receive('standard', late)).toBe('unauthenticated');
  });

  test('one of three that still does not fit stays as an entry of one with its current reason, and the others start', async () => {
    const broken = await standard('/data/service');
    await broken.receive('standard', message('a', { title: 'a' }));
    await broken.receive('standard', message('b', { other: 'b' }));
    await broken.receive('standard', message('c', { title: 'c' }));
    // Before the rule is corrected, each is refused again and still counts once.
    expect(await retrySameFault(await newest())).toMatchObject({
      result: { started: [], notStarted: [{}, {}, {}] },
    });
    expect(await entries()).toMatchObject([{ messages: { count: 3, kept: 3 } }]);

    await standard('/data/title');
    const answer = await retrySameFault(await newest());
    expect(answer).toMatchObject({ result: { started: [{}, {}], notStarted: [{}] } });
    expect(JSON.stringify(answer)).toContain('reads /data/title, which the message does not have');
    expect(await startedWith()).toEqual([
      ['react', { name: 'a' }],
      ['react', { name: 'c' }],
    ]);
    expect(await entries()).toMatchObject([
      {
        messages: { count: 1, kept: 1 },
        start: { fault: { kind: 'input', field: '/data/title', problem: 'missing' } },
      },
    ]);

    await standard('/data/other');
    expect(await retrySameFault(await newest())).toMatchObject({
      result: { started: [{}], notStarted: [] },
    });
    expect(await entries()).toEqual([]);
    expect(await kept()).toEqual([]);
  });

  test('a message without the item field, and one whose value makes no key, start nothing and are in attention', async () => {
    const host = await standardRules({
      inputMapping: { name: '/data/name' },
      item: { field: 'name', prefix: 'mail-' },
    });
    await host.receive('standard', message('absent', { note: 'one' }));
    await host.receive('standard', message('unusable', { name: 'ada b' }));
    const faults = (await entries()).map(({ start }) => start.fault);
    expect(faults).toHaveLength(2);
    expect(faults).toEqual(
      expect.arrayContaining([
        { kind: 'input', input: 'name', field: '/data/name', problem: 'missing' },
        { kind: 'item', field: 'name', problem: 'unusable' },
      ])
    );
    expect(await startedWith()).toEqual([]);
  });

  test('messages that name an item but lack another field are one entry, and start on their item once the rule is fixed', async () => {
    const rule = (text: string) =>
      standardRules({
        inputMapping: { name: '/data/name', text },
        item: { field: 'name', prefix: 'mail-' },
      });
    const broken = await rule('/data/service');
    await broken.receive('standard', message('a', { name: 'ada', note: 'one' }));
    await broken.receive('standard', message('b', { name: 'ada', note: 'two' }));
    expect(await entries()).toMatchObject([{ messages: { count: 2 } }]);

    await rule('/data/note');
    expect(await retrySameFault(await newest())).toMatchObject({
      result: { started: [{}, {}], notStarted: [] },
    });
    const { rows } = await getDatabase().query<{ item_key: string | null }>(
      "SELECT item_key FROM remote_agent_start_receipt_bindings WHERE preparation_status = 'pending'"
    );
    expect(rows.map(row => row.item_key)).toEqual(['mail-ada', 'mail-ada']);
  });

  test('a message starts once, whether it is resent after the command, before it, or while it runs', async () => {
    await threeRefused();
    const named = await newest();
    const fixed = await standard('/data/name');
    const resend = (name: string) => fixed.receive('standard', message(`msg-${name}`, { name }));
    await resend('one');
    const [first, second] = await Promise.all([
      retrySameFault(named),
      retrySameFault(named),
      resend('two'),
    ]);
    await resend('three');
    for (const answer of [first, second])
      if (answer.ok) expect(answer.result).toMatchObject({ notStarted: [] });
      else expect(answer.refusal.code).toBe('not_refused');
    expect((await startedWith()).map(([, inputs]) => inputs)).toHaveLength(3);
    expect(await receipts()).toHaveLength(6);
    expect(await kept()).toEqual([]);
  });

  test('a message two rules refused starts for the corrected one alone, and is kept until the other is settled', async () => {
    const other = (pointer: string) => ({ bindingId: 'other', inputMapping: { name: pointer } });
    const broken = await standard('/data/service', other('/data/team'));
    await broken.receive('standard', message('msg-1'));
    const [refused] = await receipts();
    const id = refused?.id ?? '';
    // Both rules fit now, and only the one named starts.
    await standard('/data/name', other('/data/name'));
    expect(await retrySameFault(id)).toMatchObject({ refusal: { code: 'binding_required' } });
    expect(await retrySameFault(id, 'react')).toMatchObject({ result: { started: [{}] } });
    expect(await startedWith()).toEqual([['react', { name: 'build' }]]);
    expect(await kept()).toHaveLength(1);
    expect(
      await withdrawSameFault(
        store(),
        { via: 'cli', by: null, byProof: null, fromRun: null },
        id,
        'other'
      )
    ).toMatchObject({ messages: 1 });
    expect(await kept()).toEqual([]);
  });

  test('a rule with an unknown run-as user starts nothing and says so', async () => {
    await threeRefused();
    const named = await newest();
    await standard('/data/name');
    await writeEventFiles([
      {
        sourceInstanceId: 'standard',
        module: 'archon:standard-webhooks',
        config: { version: 1, signingSecretEnv: 'REDELIVERY_STANDARD' },
        bindings: [
          { binding: binding({ inputMapping: { name: '/data/name' }, runAsUserId: NOBODY }) },
        ],
      },
    ]);
    const reason = expect.stringContaining('unknown run-as user');
    expect(await retrySameFault(named)).toMatchObject({
      result: { started: [], notStarted: [{ reason }, { reason }, { reason }] },
    });
    expect(await receipts()).toHaveLength(3);
    expect(await kept()).toHaveLength(3);
  });

  test('a rule with an unknown run-as user stops only itself, and starts from the same message once it is fixed', async () => {
    const rules = (runAsUserId: string) =>
      standard('/data/name', {
        ...{ bindingId: 'other', runAsUserId },
        inputMapping: { name: '/data/name' },
      });
    const broken = await rules(NOBODY);
    expect(await broken.receive('standard', message('msg-1'))).toBe('accepted');
    expect(await startedWith()).toEqual([['react', { name: 'build' }]]);
    // Sent again before the fix, it is refused again and still counts once.
    expect(await broken.receive('standard', message('msg-1'))).toBe('accepted');
    expect(await entries()).toMatchObject([
      {
        messages: { count: 1, kept: 1 },
        start: { bindingId: 'other', fault: { kind: 'run_as', userId: NOBODY } },
      },
    ]);

    const fixed = await rules(USER_ID);
    await fixed.receive('standard', message('msg-1'));
    await fixed.receive('standard', message('msg-1'));
    expect(await startedWith()).toEqual([
      ['react', { name: 'build' }],
      ['other', { name: 'build' }],
    ]);
    expect(await entries()).toEqual([]);
    expect(await kept()).toEqual([]);
  });

  test('a message whose only rule has an unknown run-as user is kept, and the command starts it after the fix', async () => {
    const rule = (runAsUserId: string) =>
      standardRules({ inputMapping: { name: '/data/name' }, runAsUserId });
    expect(await (await rule(NOBODY)).receive('standard', message('msg-1'))).toBe('accepted');
    expect(await startedWith()).toEqual([]);

    await rule(USER_ID);
    expect(await retrySameFault(await newest())).toMatchObject({
      result: { started: [{}], notStarted: [] },
    });
    expect(await startedWith()).toEqual([['react', { name: 'build' }]]);
    expect(await entries()).toEqual([]);
  });

  test('a message withdrawn while the command maps it starts nothing, and its content is gone', async () => {
    await (await standard('/data/service')).receive('standard', message('msg-1'));
    const [refused] = await receipts();
    const id = refused?.id ?? '';
    await standard('/data/name');
    const host = createSqlWorkflowHost();
    const read = host.deps.store.keptMessage;
    // The withdrawal lands after the command read the message, before it records its retry.
    host.deps.store.keptMessage = async receiptId => {
      const message = await read(receiptId);
      await withdraw(id);
      return message;
    };
    expect(
      await retryRefusedStart(host, keptMessageRetry(host, bundledSourcePlugins), id)
    ).toMatchObject({ kind: 'not_refused' });
    expect(await receipts()).toHaveLength(1);
    expect(await kept()).toEqual([]);
  });

  test('a message refused before Archon kept any names the resend, and is kept once it is refused again', async () => {
    const broken = await standard('/data/service');
    await broken.receive('standard', message('msg-1'));
    await getDatabase().query('DELETE FROM remote_agent_kept_messages');
    const [entry] = await entries();
    expect(entry).toMatchObject({ messages: { count: 1, kept: 0 }, start: { retryable: false } });
    const shown = entry === undefined ? '' : attentionItemWithoutRunLines(entry).join('\n');
    expect(shown).toContain('when its sender sends it again with the same id and body');
    expect(shown).not.toContain('archon start retry --start');
    expect(await retrySameFault(entry?.start.receiptId ?? '')).toMatchObject({
      result: { started: [], notStarted: [{}] },
    });

    await broken.receive('standard', message('msg-1'));
    expect(await entries()).toMatchObject([{ messages: { count: 1, kept: 1 } }]);
    await standard('/data/name');
    expect(await retryAlone(await newest())).toMatchObject({ kind: 'retried', replay: false });
    expect(await kept()).toEqual([]);
  });

  test('a plugin that throws the message back is reported without its words', async () => {
    const logged: string[] = [];
    const sink = setLogSink(line => logged.push(line));
    try {
      await (await standard('/data/service')).receive('standard', message('m', { note: MARKER }));
      const module = join(root, 'throwing.mjs');
      await writeFile(
        module,
        `export default ({ bindings }) => ({
          bindings: [{ bindingId: 'react', event: 'x', workflow: 'react', cwd: ${JSON.stringify(root)}, reads: [], delivered: true, unserved: 'x' }],
          receive: async () => ({ status: 'rejected', reason: 'unauthenticated' }),
          kept: { headers: [], map: async ({ body }) => { throw new Error('cannot use ' + body); } },
        });`
      );
      await writeEventFiles([
        { sourceInstanceId: 'standard', module, config: {}, bindings: [{ binding: binding({}) }] },
      ]);
      const answer = await retrySameFault(await newest());
      expect(answer).toMatchObject({ result: { started: [], notStarted: [{}] } });
      expect(JSON.stringify(answer)).not.toContain(MARKER);
      expect(await kept()).toHaveLength(1);
    } finally {
      setLogSink(sink);
    }
    expect(logged.join('')).toContain('map_kept');
    expect(logged.join('')).not.toContain(MARKER);
  });

  test('the cleanup removes what an older Archon started without removing it', async () => {
    await threeRefused();
    const [one] = await receipts();
    await getDatabase().query(
      "UPDATE remote_agent_start_receipt_bindings SET preparation_status = 'complete' WHERE receipt_id = $1",
      [one?.id ?? '']
    );
    await sweepKeptMessages();
    expect((await kept()).map(row => row.receipt_id)).not.toContain(one?.id);
    expect(await kept()).toHaveLength(2);
  });
});
