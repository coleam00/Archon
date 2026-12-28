// @archon-test-isolated
/**
 * A wait about a branch, end to end: a run's persisted wait, observed through the engine with
 * this GitHub source plugin and a fixture forge, admitted into a real SQLite store. The
 * source tests stop at the acceptance and the store tests supply their own; this proves the
 * two meet, and that a wait is read only in the repositories its own project owns.
 */
import { expect, test } from 'bun:test';
import { execFileSync } from 'node:child_process';
import { mkdir, mkdtemp } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { summarizeChecks } from '@archon/forge/operations';
import { trackTempRoots } from '@archon/paths/test-utils';
import { SqliteAdapter, sqliteDialect } from '@archon/core/db/adapters/sqlite';
import { makeSqlConformanceHarness } from '@archon/core/db/workflow-store.conformance-harness';
import { completeWithWaits, projectKey, readReceipt } from '@archon/core/db/item-waits.conformance';
import { acceptStartReceipt } from '@archon/core/db/start-receipt-writes';
import {
  loadTestSourceHost,
  unrecorded,
  writeEventFiles,
} from '@archon/core/workflows/event-files.test-fixture';
import { createItemWaitObserver } from '@archon/core/workflows/source-plugins';
import { CONFORMANCE_CODEBASE_ID } from '@archon/workflows/store-conformance';
import type { ConfiguredBinding, SourceForgeReader } from '@archon/workflows/webhook-source-plugin';

const trackTempRoot = trackTempRoots();

// GitHub's SSH-over-443 address: an alias its forge plugin declares for `github.com`.
const REMOTE = 'ssh://git@ssh.github.com:443/acme/widgets.git';
const HEAD = 'c'.repeat(40);
const WIDGETS = 'https://github.com/acme/widgets';
const GADGETS = 'https://github.com/acme/gadgets';
const DEV_GREEN = {
  event: 'dev-green',
  about: { branch: 'dev' },
  subject: null,
  within_minutes: 60,
} as const;

/** A forge whose `dev` heads are green; every other read fails the test. */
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
        repo: {
          host: 'github.com',
          path: remote.includes('gadgets') ? 'acme/gadgets' : 'acme/widgets',
        },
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

/** A binding launched in `cwd` that a green `dev` wakes; its selector pins `path` when given. */
function devGreen(bindingId: string, cwd: string, path?: string) {
  return {
    bindingId,
    hostId: 'factory-host',
    runAsUserId: 'factory-operator',
    resource: 'land',
    overlap: 'queue',
    launch: { cwd, workflowName: 'land', inputs: {}, isolation: { kind: 'default' } },
    selector: {
      kind: 'branch.checks.settled',
      actions: ['settled'],
      ...(path === undefined ? {} : { repository: { host: 'github.com', path } }),
    },
    inputMapping: { head: { source: 'field', field: 'branch.revision' } },
    wake: {
      workflow: 'land',
      wait: 'dev-green',
      about: { field: 'branch.name' },
      input: 'waited',
    },
  };
}

