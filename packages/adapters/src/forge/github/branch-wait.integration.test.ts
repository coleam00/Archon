// @archon-test-isolated
/**
 * Waits for a branch and for a pull request's checks, end to end: a run's persisted wait, observed through the engine with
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
import { handleGithubOperation } from './operations';
import {
  cancelledWithFailedJob,
  green,
  type Pushed,
  pushedBranchGitHub,
  running,
} from './pushed-branch.test-fixture';
import { registerSecret } from '@archon/paths/credential-redaction';
import { trackTempRoots } from '@archon/paths/test-utils';
import { SqliteAdapter, sqliteDialect } from '@archon/core/db/adapters/sqlite';
import { pool } from '@archon/core/db/connection';
import { makeSqlConformanceHarness } from '@archon/core/db/workflow-store.conformance-harness';
import { completeWithWaits, projectKey, readReceipt } from '@archon/core/db/item-waits.conformance';
import { acceptStartReceipt } from '@archon/core/db/start-receipt-writes';
import {
  loadTestSourceHost,
  unrecorded,
  writeEventFiles,
} from '@archon/core/workflows/event-files.test-fixture';
import { createItemWaitObserver } from '@archon/core/workflows/source-plugins';
import { listAttentionQueue } from '@archon/workflows/attention-queue';
import { readItem } from '@archon/workflows/item-read';
import { overdueWaitItems, stoppedItems } from '@archon/workflows/queue-items-without-run';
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
  since_commit: null,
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

/**
 * A real store, and an observer of it for `land` waiting on a project at REMOTE: for its `dev`,
 * or for what `bindings`, given the project's checkout, wake.
 */
async function landObserver(
  forge: SourceForgeReader,
  bindings = (cwd: string): ConfiguredBinding['binding'][] => [devGreen('dev-green', cwd)]
) {
  const root = trackTempRoot(await mkdtemp(join(tmpdir(), 'archon-branch-wait-')));
  const db = new SqliteAdapter(join(root, 'store.db'));
  const harness = {
    ...(await makeSqlConformanceHarness(db, sqliteDialect, 'sqlite', () => db.close())),
    db,
  };
  await db.query('UPDATE remote_agent_codebases SET repository_url = $1 WHERE id = $2', [
    REMOTE,
    CONFORMANCE_CODEBASE_ID,
  ]);
  // The launch checkout: the wake names the branch's repository, which a remote must point at.
  const checkout = join(root, 'checkout');
  await mkdir(checkout);
  execFileSync('git', ['-C', checkout, 'init', '-q']);
  execFileSync('git', ['-C', checkout, 'remote', 'add', 'origin', REMOTE]);
  const directory = await eventFiles(root, bindings(checkout));
  const sources = await loadTestSourceHost(directory, {
    acceptReceipt: input =>
      acceptStartReceipt(input, async () => ({
        id: CONFORMANCE_CODEBASE_ID,
        key: await projectKey(harness),
      })),
    isKnownUser: async () => true,
    hasDeliveryReceipt: (source, delivery) =>
      harness.store.hasStartReceiptForDelivery(source, delivery),
    getReceipt: id => harness.store.getStartReceipt(id),
    bells: { ring: async () => undefined, recent: async () => [] },
  });
  const observer = createItemWaitObserver({
    record: unrecorded,
    sources,
    store: harness.store,
    forge,
  });
  const at = (seconds: number) => new Date(Date.parse('2026-01-01T00:00:00Z') + seconds * 1000);
  return { harness, passAt: (seconds: number) => observer.pass(at(seconds)) };
}

