// @archon-test-isolated
/**
 * A webhook delivery whose binding was rejected before its start was recorded (by its source
 * while mapping the event, or while its wake was resolved) starts again when the delivery is
 * redelivered after the cause is fixed: through the real GitHub and Standard
 * Webhooks plugins, the real receive path and a real SQLite store. The engine keeps no event
 * content, so the redelivery is the only thing that can bring the event back.
 */
import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { execFileSync } from 'node:child_process';
import { createHash, createHmac } from 'node:crypto';
import { mkdtemp, realpath } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { bundledSourcePlugins } from '@archon/adapters/sources/bundled';
import { closeDatabase, getDatabase, resetDatabase } from '@archon/core/db/connection';
import { sourceBells } from '@archon/core/db/source-bells';
import { attentionQueueSource } from '@archon/core/operations/attention-queue';
import { retryRefusedStart } from '@archon/core/workflows/retry-start';
import { loadWebhookSourceEntries } from '@archon/core/workflows/source-plugins';
import { createSqlWorkflowHost } from '@archon/core/workflows/sql-host';
import { createWorkflowStore } from '@archon/core/workflows/store-adapter';
import { removeTempTree } from '@archon/paths/test-utils';
import { listAttentionQueue } from '@archon/workflows/attention-queue';
import type { JsonValue } from '@archon/workflows/output-ref';
import { attentionItemWithoutRunLines } from '@archon/workflows/attention-text';

const USER_ID = '22222222-2222-4222-8222-222222222222';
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
    ['33333333-3333-4333-8333-333333333333', root]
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

/** The receive host for a GitHub source with `bindings`: loading it again is the fix. */
function github(bindings: JsonValue[]) {
  return loadWebhookSourceEntries(
    [
      {
        sourceInstanceId: 'github',
        module: 'archon:github',
        config: { version: 1, webhookSecretEnv: 'REDELIVERY_GITHUB', host: 'github.com', bindings },
        // Nothing observes here; a source with a binding a read serves must declare it.
        observe: { everySeconds: 180 },
      },
    ],
    {
      acceptReceipt: input => store().acceptStartReceipt(input),
      isKnownUser: async id => id === USER_ID,
      hasDeliveryReceipt: (source, delivery) =>
        store().hasStartReceiptForDelivery(source, delivery),
      getReceipt: id => store().getStartReceipt(id),
      bells: sourceBells,
    },
    { bundled: bundledSourcePlugins }
  );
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
  started: 'pending' | 'unmatched';
}

describe('a GitHub delivery refused while its event was mapped', () => {
  test.each<MappingCase>([
    {
      what: 'item',
      broken: { item: { field: 'check.result' } },
      fixed: {},
      reason: "Item: field 'check.result' is missing",
      // Mapped now, the start is recorded for preparation.
      started: 'pending',
    },
    {
      what: 'input',
      broken: { inputMapping: { result: { source: 'field', field: 'check.result' } } },
      fixed: { inputMapping: { name: { source: 'field', field: 'check.unit.name' } } },
      reason: "Input 'result': Required event field check.result is unavailable",
      started: 'pending',
    },
    {
      what: 'wake',
      broken: { wake: { workflow: 'host', wait: 'checks', about: { field: 'check.result' } } },
      fixed: { wake: { workflow: 'host', wait: 'checks', about: { field: 'check.revision' } } },
      reason: "Wake: field 'check.result' is missing",
      // About the commit now, the wake is left to the source's read of it.
      started: 'unmatched',
    },
  ])(
    'fixing its $what mapping and redelivering it evaluates it once',
    async ({ broken, fixed, reason, started }) => {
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

  test('attention and trigger retry name the redelivery, not a retry or a fire', async () => {
    const refusing = await github([
      checkBinding({ inputMapping: { result: { source: 'field', field: 'check.result' } } }),
    ]);
    await refusing.receive('github', delivery('d-1'));
    const [refused] = await receipts();
    const route =
      "fix what the refusal names, where a change to the sources file applies once the process that loads it restarts: the Archon server, or the wake watcher for an observed label (on the CLI: `archon serve` or `archon workflow wake --watch`); then redeliver delivery d-1 from the GitHub webhook's Recent Deliveries";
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
    expect(text).not.toContain('archon trigger retry --receipt');
    expect(text).not.toContain('fire the binding');

    const retried = await retryRefusedStart(createSqlWorkflowHost(), refused?.id ?? '');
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
    const retried = await retryRefusedStart(createSqlWorkflowHost(), refusedId);
    expect(retried).toEqual({
      kind: 'not_retryable',
      message: expect.stringContaining('is in no registered project'),
    });
    expect('message' in retried && retried.message).toContain('then redeliver delivery d-1');

    // The project registered, the redelivery resolves the wake again: no wait is open.
    await getDatabase().query(
      `INSERT INTO remote_agent_codebases (id, name, default_cwd, ai_assistant_type) VALUES ($1, 'project', $2, 'claude')`,
      ['33333333-3333-4333-8333-333333333333', root]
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
  function standard(pointer: string) {
    return loadWebhookSourceEntries(
      [
        {
          sourceInstanceId: 'standard',
          module: 'archon:standard-webhooks',
          config: {
            version: 1,
            signingSecretEnv: 'REDELIVERY_STANDARD',
            bindings: [binding({ inputMapping: { name: pointer } })],
          },
        },
      ],
      {
        acceptReceipt: input => store().acceptStartReceipt(input),
        isKnownUser: async id => id === USER_ID,
        hasDeliveryReceipt: (source, id) => store().hasStartReceiptForDelivery(source, id),
        getReceipt: id => store().getStartReceipt(id),
        bells: sourceBells,
      },
      { bundled: bundledSourcePlugins }
    );
  }

  function message(id: string) {
    const body = JSON.stringify({ data: { name: 'build' } });
    const timestamp = String(Math.floor(Date.now() / 1000));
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
      receivedAt: new Date().toISOString(),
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
});
