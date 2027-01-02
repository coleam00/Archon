// @archon-test-isolated
/**
 * From a signed GitHub delivery to the start it causes, across two hosts on one SQLite store:
 * one takes the delivery and rings, the other observes and reads a fixture forge. The clock is
 * stepped a second at a time, as `wake --watch` and the server ask, with polls 180 seconds
 * apart, so a start before the next poll came from the delivery.
 */
import { afterEach, beforeEach, expect, test } from 'bun:test';
import { execFileSync } from 'node:child_process';
import { createHmac } from 'node:crypto';
import { mkdir, mkdtemp, realpath, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { bundledSourcePlugins } from '@archon/adapters/sources/bundled';
import { closeDatabase, getDatabase, resetDatabase } from '@archon/core/db/connection';
import { sourceBells } from '@archon/core/db/source-bells';
import {
  loadTestSourceHost,
  unrecorded,
  writeEventFiles,
} from '@archon/core/workflows/event-files.test-fixture';
import { getEventsPath } from '@archon/core/workflows/event-files';
import { createItemWaitObserver } from '@archon/core/workflows/source-plugins';
import { createWorkflowStore } from '@archon/core/workflows/store-adapter';
import { summarizeChecks } from '@archon/forge/operations';
import { removeTempTree } from '@archon/paths/test-utils';
import type { ItemWait } from '@archon/workflows/schemas/item-wait';
import type { SourceForgeReader } from '@archon/workflows/webhook-source-plugin';

const USER_ID = '22222222-2222-4222-8222-222222222222';
const PROJECT_ID = '33333333-3333-4333-8333-333333333333';
const SECRET = 'delivery-reads-secret';
const HEAD = 'c'.repeat(40);
const repo = { host: 'github.com', path: 'owner/repo' };
const POLL_SECONDS = 180;
const ENV_KEYS = ['ARCHON_HOME', 'DATABASE_URL', 'DELIVERY_READS_SECRET'];
const originalEnv = Object.fromEntries(ENV_KEYS.map(key => [key, process.env[key]]));
let root = '';

beforeEach(async () => {
  root = await realpath(await mkdtemp(join(tmpdir(), 'archon-delivery-reads-')));
  process.env.ARCHON_HOME = join(root, 'home');
  delete process.env.DATABASE_URL;
  process.env.DELIVERY_READS_SECRET = SECRET;
  resetDatabase();
  const project = join(root, 'project');
  await mkdir(join(project, '.archon', 'workflows'), { recursive: true });
  await writeFile(
    join(project, '.archon', 'workflows', 'stage.yaml'),
    'name: stage\ndescription: The next stage.\nnodes:\n  - id: one\n    bash: echo one\n'
  );
  await writeFile(
    join(project, '.archon', 'config.yaml'),
    'defaults:\n  loadDefaultWorkflows: false\n'
  );
  execFileSync('git', ['-C', project, 'init', '-q']);
  execFileSync('git', ['-C', project, 'remote', 'add', 'origin', 'https://github.com/owner/repo']);
  await getDatabase().query(
    `INSERT INTO remote_agent_users (id, display_name) VALUES ($1, 'Trigger actor')`,
    [USER_ID]
  );
  await getDatabase().query(
    `INSERT INTO remote_agent_codebases (id, name, repository_url, default_cwd, ai_assistant_type)
     VALUES ($1, 'owner/repo', 'https://github.com/owner/repo', $2, 'claude')`,
    [PROJECT_ID, project]
  );
});

afterEach(async () => {
  await closeDatabase();
  for (const [key, value] of Object.entries(originalEnv))
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  await removeTempTree(root);
});

const binding = (bindingId: string, over: Record<string, unknown>) => ({
  bindingId,
  hostId: 'host',
  runAsUserId: USER_ID,
  resource: 'repo:owner/repo',
  overlap: 'queue',
  launch: {
    cwd: join(root, 'project'),
    workflowName: 'stage',
    inputs: {},
    isolation: { kind: 'default' },
  },
  inputMapping: {},
  ...over,
});

const bindings = () => [
  binding('intake', {
    selector: {
      kind: 'label.changed',
      actions: ['added'],
      repository: repo,
      predicates: [
        { field: 'label.name', equals: 'factory' },
        { field: 'label.actor.login', equals: 'maintainer' },
      ],
    },
    item: { field: 'subject.number', prefix: 'issue-' },
  }),
  binding('settled', {
    selector: { kind: 'checks.settled', actions: ['settled'] },
    wake: { workflow: 'host', wait: 'checks', about: { field: 'checks.revision' } },
  }),
  binding('each-check', {
    selector: {
      kind: 'check.changed',
      actions: ['changed'],
      predicates: [{ field: 'check.phase', equals: 'completed' }],
    },
    wake: { workflow: 'host', wait: 'check', about: { field: 'check.revision' } },
  }),
  binding('dev-green', {
    selector: { kind: 'branch.checks.settled', actions: ['settled'] },
    wake: { workflow: 'host', wait: 'dev', about: { field: 'branch.name' } },
  }),
  binding('comment', {
    selector: { kind: 'comment.changed', actions: ['created'], repository: repo },
    item: { field: 'subject.number', prefix: 'issue-' },
  }),
];

const CHECKS: ItemWait = {
  event: 'checks',
  about: HEAD,
  subject: { kind: 'pr', number: 7 },
  since_commit: null,
  within_minutes: 60,
};
const CHECK: ItemWait = {
  event: 'check',
  about: HEAD,
  subject: null,
  since_commit: null,
  within_minutes: 60,
};
const DEV: ItemWait = {
  event: 'dev',
  about: { branch: 'dev' },
  subject: null,
  since_commit: null,
  within_minutes: 60,
};

async function install() {
  const store = createWorkflowStore();
  const dependencies = {
    acceptReceipt: store.acceptStartReceipt,
    isKnownUser: async (id: string) => id === USER_ID,
    hasDeliveryReceipt: store.hasStartReceiptForDelivery,
    getReceipt: store.getStartReceipt,
    bells: sourceBells,
  };
  await writeEventFiles([
    {
      sourceInstanceId: 'github',
      module: 'archon:github',
      config: { version: 1, webhookSecretEnv: 'DELIVERY_READS_SECRET', host: 'github.com' },
      observe: { everySeconds: POLL_SECONDS },
      bindings: bindings().map(binding => ({ binding })),
    },
  ]);
  const bundled = bundledSourcePlugins;
  const receiving = await loadTestSourceHost(getEventsPath(), dependencies, { bundled });
  // As `workflow wake` runs, with no webhook secret in its environment.
  delete process.env.DELIVERY_READS_SECRET;
  const observing = await loadTestSourceHost(getEventsPath(), dependencies, {
    bundled,
    host: 'wake',
  });

  /** What GitHub shows now. */
  const forge = {
    labelled: new Map<number, { id: string; login: string }>(),
    green: false,
    /** Of six checks on the commit, how many have completed. */
    completed: 0,
    /** Reads of checks that still answer the state before `green`. */
    lag: 0,
    reads: [] as string[],
  };
  const checks = (read: string) => {
    forge.reads.push(read);
    const done = forge.green && forge.lag-- <= 0;
    const units = [
      {
        unit: { kind: 'check' as const, id: '1', name: 'test' },
        nativeState: done ? 'completed' : 'in_progress',
        phase: done ? ('completed' as const) : ('running' as const),
        nativeResult: done ? 'success' : null,
        result: done ? ('success' as const) : null,
        state: done ? ('green' as const) : ('pending' as const),
      },
    ];
    return {
      revision: HEAD,
      units,
      summary: summarizeChecks(units),
      required: { units: [], summary: summarizeChecks([]) },
      runsPending: false,
    };
  };
  const commitUnits = () =>
    ['1', '2', '3', '4', '5', '6'].map((id, index) => {
      const done = index < forge.completed;
      return {
        unit: { kind: 'check' as const, id, name: `test ${id}` },
        nativeState: done ? 'completed' : 'in_progress',
        phase: done ? ('completed' as const) : ('running' as const),
        nativeResult: done ? 'success' : null,
        result: done ? ('success' as const) : null,
        state: done ? ('green' as const) : ('pending' as const),
      };
    });
  const refuse = async (): Promise<never> => {
    throw new Error('no such read expected');
  };
  const reader: SourceForgeReader = {
    prChecks: async ({ number }) => ({ ref: { repo, number }, ...checks('pr') }),
    branchChecks: async ({ branch }) => ({ repo, branch, ...checks('branch') }),
    issuesWithLabel: async ({ label }) => {
      forge.reads.push('label');
      return {
        repo,
        label,
        items: [...forge.labelled.keys()].map(number => ({
          ref: { repo, number },
          kind: 'issue' as const,
          url: `https://github.com/owner/repo/issues/${String(number)}`,
          state: 'open' as const,
        })),
      };
    },
    labelAdded: async ({ kind, number, label }) => {
      const event = forge.labelled.get(number);
      const id = event?.id ?? '';
      const login = event?.login ?? '';
      return {
        subject: { kind, ref: { repo, number } },
        name: label,
        added: {
          id,
          at: new Date(Date.now() + 60_000).toISOString(),
          actor: { host: 'github.com', id: login, login, type: 'user' as const },
        },
      };
    },
    commitChecks: async () => {
      const units = commitUnits();
      return {
        repo,
        branch: null,
        revision: HEAD,
        units,
        summary: summarizeChecks(units),
        runsPending: true,
      };
    },
    prReviews: refuse,
    issuesOpened: refuse,
  };
  const observer = createItemWaitObserver({
    record: unrecorded,
    sources: observing,
    store,
    forge: reader,
  });
  let second = 0;
  const now = () => new Date(Date.now() + second * 1000);
  const failures: string[] = [];
  const pass = async () => {
    for (const { error } of await observer.pass(now())) if (error) failures.push(error);
  };
  const starts = async () =>
    (
      await getDatabase().query<{ binding_id: string }>(
        "SELECT binding_id FROM remote_agent_start_receipt_bindings WHERE preparation_status = 'pending' ORDER BY binding_id"
      )
    ).rows.map(row => row.binding_id);
  // The first poll sees what is already there; every start below comes after it.
  await pass();
  return {
    forge,
    failures,
    starts,
    /** Leave `waits` on an item, as a stage that completes does. */
    async wait(...waits: ItemWait[]) {
      const run = await store.createWorkflowRun({
        workflow_name: 'host',
        user_message: '',
        codebase_id: PROJECT_ID,
        item_key: 'pr-7',
      });
      await store.claimPendingWorkflowRun(run.id);
      await store.completeWorkflowRun(run.id, { duration_ms: 1 }, undefined, { waits });
    },
    async deliver(
      eventName: string,
      payload: Record<string, unknown>,
      id = 'delivery-1',
      /** `ring` as the watcher's own webhook address takes it. */
      way: 'receive' | 'ring' = 'receive'
    ) {
      const body = JSON.stringify({ repository: { full_name: 'owner/repo' }, ...payload });
      const signature = createHmac('sha256', SECRET).update(body).digest('hex');
      expect(
        await receiving[way]('github', {
          body,
          headers: {
            'x-hub-signature-256': `sha256=${signature}`,
            'x-github-delivery': id,
            'x-github-event': eventName,
          },
          receivedAt: new Date().toISOString(),
        })
      ).toBe(way === 'ring' ? 'rung' : 'accepted');
    },
    /** Let `seconds` go by with no poll due. */
    async tick(seconds: number) {
      for (let passed = 0; passed < seconds; passed++) {
        second += 1;
        if (await observer.rung(now())) await pass();
      }
    },
    /** Let the interval pass and poll. */
    async poll() {
      second += POLL_SECONDS;
      await pass();
    },
  };
}

const labelled = (number: number, login = 'maintainer') => ({
  action: 'labeled',
  sender: { id: 1, login },
  issue: { number, state: 'open' },
  label: { id: 1, name: 'factory' },
});
const checked = (id: number) => ({
  action: 'completed',
  check_run: {
    id,
    name: 'test',
    head_sha: HEAD,
    status: 'completed',
    conclusion: 'success',
    pull_requests: [],
    check_suite: { head_branch: 'dev' },
  },
});

test('a label starts its stage within 10 seconds of its delivery, once, whoever reads it next', async () => {
  const archon = await install();
  archon.forge.labelled.set(5, { id: 'add-5', login: 'maintainer' });
  await archon.deliver('issues', labelled(5));
  expect(await archon.starts()).toEqual([]);
  await archon.tick(10);
  expect(await archon.starts()).toEqual(['intake']);
  await archon.poll();
  // The captured delivery sent again, under its own id and a new one, only causes reads.
  await archon.deliver('issues', labelled(5));
  await archon.deliver('issues', labelled(5), 'delivery-2');
  await archon.tick(10);
  expect(await archon.starts()).toEqual(['intake']);
  expect(archon.failures).toEqual([]);
});

test("a label delivered to the watcher's own address starts its stage once, sent again under any id", async () => {
  const archon = await install();
  archon.forge.labelled.set(5, { id: 'add-5', login: 'maintainer' });
  for (const id of ['delivery-1', 'delivery-1', 'delivery-2']) {
    await archon.deliver('issues', labelled(5), id, 'ring');
    await archon.tick(10);
    expect(await archon.starts()).toEqual(['intake']);
  }
  expect(archon.failures).toEqual([]);
});

test("who added a label is the forge's label event's to say, not the delivery's sender's", async () => {
  const archon = await install();
  archon.forge.labelled.set(5, { id: 'add-5', login: 'stranger' });
  await archon.deliver('issues', labelled(5, 'maintainer'));
  await archon.tick(10);
  expect(archon.forge.reads).toContain('label');
  expect(await archon.starts()).toEqual([]);
});

test('the last check wakes a pull request wait within 10 seconds, once by event and by poll', async () => {
  const archon = await install();
  await archon.wait(CHECKS);
  // An earlier check finishes while the last one still runs.
  await archon.deliver('check_run', checked(1));
  await archon.tick(10);
  expect(await archon.starts()).toEqual([]);
  archon.forge.green = true;
  await archon.deliver('check_run', checked(2));
  await archon.tick(10);
  expect(await archon.starts()).toEqual(['settled']);
  // The woken stage ends waiting at the same commit: the poll sees the same state again.
  await archon.wait(CHECKS);
  await archon.tick(5);
  await archon.poll();
  expect(await archon.starts()).toEqual(['settled']);
  expect(archon.failures).toEqual([]);
});

test('a poll that comes first finds a lost delivery, and the late one wakes nothing again', async () => {
  const archon = await install();
  await archon.wait(CHECKS);
  await archon.tick(5);
  archon.forge.green = true;
  await archon.tick(10);
  expect(await archon.starts()).toEqual([]);
  await archon.poll();
  expect(await archon.starts()).toEqual(['settled']);
  await archon.wait(CHECKS);
  await archon.deliver('check_run', checked(1));
  await archon.tick(10);
  expect(await archon.starts()).toEqual(['settled']);
});

test('a branch wait wakes within 10 seconds, also when the forge first answers the old state', async () => {
  const archon = await install();
  await archon.wait(DEV);
  await archon.tick(5);
  archon.forge.green = true;
  archon.forge.lag = 1;
  archon.forge.reads.length = 0;
  await archon.deliver('check_run', checked(1));
  await archon.tick(10);
  expect(archon.forge.reads).toEqual(['branch', 'branch']);
  expect(await archon.starts()).toEqual(['dev-green']);
});

test('a wait that opens after its checks finished is met at once, with no delivery', async () => {
  const archon = await install();
  archon.forge.green = true;
  await archon.wait(CHECKS);
  await archon.tick(1);
  expect(await archon.starts()).toEqual(['settled']);
});

test('checks that finished before a wait opened wake it once, and a stage that waits again waits for the next one', async () => {
  const archon = await install();
  archon.forge.completed = 5;
  const wakes = async () => {
    await archon.tick(4);
    return (await archon.starts()).length;
  };
  for (let round = 0; round < 2; round++) {
    await archon.wait(CHECK);
    expect(await wakes()).toBe(1);
  }
  archon.forge.completed = 6;
  await archon.deliver('check_run', checked(6));
  expect(await wakes()).toBe(2);
  await archon.wait(CHECK);
  expect(await wakes()).toBe(2);
  expect(archon.failures).toEqual([]);
});

test('an event no read serves starts from its delivery, and a copy under any id starts nothing', async () => {
  const archon = await install();
  const comment = {
    action: 'created',
    issue: { number: 5 },
    comment: { id: 9, user: { id: 1, login: 'someone' } },
  };
  await archon.deliver('issue_comment', comment);
  await archon.deliver('issue_comment', comment);
  await archon.deliver('issue_comment', comment, 'delivery-2');
  expect(await archon.starts()).toEqual(['comment']);
});

test('bells reach every observer until they are ten minutes old, and one of a kind this Archon does not know is passed over', async () => {
  const change = { kind: 'label' as const, repo, label: 'factory' };
  await sourceBells.ring('github', [change, { kind: 'pr', repo, number: 7 }]);
  const heard = () => sourceBells.recent(['github']);
  const first = await heard();
  expect(first.map(bell => bell.change)).toEqual(
    expect.arrayContaining([change, { kind: 'pr', repo, number: 7 }])
  );
  expect(await heard()).toEqual(first);
  await getDatabase().query(
    "UPDATE remote_agent_source_bells SET kind = 'from-a-later-archon' WHERE kind = 'pr'"
  );
  // Ringing again is a new ring of the same bell.
  await sourceBells.ring('github', [change]);
  const again = await heard();
  expect(again.map(bell => bell.change)).toEqual([change]);
  expect(first.map(bell => bell.ringId)).not.toContain(again[0]?.ringId);
  await getDatabase().query('UPDATE remote_agent_source_bells SET rung_at = $1', [
    new Date(Date.now() - 11 * 60_000).toISOString(),
  ]);
  await sourceBells.ring('other', [change]);
  expect(await heard()).toEqual([]);
});