test('a green head wakes the waiting run once, and wakes a later run waiting on the same item again', async () => {
  const reads: string[] = [];
  const { harness, passAt } = await landObserver(greenDev(reads));
  try {
    const first = await completeWithWaits(harness, [DEV_GREEN], { workflow: 'land' });

    // The head was green before the wait opened; the first pass wakes it.
    const [woken] = (await passAt(0)) ?? [];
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
    expect(await passAt(15)).toEqual([]);

    // A later run of `land` on the item waits on `dev` again while the head is unchanged: the
    // same green state is its own delivery for that run, and wakes it.
    const second = await completeWithWaits(harness, [DEV_GREEN], { workflow: 'land' });
    const [again] = (await passAt(30)) ?? [];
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

test('a wait that counts from a red commit is met once, by a newer green commit that is not the head', async () => {
  // `dev` as #8636 saw it, read through the GitHub plugin; it moves between passes.
  const [red, newer, fixed, moving, head] = ['1', '2', '3', '4', '5'].map(c => c.repeat(40));
  if (!red || !newer || !fixed || !moving || !head) throw new Error('five commits');
  let pushes: Pushed[] = [
    { commit: fixed, runs: running },
    { commit: newer, runs: cancelledWithFailedJob },
    { commit: red, runs: cancelledWithFailedJob },
    { commit: '0'.repeat(40), runs: green },
  ];
  const forge: SourceForgeReader = {
    ...greenDev([]),
    branchChecks: async ({ branch, sinceCommit }) => {
      const response = await handleGithubOperation(
        {
          operationId: 'branch',
          op: 'checks.commit',
          repo: { host: 'github.com', path: 'acme/widgets' },
          at: { kind: 'branch', name: branch, sinceCommit },
        },
        { token: 'fixture', fetch: pushedBranchGitHub('acme/widgets', pushes).fetch }
      );
      if (!response.ok || response.result.op !== 'checks.commit')
        throw new Error(JSON.stringify(response));
      return response.result.value;
    },
  };
  const { harness, passAt } = await landObserver(forge);
  try {
    await completeWithWaits(harness, [{ ...DEV_GREEN, since_commit: red }], { workflow: 'land' });
    // Green is only older than the commit the wait counts from.
    expect(await passAt(0)).toMatchObject([{ receipts: [] }]);
    expect(await harness.store.listOpenItemWaits()).toMatchObject([{ sinceCommit: red }]);

    pushes = [
      { commit: head, runs: running },
      { commit: moving, runs: running },
      { commit: fixed, runs: green },
      ...pushes.slice(1),
    ];
    const [woken] = (await passAt(15)) ?? [];
    expect(woken?.receipts).toHaveLength(1);
    expect(await readReceipt(harness, woken?.receipts[0] ?? '')).toMatchObject({
      outcome: 'matched',
      bindings: [{ status: 'pending', itemKey: 'pr-7' }],
    });
    const receipt = await harness.store.getStartReceipt(woken?.receipts[0] ?? '');
    expect(receipt?.deliveryId).toContain(`@dev:${fixed}:green:`);
    expect(await harness.store.listOpenItemWaits()).toEqual([]);

    // The next commit settles green too, and starts nothing more.
    pushes = pushes.map(push => (push.commit === moving ? { ...push, runs: green } : push));
    expect(await passAt(30)).toEqual([]);
  } finally {
    await harness.close();
  }
});

/** A binding launched in `cwd` that the settled checks of a pull request wake, for wait `wait`. */
const checksSettled = (wait: string, cwd: string) => ({
  ...devGreen(wait, cwd),
  selector: { kind: 'checks.settled', actions: ['settled'] },
  inputMapping: { head: { source: 'field', field: 'checks.revision' } },
  wake: { workflow: 'land', wait, about: { field: 'checks.revision' }, input: 'waited' },
});

/** A binding launched in `cwd` that a check at the waited commit wakes, for wait `wait`. */
const checkChanged = (bindingId: string, wait: string, cwd: string, input: string) => ({
  ...checksSettled(wait, cwd),
  bindingId,
  selector: { kind: 'check.changed', actions: ['changed'] },
  inputMapping: { head: { source: 'field', field: input } },
  wake: { workflow: 'land', wait, about: { field: 'check.revision' }, input: 'waited' },
});

const PR_CHECKS = {
  ...DEV_GREEN,
  event: 'checks',
  about: HEAD,
  subject: { kind: 'pr', number: 7 },
} as const;

/** A forge whose pull request 7 has one check; what is required of it is unknown when `now.unknown` says why. */
function pullRequestChecks(now: { state: 'pending' | 'green'; unknown?: string }) {
  const repo = { host: 'github.com', path: 'acme/widgets' };
  const checksAt = (revision: string) => {
    const green = now.state === 'green';
    const units = [
      {
        unit: { kind: 'check' as const, id: '1', name: 'test' },
        nativeState: green ? 'completed' : 'in_progress',
        phase: green ? ('completed' as const) : ('running' as const),
        nativeResult: green ? 'success' : null,
        result: green ? ('success' as const) : null,
        state: now.state,
      },
    ];
    return {
      revision,
      units,
      summary: summarizeChecks(units),
      ...(now.unknown === undefined
        ? { required: { units: [], summary: summarizeChecks([]) } }
        : { required: null, requiredUnknownReason: now.unknown }),
      runsPending: false,
    };
  };
  return {
    ...greenDev([]),
    commitChecks: async ({ revision }) => ({ repo, branch: null, ...checksAt(revision) }),
    prChecks: async ({ number, revision }) => ({ ref: { repo, number }, ...checksAt(revision) }),
  } satisfies SourceForgeReader;
}

/** Why each wait on `pr-7` cannot end, by event, as the item read and overdue attention show it. */
async function shownReasons(harness: Awaited<ReturnType<typeof landObserver>>['harness']) {
  await harness.db.query('UPDATE remote_agent_item_waits SET deadline_at = $1', [
    '2026-06-01T00:00:00.000Z',
  ]);
  const { store } = harness;
  const source = {
    store,
    branchOf: async () => null,
    itemsWithoutRun: () => overdueWaitItems(store),
  };
  const item = await readItem(source, await projectKey(harness), 'pr-7');
  const overdue = (await listAttentionQueue(source)).flatMap(entry =>
    'kind' in entry && entry.kind === 'overdue_wait' ? entry.waits : []
  );
  const byEvent = (waits: readonly { event: string; cannotEndReason?: string }[] = []) =>
    Object.fromEntries(waits.map(wait => [wait.event, wait.cannotEndReason]));
  return { item: byEvent(item?.waits), attention: byEvent(overdue) };
}

test('a wait for checks shows why it cannot end, in the item and in attention, until a read succeeds', async () => {
  const secret = 'fixture-secret-6501';
  registerSecret(secret);
  const now: Parameters<typeof pullRequestChecks>[0] = {
    state: 'pending',
    unknown: `HTTP 403 for ${secret}`,
  };
  const { harness, passAt } = await landObserver(pullRequestChecks(now), cwd => [
    checksSettled('checks', cwd),
    checksSettled('no-pr', cwd),
  ]);
  try {
    await completeWithWaits(harness, [PR_CHECKS, { ...PR_CHECKS, event: 'no-pr', subject: null }], {
      workflow: 'land',
    });
    await passAt(0);
    const noPr = expect.stringContaining('names no pull request');
    const stuck = { checks: expect.stringContaining('HTTP 403'), 'no-pr': noPr };
    const shown = await shownReasons(harness);
    expect(shown).toEqual({ item: stuck, attention: stuck });
    expect(JSON.stringify(shown)).not.toContain(secret);

    // The required checks can be read again, and the check still runs: the wait stays open.
    now.unknown = undefined;
    await passAt(15);
    const readable = { checks: undefined, 'no-pr': noPr };
    expect(await shownReasons(harness)).toEqual({ item: readable, attention: readable });

    now.state = 'green';
    expect(await passAt(30)).toMatchObject([{ receipts: [expect.any(String)] }]);
    expect(await harness.store.listOpenItemWaits()).toEqual([]);
  } finally {
    await harness.close();
  }
});

test('a wait for checks that settles normally never shows a reason', async () => {
  const now: Parameters<typeof pullRequestChecks>[0] = { state: 'pending' };
  const { harness, passAt } = await landObserver(pullRequestChecks(now), cwd => [
    checksSettled('checks', cwd),
  ]);
  try {
    const run = await completeWithWaits(harness, [PR_CHECKS], { workflow: 'land' });
    await passAt(0);
    const none = { checks: undefined };
    expect(await shownReasons(harness)).toEqual({ item: none, attention: none });
    now.state = 'green';
    await passAt(15);
    const met = await harness.db.query(
      'SELECT closed_as, cannot_end_reason FROM remote_agent_item_waits WHERE run_id = $1',
      [run]
    );
    expect(met.rows).toEqual([{ closed_as: 'met', cannot_end_reason: null }]);
  } finally {
    await harness.close();
  }
});

test('a wait that a later check can still meet shows no reason, whatever one binding says now', async () => {
  const { harness, passAt } = await landObserver(
    pullRequestChecks({ state: 'pending', unknown: 'HTTP 403' }),
    cwd => [
      // The running check has no result yet, so this binding rejects its event.
      checkChanged('per-check', 'rejects', cwd, 'check.result'),
      // Its required checks are unknown, but the other binding needs none.
      { ...checksSettled('either', cwd), item: { field: 'subject.number', prefix: 'pr-' } },
      {
        ...checkChanged('completed', 'either', cwd, 'check.revision'),
        selector: {
          kind: 'check.changed',
          actions: ['changed'],
          predicates: [{ field: 'check.phase', equals: 'completed' }],
        },
      },
    ]
  );
  try {
    const wait = { ...PR_CHECKS, subject: null };
    await completeWithWaits(
      harness,
      [
        { ...wait, event: 'rejects' },
        { ...wait, event: 'either' },
      ],
      { workflow: 'land' }
    );
    const [report] = await passAt(0);
    expect(report?.unserved).toMatchObject([
      { wait: { event: 'rejects' }, reason: expect.stringContaining('check.result') },
    ]);
    const none = { rejects: undefined, either: undefined };
    expect(await shownReasons(harness)).toEqual({ item: none, attention: none });
    // Past the deadline only the settled checks are polled; a delivery still meets the wait.
    await passAt(200 * 86_400);
    expect(await shownReasons(harness)).toEqual({ item: none, attention: none });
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
    const projects = new Map<string, { id: string; key: string }>();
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
      projects.set(project, { id: codebaseId, key: item.projectKey });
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

test('a wait for checks that already settled closes at once with a reason and lists the item in attention, while a new commit still wakes', async () => {
  const { harness, passAt } = await landObserver(pullRequestChecks({ state: 'green' }), cwd => [
    checksSettled('checks', cwd),
  ]);
  try {
    // 1. First run waits at HEAD; settled checks wake it.
    await completeWithWaits(harness, [PR_CHECKS], { workflow: 'land' });
    const [woken] = (await passAt(0)) ?? [];
    expect(woken?.receipts).toHaveLength(1);
    expect(await harness.store.listOpenItemWaits()).toEqual([]);
    // The woken start launched the next stage.
    await pool.query(
      "UPDATE remote_agent_start_receipt_bindings SET preparation_status = 'complete' WHERE receipt_id = $1",
      [woken?.receipts[0]]
    );

    // 2. Woken stage runs and waits again at the same commit HEAD: its wait closes at once.
    const secondRunId = await completeWithWaits(harness, [PR_CHECKS], { workflow: 'land' });
    const [replayed] = (await passAt(15)) ?? [];
    expect(replayed?.receipts).toEqual([]);
    expect(await harness.store.listOpenItemWaits()).toEqual([]);

    // The item is listed in attention as stopped with the wait-closed reason, and item() reads it.
    const source = {
      store: harness.store,
      readRunOutputs: async () => [],
      itemsWithoutRun: () => stoppedItems(harness.store),
      branchOf: async () => null,
    };
    const attention = await listAttentionQueue(source);
    const stopped = attention.find(
      entry => 'kind' in entry && entry.kind === 'stopped' && entry.stoppedIn.runId === secondRunId
    );
    expect(stopped).toMatchObject({
      kind: 'stopped',
      waitClosed: {
        event: 'checks',
        about: HEAD,
        reason: expect.stringContaining(HEAD),
      },
      cause: expect.stringContaining(HEAD),
    });
    const item = await readItem(source, await projectKey(harness), 'pr-7');
    expect(item?.runs.find(run => run.id === secondRunId)?.stopRecord?.waitClosed).toMatchObject({
      event: 'checks',
      about: HEAD,
      reason: expect.stringContaining(HEAD),
    });

    // 3. Waiting at a new commit still wakes as today.
    const nextCommit = 'd'.repeat(40);
    await completeWithWaits(harness, [{ ...PR_CHECKS, about: nextCommit }], { workflow: 'land' });
    const [wokenNext] = (await passAt(30)) ?? [];
    expect(wokenNext?.receipts).toHaveLength(1);
    expect(await harness.store.listOpenItemWaits()).toEqual([]);
  } finally {
    await harness.close();
  }
});
