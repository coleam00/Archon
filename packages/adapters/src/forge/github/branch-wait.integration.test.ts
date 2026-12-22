// @archon-test-isolated
/**
 * A wait about a branch, end to end: a run's persisted wait, observed through the engine with
 * this GitHub source plugin and a fixture forge, admitted into a real SQLite store. The
 * source tests stop at the acceptance and the store tests supply their own; this proves the
 * two meet.
 */
import { expect, test } from 'bun:test';
import { execFileSync } from 'node:child_process';
import { mkdir, mkdtemp, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { summarizeChecks } from '@archon/forge/operations';
import { trackTempRoots } from '@archon/paths/test-utils';
import { SqliteAdapter, sqliteDialect } from '@archon/core/db/adapters/sqlite';
import { makeSqlConformanceHarness } from '@archon/core/db/workflow-store.conformance-harness';
import { completeWithWaits, projectKey, readReceipt } from '@archon/core/db/item-waits.conformance';
import { acceptStartReceipt } from '@archon/core/db/start-receipt-writes';
import {
  createItemWaitObserver,
  loadWebhookSourcePlugins,
} from '@archon/core/workflows/source-plugins';
import { CONFORMANCE_CODEBASE_ID } from '@archon/workflows/store-conformance';
import type { SourceForgeReader } from '@archon/workflows/webhook-source-plugin';

const trackTempRoot = trackTempRoots();

// GitHub's SSH-over-443 address: an alias its forge plugin declares for `github.com`.
const REMOTE = 'ssh://git@ssh.github.com:443/acme/widgets.git';
const HEAD = 'c'.repeat(40);
const DEV_GREEN = {
  event: 'dev-green',
  about: { branch: 'dev' },
  subject: null,
  within_minutes: 60,
} as const;

/** A forge whose `dev` head is green; every other read fails the test. */
function greenDev(reads: string[]): SourceForgeReader {
  const refuse = async (): Promise<never> => {
    throw new Error('only the branch is read for a branch wait');
  };
  const units = [
    {
      unit: { kind: 'check' as const, id: '1', name: 'test' },
      nativeState: 'completed',
      phase: 'completed' as const,
      nativeResult: 'success',
      result: 'success' as const,
      state: 'green' as const,
    },
  ];
  return {
    branchChecks: async ({ remote, branch }) => {
      reads.push(`${remote}#${branch}`);
      return {
        repo: { host: 'github.com', path: 'acme/widgets' },
        branch,
        revision: HEAD,
        units,
        summary: summarizeChecks(units),
        required: { units: [], summary: summarizeChecks([]) },
        runsPending: false,
      };
    },
    commitChecks: refuse,
    prReviews: refuse,
    prChecks: refuse,
    issuesWithLabel: refuse,
    labelAdded: refuse,
    issuesOpened: refuse,
  };
}

test('a green head wakes the waiting run once, and wakes a later run waiting on the same item again', async () => {
  const root = trackTempRoot(await mkdtemp(join(tmpdir(), 'archon-branch-wait-')));
  const db = new SqliteAdapter(join(root, 'store.db'));
  const harness = {
    ...(await makeSqlConformanceHarness(db, sqliteDialect, 'sqlite', () => db.close())),
    db,
  };
  try {
    await db.query('UPDATE remote_agent_codebases SET repository_url = $1 WHERE id = $2', [
      REMOTE,
      CONFORMANCE_CODEBASE_ID,
    ]);
    // The launch checkout: the wake names the branch's repository, which a remote must point at.
    const checkout = join(root, 'checkout');
    await mkdir(checkout);
    execFileSync('git', ['-C', checkout, 'init', '-q']);
    execFileSync('git', ['-C', checkout, 'remote', 'add', 'origin', REMOTE]);
    const first = await completeWithWaits(harness, [DEV_GREEN], { workflow: 'land' });
    const project = await projectKey(harness);
    const configPath = join(root, 'sources.json');
    await writeFile(
      configPath,
      JSON.stringify({
        version: 1,
        sources: [
          {
            sourceInstanceId: 'github',
            module: join(import.meta.dir, 'source-plugin.ts'),
            observe: { everySeconds: 15 },
            config: {
              version: 1,
              host: 'github.com',
              bindings: [
                {
                  bindingId: 'dev-green',
                  hostId: 'factory-host',
                  runAsUserId: 'factory-operator',
                  resource: 'land',
                  overlap: 'queue',
                  launch: {
                    cwd: checkout,
                    workflowName: 'land',
                    inputs: {},
                    isolation: { kind: 'default' },
                  },
                  selector: { kind: 'branch.checks.settled', actions: ['settled'] },
                  inputMapping: { head: { source: 'field', field: 'branch.revision' } },
                  wake: {
                    workflow: 'land',
                    wait: 'dev-green',
                    about: { field: 'branch.name' },
                    input: 'waited',
                  },
                },
              ],
            },
          },
        ],
      })
    );
    const sources = await loadWebhookSourcePlugins(configPath, {
      acceptReceipt: input => acceptStartReceipt(input, async () => project),
      isKnownUser: async () => true,
      hasDeliveryReceipt: (source, delivery) =>
        harness.store.hasStartReceiptForDelivery(source, delivery),
      getReceipt: id => harness.store.getStartReceipt(id),
    });
    const reads: string[] = [];
    const observer = createItemWaitObserver({
      sources,
      store: harness.store,
      forge: greenDev(reads),
    });
    const at = (seconds: number) => new Date(Date.parse('2026-01-01T00:00:00Z') + seconds * 1000);

    // The head was green before the wait opened; the first pass wakes it.
    const [woken] = (await observer?.pass(at(0))) ?? [];
    expect(reads).toEqual([`${REMOTE}#dev`]);
    expect(woken?.receipts).toHaveLength(1);
    expect(await readReceipt(harness, woken?.receipts[0] ?? '')).toMatchObject({
      outcome: 'matched',
      bindings: [
        {
          status: 'pending',
          itemKey: 'pr-7',
          waited: { event: 'dev-green', about: { branch: 'dev' }, runId: first },
        },
      ],
    });
    expect(await harness.store.listOpenItemWaits()).toEqual([]);
    // Met, the wait is no longer read: the same green head wakes nothing more.
    expect(await observer?.pass(at(15))).toEqual([]);

    // A later run of `land` on the item waits on `dev` again while the head is unchanged: the
    // same green state is its own delivery for that run, and wakes it.
    const second = await completeWithWaits(harness, [DEV_GREEN], { workflow: 'land' });
    const [again] = (await observer?.pass(at(30))) ?? [];
    expect(again?.receipts).toHaveLength(1);
    expect(await readReceipt(harness, again?.receipts[0] ?? '')).toMatchObject({
      outcome: 'matched',
      bindings: [{ itemKey: 'pr-7', waited: { runId: second } }],
    });
    expect(await harness.store.listOpenItemWaits()).toEqual([]);
  } finally {
    await harness.close();
  }
});