/** Owned files for one GitHub source that observes for `bindings`. */
async function eventFiles(root: string, bindings: ConfiguredBinding['binding'][]): Promise<string> {
  const directory = join(root, 'events');
  await writeEventFiles(
    [
      {
        sourceInstanceId: 'github',
        module: join(import.meta.dir, 'source-plugin.ts'),
        observe: { everySeconds: 15 },
        config: { version: 1, host: 'github.com' },
        bindings: bindings.map(binding => ({ binding })),
      },
    ],
    directory
  );
  return directory;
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
    const directory = await eventFiles(root, [devGreen('dev-green', checkout)]);
    const sources = await loadTestSourceHost(directory, {
      acceptReceipt: input => acceptStartReceipt(input, async () => project),
      isKnownUser: async () => true,
      hasDeliveryReceipt: (source, delivery) =>
        harness.store.hasStartReceiptForDelivery(source, delivery),
      getReceipt: id => harness.store.getStartReceipt(id),
      bells: { ring: async () => undefined, recent: async () => [] },
    });
    const reads: string[] = [];
    const observer = createItemWaitObserver({
      record: unrecorded,
      sources,
      store: harness.store,
      forge: greenDev(reads),
    });
    const at = (seconds: number) => new Date(Date.parse('2026-01-01T00:00:00Z') + seconds * 1000);

    // The head was green before the wait opened; the first pass wakes it.
    const [woken] = (await observer.pass(at(0))) ?? [];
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
    expect(await observer.pass(at(15))).toEqual([]);

    // A later run of `land` on the item waits on `dev` again while the head is unchanged: the
    // same green state is its own delivery for that run, and wakes it.
    const second = await completeWithWaits(harness, [DEV_GREEN], { workflow: 'land' });
    const [again] = (await observer.pass(at(30))) ?? [];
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

const GADGETS_CODEBASE_ID = '00000000-0000-4000-8000-000000008243';

/**
 * One pass over a `dev` wait of each of two projects, widgets and gadgets, both left by the
 * same workflow. `bindings` is given the checkouts, which have the remotes named here.
 */
async function observeTwoProjects(
  remotes: { widgets: Record<string, string> | null; gadgets: Record<string, string> },
  bindings: (cwd: { widgets: string; gadgets: string }) => ConfiguredBinding['binding'][]
) {
  const root = trackTempRoot(await mkdtemp(join(tmpdir(), 'archon-two-projects-')));
  const cwd = { widgets: join(root, 'widgets'), gadgets: join(root, 'gadgets') };
  for (const project of ['widgets', 'gadgets'] as const) {
    const named = remotes[project];
    if (named === null) continue;
    execFileSync('git', ['init', '-q', cwd[project]]);
    for (const [name, url] of Object.entries(named))
      execFileSync('git', ['-C', cwd[project], 'remote', 'add', name, url]);
  }
  const db = new SqliteAdapter(join(root, 'store.db'));
  const harness = await makeSqlConformanceHarness(db, sqliteDialect, 'sqlite', () => db.close());
  try {
    // Registered from `origin`, in the spelling `git clone` leaves.
    await db.query(
      'UPDATE remote_agent_codebases SET repository_url = $1, default_cwd = $2 WHERE id = $3',
      [remotes.widgets?.origin ?? `${WIDGETS}.git`, cwd.widgets, CONFORMANCE_CODEBASE_ID]
    );
    await db.query(
      "INSERT INTO remote_agent_codebases (id, name, repository_url, default_cwd) VALUES ($1, 'acme/gadgets', $2, $3)",
      [GADGETS_CODEBASE_ID, remotes.gadgets.origin, cwd.gadgets]
    );
    const projects = new Map<string, string>();
    for (const [project, codebaseId] of [
      [cwd.widgets, CONFORMANCE_CODEBASE_ID],
      [cwd.gadgets, GADGETS_CODEBASE_ID],
    ] as const) {
      const run = await harness.store.createWorkflowRun({
        workflow_name: 'land',
        user_message: '',
        codebase_id: codebaseId,
        item_key: 'pr-7',
      });
      await harness.store.claimPendingWorkflowRun(run.id);
      await harness.store.completeWorkflowRun(run.id, { duration_ms: 1 }, undefined, {
        waits: [DEV_GREEN],
      });
      const [wait] = (await harness.store.listOpenItemWaits()).filter(w => w.runId === run.id);
      const item = wait && (await harness.store.getItem(wait.itemId));
      if (!item) throw new Error('The run left no wait');
      projects.set(project, item.projectKey);
    }
    const sources = await loadTestSourceHost(await eventFiles(root, bindings(cwd)), {
      acceptReceipt: input => acceptStartReceipt(input, async at => projects.get(at) ?? null),
      isKnownUser: async () => true,
      hasDeliveryReceipt: (source, delivery) =>
        harness.store.hasStartReceiptForDelivery(source, delivery),
      getReceipt: id => harness.store.getStartReceipt(id),
      bells: { ring: async () => undefined, recent: async () => [] },
    });
    const reads: string[] = [];
    const observer = createItemWaitObserver({
      record: unrecorded,
      sources,
      store: harness.store,
      forge: greenDev(reads),
    });
    const [report] = (await observer.pass(new Date())) ?? [];
    return { cwd, report, reads, open: await harness.store.listOpenItemWaits() };
  } finally {
    await harness.close();
  }
}

test("a binding pinned to another project's repository reads nothing for a wait and fails nothing", async () => {
  const { report, reads, open } = await observeTwoProjects(
    {
      widgets: { origin: `${WIDGETS}.git` },
      gadgets: { origin: 'git@github.com:acme/gadgets.git' },
    },
    cwd => [
      devGreen('widgets', cwd.widgets, 'acme/widgets'),
      devGreen('gadgets', cwd.gadgets, 'acme/gadgets'),
    ]
  );
  // Each plain clone is read once, at its registered URL as without a pinned repository.
  expect(reads.sort()).toEqual(['git@github.com:acme/gadgets.git#dev', `${WIDGETS}.git#dev`]);
  expect(report?.error).toBeUndefined();
  expect(report?.unserved).toEqual([]);
  expect(report?.receipts).toHaveLength(2);
  expect(open).toEqual([]);
});

test("a pinned repository is read and woken when the clone's remote is GitHub's SSH-over-443 address", async () => {
  const { report, reads, open } = await observeTwoProjects(
    {
      // A plain clone, and a fork clone with that address only at its upstream.
      widgets: { origin: REMOTE },
      gadgets: {
        origin: 'https://github.com/fork/gadgets',
        upstream: 'ssh://git@ssh.github.com:443/acme/gadgets.git',
      },
    },
    cwd => [
      devGreen('widgets', cwd.widgets, 'acme/widgets'),
      devGreen('gadgets', cwd.gadgets, 'acme/gadgets'),
    ]
  );
  // The plain clone is read at its registered URL, as without a pinned repository.
  expect(reads.sort()).toEqual([`${GADGETS}#dev`, `${REMOTE}#dev`]);
  expect(report?.error).toBeUndefined();
  expect(report?.unserved).toEqual([]);
  expect(report?.receipts).toHaveLength(2);
  expect(open).toEqual([]);
});

test('a fork clone is read at its upstream; a pinned repository its checkout lacks is named', async () => {
  const { cwd, report, reads, open } = await observeTwoProjects(
    {
      widgets: { origin: 'https://github.com/fork/widgets', upstream: WIDGETS },
      gadgets: { origin: 'https://github.com/fork/gadgets' },
    },
    cwd => [
      devGreen('widgets', cwd.widgets, 'acme/widgets'),
      devGreen('gadgets', cwd.gadgets, 'acme/gadgets'),
    ]
  );
  expect(reads).toEqual([`${WIDGETS}#dev`]);
  expect(report?.error).toBeUndefined();
  expect(report?.receipts).toHaveLength(1);
  expect(open).toHaveLength(1);
  expect(new Set(report?.unserved.map(entry => entry.reason))).toEqual(
    new Set([
      `binding 'gadgets': no remote of launch.cwd '${cwd.gadgets}' points at github.com/acme/gadgets`,
    ])
  );
});

test("a checkout whose remotes cannot be read fails the pass, and the other project's wait is still met", async () => {
  // The widgets checkout is gone, so whether it is a clone of the pinned upstream is unknown.
  const { cwd, report, reads } = await observeTwoProjects(
    { widgets: null, gadgets: { origin: GADGETS } },
    cwd => [
      devGreen('widgets', cwd.widgets, 'upstream/widgets'),
      devGreen('gadgets', cwd.gadgets, 'acme/gadgets'),
    ]
  );
  expect(reads).toEqual([`${GADGETS}#dev`]);
  expect(report?.receipts).toHaveLength(1);
  expect(report?.error).toContain(`the remotes of '${cwd.widgets}' cannot be read`);
  expect(report?.error).not.toContain('gadgets');
});
