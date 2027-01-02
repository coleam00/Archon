import { readWorkflowSourceState } from '@archon/workflows/schemas/run-metadata';
import { resolveProjectPaths } from '@archon/workflows/run-paths';
import { listWorkflowEvents } from '@archon/core/db/workflow-events';
import { randomUUID } from 'node:crypto';
import { getOrCreateConversation } from '@archon/core/db/conversations';
import { listMessages } from '@archon/core/db/messages';
import { createSqlWorkflowHost } from '@archon/core/workflows/sql-host';
import { execFileSync } from 'node:child_process';
import { registerBuiltinProviders, registerCommunityProviders } from '@archon/providers/in-process';
import * as namedCredentials from '@archon/core/db/named-credentials';
import { saveCredential, setDefault } from '@archon/core/db/named-credentials';
import { invokeOperation } from '@archon/core/operations/operation';
import { operatorOperations } from '@archon/core/operations/operator-operations';
import { deadlineWaitCursor } from '@archon/workflows/store';
import { usageLimitedStartItems } from '@archon/workflows/queue-items-without-run';
import { listAttentionQueue } from '@archon/workflows/attention-queue';
import { runFailedRef } from '@archon/workflows/attention-item-refs';
import { attentionQueueSource } from '@archon/core/operations/attention-queue';
import type { WorkflowWaitContext } from '@archon/workflows/schemas/workflow-run';
import {
  getWorkflowRun,
  pauseWorkflowRunForWait,
  resumeWorkflowRun,
} from '@archon/core/db/workflows';
import * as git from '@archon/git';
import { execFileAsync } from '@archon/git';
/**
 * The server hosting resource starts against a real SQLite database, a real workflow
 * checkout and a real source-plugin module. Only the engine is recorded: it claims the
 * pending run exactly as the executor does, so the claim fence stays the real one.
 */
import { afterEach, beforeEach, describe, expect, spyOn, test } from 'bun:test';
import { mkdir, mkdtemp, realpath, rm, writeFile, readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { OpenAPIHono } from '@hono/zod-openapi';
import { closeDatabase, getDatabase, resetDatabase } from '@archon/core/db/connection';
import { defaultPlatformPolicies } from '@archon/adapters/platform-policies';
import { setPlatformPolicies } from '@archon/core/platforms/registry';
import { registerFolder, registerRepository } from '@archon/core';
import {
  createCodebase,
  updateCodebase,
  findCodebaseByDefaultCwd,
} from '@archon/core/db/codebases';
import { getStartReceipt, hasStartReceiptForDelivery } from '@archon/core/db/resource-starts';
import { getItem, getItemRuns } from '@archon/core/db/items';
import { claimPendingWorkflowRun } from '@archon/core/db/workflows';
import { ResourceStartDrainError } from '@archon/core/workflows/resource-start-drain-error';
import {
  drainResourceStartHost,
  startAdmittedResourceStart,
} from '@archon/core/workflows/resource-start-host';
import { drainFailedItems } from '@archon/workflows/drain-failed-items';
import { startNamed } from '@archon/core/workflows/start-state';
import * as runSource from '@archon/workflows/run-source';
import * as engineFingerprint from '@archon/paths/engine-fingerprint';
import { registerSecret } from '@archon/paths/credential-redaction';
import { captureLogLines, removeTempTree } from '@archon/paths/test-utils';
import type { IWorkflowEngine, WorkflowEngineSubmitInput } from '@archon/workflows/engine-port';
import { RESOURCE_START_METADATA_KEY } from '@archon/workflows/schemas/resource-start';
import { HeadlessPlatform } from '@archon/core/workflows/headless-platform';
import { registerWebhookSourceRoutes } from '../routes/webhooks';
import { createServerResourceStartHost } from './resource-start-hosting';
import type { RunDeliveryPlatform, RunDeliveryPlatforms } from './run-delivery';
import type { WorkflowMessageMetadata } from '@archon/workflows/deps';
import { projectRefForCodebase } from '@archon/core/operations/attention-queue';
import { getConversationById } from '@archon/core/db/conversations';
import {
  loadTestSourceHost,
  writeEventFiles,
} from '@archon/core/workflows/event-files.test-fixture';
import { readAwaitedPullRequests } from '@archon/core/workflows/awaited-pull-requests';
import type { PullRequestAnswer } from '@archon/workflows/pull-request-read';
import {
  startWorkflowContinuationScheduler,
  stopWorkflowContinuationScheduler,
} from './workflow-resume-service';

registerBuiltinProviders();
registerCommunityProviders();

const USER_ID = '22222222-2222-4222-8222-222222222222';
const HOST_ID = 'server-host';
let root = '';
const originalArchonHome = process.env.ARCHON_HOME;
const originalDatabaseUrl = process.env.DATABASE_URL;

/** Records every submission and takes the engine's real pending claim. */
function recordingEngine(): IWorkflowEngine & {
  submitted: WorkflowEngineSubmitInput[];
  claimed: string[];
  resumed: string[];
} {
  const submitted: WorkflowEngineSubmitInput[] = [];
  const claimed: string[] = [];
  const resumed: string[] = [];
  return {
    submitted,
    claimed,
    resumed,
    async submit(input) {
      submitted.push(input);
      const run = input.options?.preCreatedRun;
      if (!run) throw new Error('resource starts always submit a pre-created run');
      const claim = await claimPendingWorkflowRun(run.id);
      if (!claim) return { success: false, workflowRunId: run.id, error: 'claim lost' };
      claimed.push(run.id);
      return { success: true, workflowRunId: run.id };
    },
    // Records the run a continuation host resumes; executing it is the engine's own test.
    async resume(input) {
      resumed.push(input.run.id);
      throw new Error('resume recorded');
    },
    async subscribe() {
      throw new Error('not used');
    },
    async watchAttention() {
      throw new Error('not used');
    },
  };
}

// A deadline, not an attempt count: on a Windows runner one drain (source capture, git,
// SQLite) can take longer than the ~2 s that 200 short polls used to allow.
const UNTIL_DEADLINE_MS = 15_000;

async function until<T>(read: () => T | undefined | Promise<T | undefined>): Promise<T> {
  const deadline = Date.now() + UNTIL_DEADLINE_MS;
  while (Date.now() < deadline) {
    const value = await read();
    if (value !== undefined) return value;
    await Bun.sleep(10);
  }
  throw new Error(`condition not reached within ${String(UNTIL_DEADLINE_MS)} ms`);
}

interface Fixture {
  app: OpenAPIHono;
  engine: ReturnType<typeof recordingEngine>;
  host: ReturnType<typeof createServerResourceStartHost>;
  /** `binding` stands for what a real plugin evaluates onto the binding it starts. */
  deliver: (
    delivery: string,
    overlap: 'skip' | 'queue',
    binding?: Record<string, unknown>
  ) => Promise<Response>;
}

// Every start loads its workflows twice. These tests start only their own, so the bundled ones
// are left out: loading them on a Windows runner has outlasted `until`'s deadline.
async function writeProjectConfig(settings = ''): Promise<void> {
  await writeFile(
    join(root, 'project', '.archon', 'config.yaml'),
    `defaults:\n  loadDefaultWorkflows: false\n${settings}`
  );
}

async function fixture(
  autoDrain = true,
  isolation:
    | { kind: 'in-place' }
    | { kind: 'worktree'; fromBranch?: string; branch?: string }
    | { kind: 'default' } = {
    kind: 'in-place',
  },
  initGit = true,
  launchCwd?: string,
  mutatesCheckout?: boolean
): Promise<Fixture> {
  const project = join(root, 'project');
  await mkdir(join(project, '.archon', 'workflows'), { recursive: true });
  await writeFile(
    join(project, '.archon', 'workflows', 'hosted.yaml'),
    'name: hosted\ndescription: Server-hosted start.\n' +
      (mutatesCheckout === undefined ? '' : `mutates_checkout: ${String(mutatesCheckout)}\n`) +
      'nodes:\n  - id: one\n    bash: echo one\n'
  );
  await writeProjectConfig();
  if (initGit) expect(await Bun.spawn(['git', 'init', '-q'], { cwd: project }).exited).toBe(0);
  if (isolation.kind === 'worktree') {
    // A worktree syncs from the remote's base branch, so give the project a local one.
    const origin = join(root, 'origin.git');
    for (const [cwd, argv] of [
      [root, ['git', 'init', '-q', '--bare', '-b', 'main', origin]],
      [project, ['git', 'checkout', '-q', '-b', 'main']],
      [
        project,
        [
          'git',
          '-c',
          'user.name=t',
          '-c',
          'user.email=t@t',
          'commit',
          '-q',
          '--allow-empty',
          '-m',
          'base',
        ],
      ],
      [project, ['git', 'remote', 'add', 'origin', origin]],
      [project, ['git', 'push', '-q', 'origin', 'main']],
      [project, ['git', 'remote', 'set-head', 'origin', 'main']],
    ] as const) {
      expect(await Bun.spawn([...argv], { cwd }).exited).toBe(0);
    }
  }

  // The module is an installed plugin: it trusts nothing but its own config.
  const modulePath = join(root, 'plugin.mjs');
  await writeFile(
    modulePath,
    `export default ({ sourceInstanceId, config }) => ({
      async receive(request) {
        const body = JSON.parse(request.body);
        return {
          status: 'received',
          acceptance: {
            receipt: {
              id: crypto.randomUUID(),
              sourceInstanceId,
              deliveryId: body.delivery,
              contentDigest: 'sha256:' + body.delivery,
              receivedAt: request.receivedAt,
              occurredAt: null,
              sourceActor: null,
            },
            outcome: 'matched',
            bindings: [{ ...config.binding, overlap: body.overlap, ...body.binding }],
          },
        };
      },
    });\n`
  );
  const directory = join(root, 'events');
  await writeEventFiles(
    [
      {
        sourceInstanceId: 'events',
        module: modulePath,
        config: {
          binding: {
            bindingId: 'hosted',
            bindingRevision: null,
            hostId: HOST_ID,
            runAsUserId: USER_ID,
            resource: 'repo:hosted',
            capacity: 1,
            launch: {
              cwd: launchCwd ?? project,
              discoveryCwd: project,
              workflowName: 'hosted',
              inputs: {},
              isolation,
            },
          },
        },
      },
    ],
    directory
  );

  const engine = recordingEngine();
  const workflowHost = { ...createSqlWorkflowHost(), engine };
  const host = createServerResourceStartHost([HOST_ID], workflowHost, new Map());
  const app = new OpenAPIHono();
  registerWebhookSourceRoutes(
    app,
    await loadTestSourceHost(directory, {
      acceptReceipt: input => workflowHost.deps.store.acceptStartReceipt(input),
      isKnownUser: async id => (await workflowHost.records.users.getUserById(id)) !== null,
      hasDeliveryReceipt: hasStartReceiptForDelivery,
      getReceipt: getStartReceipt,
      bells: { ring: async () => undefined, recent: async () => [] },
    }),
    autoDrain ? (): void => void host.requestDrain() : undefined
  );
  return {
    app,
    engine,
    host,
    deliver: async (delivery, overlap, binding) =>
      await app.request('/webhooks/sources/events', {
        method: 'POST',
        body: JSON.stringify({ delivery, overlap, binding }),
      }),
  };
}

async function receiptIdOf(delivery: string): Promise<string> {
  const row = await getDatabase().query<{ id: string }>(
    'SELECT id FROM remote_agent_start_receipts WHERE delivery_id = $1',
    [delivery]
  );
  return row.rows[0]?.id ?? '';
}

async function bindingOf(delivery: string): Promise<{
  status: string;
  error: string | null;
  disposition: { status: string; requestId: string } | null;
}> {
  const receipt = await getStartReceipt(await receiptIdOf(delivery));
  const binding = receipt?.bindings[0];
  if (!binding) throw new Error(`no binding recorded for ${delivery}`);
  return binding;
}

beforeEach(async () => {
  root = await realpath(await mkdtemp(join(tmpdir(), 'archon-server-resource-host-')));
  process.env.ARCHON_HOME = join(root, 'home');
  // Conversations need a configured default provider.
  await mkdir(process.env.ARCHON_HOME);
  await writeFile(join(process.env.ARCHON_HOME, 'config.yaml'), 'defaultAssistant: claude\n');
  delete process.env.DATABASE_URL;
  setPlatformPolicies(defaultPlatformPolicies);
  resetDatabase();
  await getDatabase().query(
    `INSERT INTO remote_agent_users (id, display_name) VALUES ($1, 'Trigger actor')`,
    [USER_ID]
  );
});

afterEach(async () => {
  stopWorkflowContinuationScheduler();
  await closeDatabase();
  if (originalArchonHome === undefined) delete process.env.ARCHON_HOME;
  else process.env.ARCHON_HOME = originalArchonHome;
  if (originalDatabaseUrl === undefined) delete process.env.DATABASE_URL;
  else process.env.DATABASE_URL = originalDatabaseUrl;
  await removeTempTree(root);
});

describe('server resource-start host', () => {
  test('a drain a capacity change waits on names its hosts, and reports a failed one as a failure while the next still drains', async () => {
    const sqlHost = createSqlWorkflowHost();
    expect(await createServerResourceStartHost([HOST_ID], sqlHost, new Map()).drain()).toEqual({
      hostIds: [HOST_ID],
      refusedStarts: [],
      retryingStarts: [],
      failures: [],
    });
    const broken = createServerResourceStartHost(
      [HOST_ID, 'adopted-host'],
      {
        ...sqlHost,
        deps: {
          ...sqlHost.deps,
          store: {
            ...sqlHost.deps.store,
            // A damaged receipt is collected into the pass's ResourceStartDrainError, whose own
            // message is only a count: the report gives the reason inside it, as the CLI does.
            listPendingStartBindings: async options =>
              options.hostId === HOST_ID
                ? [{ document: 'receipt-1', error: new Error('receipt receipt-1 does not parse') }]
                : sqlHost.deps.store.listPendingStartBindings(options),
          },
        },
      },
      new Map()
    );
    expect(await broken.drain()).toEqual({
      hostIds: ['adopted-host'],
      refusedStarts: [],
      retryingStarts: [],
      failures: [{ hostId: HOST_ID, error: 'receipt receipt-1 does not parse' }],
    });
  });
  test('a start refused in one pass is still reported when a second request makes the drain pass again', async () => {
    const { deliver, host } = await fixture(false);
    const launch = {
      cwd: join(root, 'project'),
      workflowName: 'gone',
      inputs: {},
      isolation: { kind: 'in-place' },
    };
    expect((await deliver('refused', 'queue', { launch })).status).toBe(200);

    const [first] = await Promise.all([host.drain(), host.requestDrain()]);
    expect(first).toMatchObject({
      hostIds: [HOST_ID],
      retryingStarts: [],
      refusedStarts: [{ receiptId: await receiptIdOf('refused'), bindingId: 'hosted' }],
      failures: [],
    });
  });

  test('a replaced server starts what it can, leaves the rest once for the installed version, and says once that it is older', async () => {
    const { deliver, engine } = await fixture(false);
    const sqlHost = createSqlWorkflowHost();
    let reasonsWritten = 0;
    const host = createServerResourceStartHost(
      [HOST_ID],
      {
        ...sqlHost,
        engine,
        deps: {
          ...sqlHost.deps,
          store: {
            ...sqlHost.deps.store,
            resetStartBindingPreparation: input => {
              reasonsWritten += 1;
              return sqlHost.deps.store.resetStartBindingPreparation(input);
            },
          },
        },
      },
      new Map()
    );
    const launch = {
      cwd: join(root, 'project'),
      workflowName: 'from-the-new-version',
      inputs: {},
      isolation: { kind: 'in-place' },
    };
    await deliver('unknown-here', 'queue', { launch, resource: 'repo:new' });
    await deliver('known-here', 'queue');
    const changed = spyOn(engineFingerprint, 'engineChangedSinceLoad').mockReturnValue(true);
    const logged = captureLogLines();
    try {
      await host.requestDrain();
      expect((await host.requestDrain()).failures).toEqual([]);
      await until(() => engine.claimed[0]);
      expect(engine.claimed).toHaveLength(1);
      expect(await bindingOf('unknown-here')).toMatchObject({
        status: 'pending',
        error: expect.stringContaining('Left pending for a process on the installed engine'),
      });
      expect(reasonsWritten).toBe(1);
      expect(
        logged.lines.filter(line => line.msg === 'resource_start.server_older_than_installed')
      ).toHaveLength(1);

      // The installed version, as a restarted server or a wake pass, knows the workflow.
      changed.mockReturnValue(false);
      await writeFile(
        join(root, 'project', '.archon', 'workflows', 'new.yaml'),
        'name: from-the-new-version\ndescription: New.\nnodes:\n  - id: one\n    bash: echo one\n'
      );
      await getDatabase().query(
        "UPDATE remote_agent_workflow_runs SET status = 'completed' WHERE id = $1",
        [engine.claimed[0]]
      );
      const started: string[] = [];
      await drainResourceStartHost({
        ...sqlHost,
        hostId: HOST_ID,
        startAdmitted: async id => {
          started.push(id);
          return null;
        },
      });
      expect(started).toHaveLength(1);
      expect(await bindingOf('unknown-here')).toMatchObject({
        error: null,
        disposition: { status: 'admitted', requestId: started[0] },
      });
    } finally {
      logged.restore();
      changed.mockRestore();
    }
  });

  test('a queued start a replaced server cannot load waits for the installed version, listed with the reason once it has room', async () => {
    const { deliver, engine, host } = await fixture(false);
    const workflows = join(root, 'project', '.archon', 'workflows');
    const newerFile = join(workflows, 'newer.yaml');
    const newerYaml = 'name: newer\ndescription: New.\nnodes:\n  - id: one\n    bash: echo one\n';
    await writeFile(newerFile, newerYaml);
    await deliver('blocker', 'queue');
    const blockerId = await admitWithoutStarting();
    const launch = {
      cwd: join(root, 'project'),
      workflowName: 'newer',
      inputs: {},
      isolation: { kind: 'in-place' },
    };
    // Prepared by a process on the installed version, both behind the blocker.
    await deliver('newer', 'queue', { launch });
    await deliver('known', 'queue');
    await host.requestDrain();
    const newer = (await bindingOf('newer')).disposition?.requestId ?? '';
    const known = (await bindingOf('known')).disposition?.requestId ?? '';
    const { store } = createSqlWorkflowHost().deps;
    const statusOf = async (id: string) => (await store.getResourceStartRequest(id))?.status;
    expect([await statusOf(newer), await statusOf(known)]).toEqual(['queued', 'queued']);
    const end = async (id: string): Promise<void> => {
      await store.claimPendingWorkflowRun(id);
      await store.completeWorkflowRun(id, { duration_ms: 1 });
    };
    await end(blockerId);

    // This process's code reads the workflow neither as the installed version froze it nor anew.
    await rm(newerFile);
    const realLoad = runSource.resolveContinuationWorkflow;
    const load = spyOn(runSource, 'resolveContinuationWorkflow').mockImplementation(
      async (deps, run, cwd) => {
        if (run.workflow_name === 'newer') throw new Error('unknown field');
        return realLoad(deps, run, cwd);
      }
    );
    const changed = spyOn(engineFingerprint, 'engineChangedSinceLoad').mockReturnValue(true);
    try {
      await host.requestDrain();
      await until(() => engine.claimed[0]);
      // The start behind it took the room, so it waits for its resource, as any queued start.
      await host.requestDrain();
      expect(await statusOf(newer)).toBe('queued');
      expect(await drainFailedItems(store, await store.listFailedHostDrains(), [])).toEqual([]);

      await end(known);
      await host.requestDrain();
      const reason = expect.stringMatching(
        /Restart `archon serve`.* What failed: workflow 'newer' is not in this project$/
      );
      expect((await startNamed(store, newer))?.start).toMatchObject({
        status: 'pending',
        problem: reason,
      });
      // Later passes neither fail nor try it again.
      expect((await host.requestDrain()).failures).toEqual([]);
      expect(await drainFailedItems(store, await store.listFailedHostDrains(), [])).toMatchObject([
        { starts: [{ startId: newer, reason }] },
      ]);
      expect(load.mock.calls.filter(([, run]) => run.id === newer)).toHaveLength(1);
      expect(engine.claimed).toEqual([known]);
      expect(await getWorkflowRun(newer)).toBeNull();
    } finally {
      load.mockRestore();
      changed.mockRestore();
    }
    // The installed version, as a restarted server or a wake pass.
    await writeFile(newerFile, newerYaml);
    await host.requestDrain();
    await until(() => engine.claimed[1]);
    expect(engine.claimed).toEqual([known, newer]);
    expect(await drainFailedItems(store, await store.listFailedHostDrains(), [])).toEqual([]);
  });

  test('a version-1 queued launch delivers output and metadata to its real conversation', async () => {
    const { deliver } = await fixture(false);
    expect((await deliver('blocker', 'queue')).status).toBe(200);
    const blockerId = await admitWithoutStarting();
    const sqlHost = createSqlWorkflowHost();
    const blocker = await sqlHost.deps.store.getResourceStartRequest(blockerId);
    if (!blocker) throw new Error('Missing blocker');
    const conversation = await getOrCreateConversation('cli', 'legacy-thread');
    const id = randomUUID();
    const launch = {
      ...blocker.launch,
      run: {
        ...blocker.launch.run,
        id,
        origin: { conversationId: conversation.id, userId: USER_ID },
      },
    };
    expect(
      (
        await sqlHost.deps.store.admitResourceStart({
          resource: blocker.resource,
          capacity: 1,
          hostId: HOST_ID,
          overlap: 'queue',
          launch,
        })
      ).status
    ).toBe('queued');
    const { origin: _origin, ...run } = launch.run;
    await getDatabase().query(
      'UPDATE remote_agent_resource_start_requests SET launch = $1 WHERE id = $2',
      [
        JSON.stringify({
          version: 1,
          run: { ...run, conversation_id: conversation.id, user_id: USER_ID },
          execution: launch.execution,
        }),
        id,
      ]
    );
    await sqlHost.deps.store.claimPendingWorkflowRun(blockerId);
    await sqlHost.deps.store.completeWorkflowRun(blockerId, { duration_ms: 1 });
    const engine = recordingEngine();
    let delivered = false;
    const host = createServerResourceStartHost(
      [HOST_ID],
      {
        ...sqlHost,
        engine: {
          ...engine,
          async submit(input) {
            const result = await engine.submit(input);
            expect(input.origin).toEqual({ conversationId: conversation.id, userId: USER_ID });
            await input.platform.sendMessage(input.conversationId, 'Legacy output', {
              category: 'workflow_status',
              segment: 'new',
            });
            delivered = true;
            return result;
          },
        },
      },
      new Map()
    );
    await host.requestDrain();
    await until(() => (delivered ? true : undefined));
    expect(engine.claimed).toEqual([id]);
    // The start's announcement, then the run's own output.
    const messages = await listMessages(conversation.id);
    expect(messages.map(message => message.content)).toEqual([
      expect.stringContaining(id),
      'Legacy output',
    ]);
    expect(messages[1]).toMatchObject({ conversation_id: conversation.id, role: 'assistant' });
    expect(JSON.parse(messages[1].metadata)).toEqual({ category: 'workflow_status' });
  });

  test('a webhook receipt is prepared, admitted and started through the engine port', async () => {
    const { deliver, engine } = await fixture();
    expect((await deliver('first', 'queue')).status).toBe(200);

    // Nothing but the route's post-commit hook drains this host.
    const submitted = await until(() => engine.submitted[0]);
    const binding = await bindingOf('first');
    expect(binding.disposition).toMatchObject({ status: 'admitted' });
    const runId = binding.disposition?.requestId;
    expect(submitted.options?.preCreatedRun?.id).toBe(runId);
    expect(submitted.options?.preCreatedRun?.status).toBe('pending');
    const run = submitted.options?.preCreatedRun;
    expect(run?.conversation_id).toBeNull();
    expect(run?.origin).toEqual({ userId: USER_ID });
    // A start that names no conversation runs headless under its correlation id.
    expect(submitted.platform).toBeInstanceOf(HeadlessPlatform);
    expect(submitted.conversationId).toBe(`trigger-${runId ?? ''}`);
    expect(submitted.workflow.name).toBe('hosted');
    // Provenance is data on the run, not prose in the user message.
    expect(submitted.userMessage).toBe('');
    expect(submitted.options?.preCreatedRun?.metadata[RESOURCE_START_METADATA_KEY]).toEqual({
      receiptId: await receiptIdOf('first'),
      bindingId: 'hosted',
    });
    await until(() => (engine.claimed.includes(runId ?? '') ? true : undefined));
  });

  test('a delivery whose binding names an item starts a run listed on that item', async () => {
    const { deliver, engine } = await fixture();
    expect((await deliver('opened', 'queue', { itemKey: 'issue-7' })).status).toBe(200);
    const run = (await until(() => engine.submitted[0])).options?.preCreatedRun;
    if (!run) throw new Error('Expected a pre-created run');
    const item = await getItem(run.item_id ?? '');
    expect(item?.key).toBe('issue-7');
    const listed = await getItemRuns(item?.projectKey ?? '', 'issue-7');
    expect(listed?.runs.map(row => ('id' in row ? row.id : row))).toEqual([run.id]);
    await until(() => engine.claimed[0]);
  });

  test.each(['folder', 'repo'] as const)(
    'a nested repository belongs to itself under a registered parent %s',
    async parentKind => {
      if (parentKind === 'repo') {
        expect(await Bun.spawn(['git', 'init', '-q'], { cwd: root }).exited).toBe(0);
      }
      const parent = await (parentKind === 'repo'
        ? registerRepository(root)
        : registerFolder(root));
      const { deliver, engine, host } = await fixture(false);
      expect((await deliver('nested', 'queue')).status).toBe(200);
      await host.requestDrain();
      await until(() => engine.claimed[0]);
      const child = await findCodebaseByDefaultCwd(join(root, 'project'));
      expect(child).not.toBeNull();
      expect(child?.id).not.toBe(parent.codebaseId);
      expect(engine.submitted[0]?.options?.preCreatedRun?.codebase_id).toBe(child?.id);
    }
  );

  test('reuses an existing nested repository registration', async () => {
    const parent = await registerFolder(root);
    const { deliver, engine, host } = await fixture(false);
    const child = await registerRepository(join(root, 'project'));
    expect((await deliver('registered-child', 'queue')).status).toBe(200);
    await host.requestDrain();
    await until(() => engine.claimed[0]);
    expect(child.codebaseId).not.toBe(parent.codebaseId);
    expect(engine.submitted[0]?.options?.preCreatedRun?.codebase_id).toBe(child.codebaseId);
  });

  test('a folder descendant inside Git prepares and starts in place', async () => {
    expect(await Bun.spawn(['git', 'init', '-q', root]).exited).toBe(0);
    const project = join(root, 'project');
    const descendant = join(project, 'deep');
    await mkdir(descendant, { recursive: true });
    const folder = await registerFolder(project);
    const before = execFileSync('git', ['worktree', 'list', '--porcelain'], {
      cwd: root,
      encoding: 'utf8',
    });
    const { deliver, engine, host } = await fixture(false, { kind: 'default' }, false, descendant);
    expect((await deliver('folder-in-git', 'queue')).status).toBe(200);
    await host.requestDrain();
    await until(() => engine.claimed[0]);
    const binding = await bindingOf('folder-in-git');
    const request = await createSqlWorkflowHost().deps.store.getResourceStartRequest(
      binding.disposition?.requestId ?? ''
    );
    expect(request?.launch).toMatchObject({
      run: { codebase_id: folder.codebaseId, working_path: await realpath(descendant) },
      execution: { cwd: await realpath(descendant), isolation: { kind: 'in-place' } },
    });
    expect(engine.submitted[0]?.cwd).toBe(await realpath(descendant));
    expect(engine.submitted[0]?.options?.codebaseId).toBe(folder.codebaseId);
    expect(engine.submitted[0]?.options?.ownedWorktree).toBeUndefined();
    expect(
      (await getDatabase().query('SELECT id FROM remote_agent_isolation_environments')).rows
    ).toEqual([]);
    expect(
      execFileSync('git', ['worktree', 'list', '--porcelain'], { cwd: root, encoding: 'utf8' })
    ).toBe(before);
  });

  test('retains parent folder resolution outside Git', async () => {
    const parent = await registerFolder(root);
    const { deliver, engine, host } = await fixture(false, { kind: 'in-place' }, false);
    expect((await deliver('folder-child', 'queue')).status).toBe(200);
    await host.requestDrain();
    await until(() => engine.claimed[0]);
    expect(engine.submitted[0]?.options?.preCreatedRun?.codebase_id).toBe(parent.codebaseId);
  });

  test('a failed worktree setup is recorded and fails the run before engine submission', async () => {
    const { deliver, engine } = await fixture(false, { kind: 'worktree' });
    await writeProjectConfig(
      'worktree:\n  postCreate:\n    - echo setup-evidence; echo valuable > installer-output; exit 7\n'
    );
    expect((await deliver('setup', 'queue')).status).toBe(200);
    const workflowHost = { ...createSqlWorkflowHost(), engine };
    const runId = await admitWithoutStarting();
    const start = (): ReturnType<typeof startAdmittedResourceStart> =>
      startAdmittedResourceStart({
        host: workflowHost,
        hostId: HOST_ID,
        requestId: runId,
        createDelivery: async (run, conversationId) => ({
          platform: new HeadlessPlatform(),
          conversationId,
          run,
        }),
      });
    await expect(start()).rejects.toThrow('exit code 7');
    expect(engine.submitted).toHaveLength(0);
    expect((await getWorkflowRun(runId))?.status).toBe('failed');
    const events = await listWorkflowEvents(runId);
    const setup = events.filter(event => event.event_type.startsWith('worktree_setup_'));
    expect(setup.map(event => event.event_type)).toEqual([
      'worktree_setup_started',
      'worktree_setup_failed',
    ]);
    expect(setup[1]?.data).toMatchObject({ exitCode: 7 });
    expect(setup[1]?.data?.stdoutTail).toContain('setup-evidence');
    const run = await getWorkflowRun(runId);
    if (!run) throw new Error('Expected setup audit owner');
    const { logDir } = await resolveProjectPaths(
      workflowHost.deps,
      join(root, 'project'),
      runId,
      run.codebase_id ?? undefined
    );
    const transcript: unknown[] = (await readFile(join(logDir, `${runId}.jsonl`), 'utf8'))
      .trim()
      .split('\n')
      .map((line: string) => JSON.parse(line));
    expect(transcript).toMatchObject([
      { type: 'worktree_setup_started', workflow_id: runId, setup: setup[0]?.data },
      { type: 'exec_output', stdout_tail: 'setup-evidence', exit_code: 7 },
      { type: 'worktree_setup_failed', workflow_id: runId, setup: setup[1]?.data },
    ]);
    await expect(start()).rejects.toThrow('is failed, not pending');
    expect(engine.submitted).toHaveLength(0);
  }, 30000);

  test("a project's default branch is the worktree base and the engine's base branch", async () => {
    const { deliver, engine, host } = await fixture(false, { kind: 'worktree' });
    const project = join(root, 'project');
    const git = (...argv: string[]): string =>
      execFileSync('git', ['-C', project, ...argv], { encoding: 'utf8' }).trim();
    git('checkout', '-qb', 'release');
    git('-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '--allow-empty', '-qm', 'release');
    git('push', '-q', 'origin', 'release');
    git('checkout', '-q', 'main');
    const registered = await registerRepository(project);
    await updateCodebase(
      { id: registered.codebaseId, name: registered.name },
      { default_branch: 'release' }
    );
    expect((await deliver('branch', 'queue')).status).toBe(200);
    await host.requestDrain();
    const submitted = await until(() => engine.submitted[0]);
    expect(submitted.options?.baseBranch).toBe('release');
    expect(submitted.cwd).not.toBe(project);
    expect(
      execFileSync('git', ['-C', submitted.cwd, 'rev-parse', 'HEAD'], { encoding: 'utf8' }).trim()
    ).toBe(git('rev-parse', 'origin/release'));
  }, 30000);

  // A workflow that declares nothing about its checkout is guarded as one that mutates it.
  test('scheduler drains a guarded trigger after a manual holder ends', async () => {
    const { deliver, engine, host } = await fixture(false, { kind: 'in-place' }, false);
    const workflowHost = createSqlWorkflowHost();
    const project = await realpath(join(root, 'project'));
    const codebase = await registerFolder(project);
    const manual = await workflowHost.deps.store.createWorkflowRun({
      workflow_name: 'manual',
      codebase_id: codebase.codebaseId,
      user_message: '',
    });
    await workflowHost.deps.store.claimPendingWorkflowRun(manual.id, project);
    expect((await deliver('foreign', 'queue')).status).toBe(200);
    await host.requestDrain();
    const queued = await bindingOf('foreign');
    expect(queued.disposition).toMatchObject({
      status: 'queued',
      blocker: { kind: 'run', id: manual.id },
    });
    const request = await workflowHost.deps.store.getResourceStartRequest(
      queued.disposition!.requestId
    );
    expect(request?.launch.run.metadata.admission_checkout_guard).toBe(true);
    expect(engine.submitted).toHaveLength(0);
    const nativeSetInterval = globalThis.setInterval;
    let tick = (): void => {
      throw new Error('scheduler did not register its tick');
    };
    const timer = spyOn(globalThis, 'setInterval').mockImplementation((callback: () => void) => {
      tick = callback;
      return nativeSetInterval(callback, 60_000);
    });
    try {
      startWorkflowContinuationScheduler({
        wake: { host: workflowHost },
        onTick: () => void host.requestDrain(),
      });
      await host.requestDrain();
      expect(engine.submitted).toHaveLength(0);
      expect(await workflowHost.deps.store.getResourceStartRequest(manual.id)).toBeNull();
      await workflowHost.deps.store.completeWorkflowRun(manual.id, { duration_ms: 1 });
      tick();
      await until(() => (engine.claimed.includes(request!.id) ? true : undefined));
      expect((await bindingOf('foreign')).disposition).toMatchObject({ status: 'admitted' });
    } finally {
      stopWorkflowContinuationScheduler();
      timer.mockRestore();
    }
  });
  test('scheduler starts a delivery on an item held until another landed, once, with nobody acting', async () => {
    const { deliver, engine, host } = await fixture(false, { kind: 'in-place' }, false);
    const workflowHost = createSqlWorkflowHost();
    const { store } = workflowHost.deps;
    const { codebaseId } = await registerFolder(await realpath(join(root, 'project')));
    const site = await workflowHost.records.codebases.getCodebase(codebaseId);
    if (site === null) throw new Error('Expected the project registered');
    const { key: projectKey } = projectRefForCodebase(site);
    await store.recordItemTitle({ projectKey, key: 'issue-8', title: 'Awaited' });
    await store.setCondition({
      target: { scope: 'item', projectKey, key: 'issue-7' },
      until: { kind: 'item_landed', key: 'issue-8' },
      setBy: 'stage',
      reason: null,
    });
    expect((await deliver('waits', 'queue', { itemKey: 'issue-7' })).status).toBe(200);
    let tick = (): void => {
      throw new Error('scheduler did not register its tick');
    };
    const nativeSetInterval = globalThis.setInterval;
    const timer = spyOn(globalThis, 'setInterval').mockImplementation((callback: () => void) => {
      tick = callback;
      return nativeSetInterval(callback, 60_000);
    });
    try {
      startWorkflowContinuationScheduler({
        wake: { host: workflowHost },
        onTick: () => void host.requestDrain(),
      });
      tick();
      await host.requestDrain();
      expect((await bindingOf('waits')).status).toBe('pending');

      const landing = {
        projectKey,
        key: 'issue-8',
        change: 'https://example.com/pull/8',
        commit: null,
        at: new Date().toISOString(),
        via: 'cli',
        fromRun: null,
      } as const;
      await store.recordItemMerge(landing);
      await store.recordItemMerge(landing);
      tick();
      await until(() => engine.claimed[0]);
      tick();
      await host.requestDrain();
      expect(engine.submitted).toHaveLength(1);
      expect((await store.listHolds()).holds).toEqual([]);
    } finally {
      stopWorkflowContinuationScheduler();
      timer.mockRestore();
    }
  });
  test('scheduler starts a webhook delivery held until a pull request merges, once, with nobody acting', async () => {
    const { deliver, engine, host } = await fixture(false, { kind: 'in-place' }, false);
    const workflowHost = createSqlWorkflowHost();
    const { store } = workflowHost.deps;
    const { codebaseId } = await registerFolder(await realpath(join(root, 'project')));
    const site = await workflowHost.records.codebases.getCodebase(codebaseId);
    if (site === null) throw new Error('Expected the project registered');
    const { key: projectKey } = projectRefForCodebase(site);
    const pullRequest = 'https://forge.test/acme/app/pull/8';
    await store.setCondition({
      target: { scope: 'item', projectKey, key: 'issue-7' },
      until: {
        kind: 'pull_request_merged',
        pullRequest,
        answer: { state: 'open', url: pullRequest },
      },
      setBy: 'stage',
      reason: null,
    });
    expect((await deliver('waits-pr', 'queue', { itemKey: 'issue-7' })).status).toBe(200);
    let answer: PullRequestAnswer = { state: 'open', url: pullRequest };
    const readAs: string[] = [];
    const reads = {
      store,
      openReads: () => async (_url: string, codebase: string) => {
        readAs.push(codebase);
        return answer;
      },
    };
    let minutes = 0;
    const read = async () => {
      minutes += 2;
      const at = new Date(Date.now() + minutes * 60_000);
      if ((await readAwaitedPullRequests(reads, () => at)).merged) void host.requestDrain();
    };
    let tick = (): void => {
      throw new Error('scheduler did not register its tick');
    };
    const nativeSetInterval = globalThis.setInterval;
    const timer = spyOn(globalThis, 'setInterval').mockImplementation((callback: () => void) => {
      tick = callback;
      return nativeSetInterval(callback, 60_000);
    });
    try {
      startWorkflowContinuationScheduler({
        wake: { host: workflowHost },
        onTick: () => void read(),
      });
      await until(() => readAs[0]);
      await host.requestDrain();
      expect((await bindingOf('waits-pr')).status).toBe('pending');
      expect(readAs).toEqual([codebaseId]);

      answer = {
        state: 'merged',
        url: pullRequest,
        merge: {
          change: pullRequest,
          commit: '0'.repeat(40),
          at: new Date().toISOString(),
          branch: 'main',
        },
      };
      tick();
      await until(() => engine.claimed[0]);
      tick();
      await host.requestDrain();
      expect(engine.submitted).toHaveLength(1);
      expect((await store.listHolds()).holds).toEqual([]);
      // Nothing waits for it any more, so the forge is not asked again.
      expect(readAs).toHaveLength(2);
    } finally {
      stopWorkflowContinuationScheduler();
      timer.mockRestore();
    }
  });
  test('queued read-only declaration remains authoritative after workflow edits beside a foreign holder', async () => {
    const { deliver, engine, host } = await fixture(
      false,
      { kind: 'in-place' },
      false,
      undefined,
      false
    );
    const workflowHost = createSqlWorkflowHost();
    const project = await realpath(join(root, 'project'));
    const codebase = await registerFolder(project);
    const manual = await workflowHost.deps.store.createWorkflowRun({
      workflow_name: 'manual',
      codebase_id: codebase.codebaseId,
      user_message: '',
    });
    await workflowHost.deps.store.claimPendingWorkflowRun(manual.id, project);
    await deliver('first-readonly', 'queue');
    await host.requestDrain();
    await until(() => (engine.claimed.length === 1 ? true : undefined));
    await deliver('queued-readonly', 'queue');
    await host.requestDrain();
    const queued = await bindingOf('queued-readonly');
    expect(queued.disposition?.status).toBe('queued');
    const request = await workflowHost.deps.store.getResourceStartRequest(
      queued.disposition!.requestId
    );
    expect(request?.launch.run.metadata.admission_checkout_guard).toBe(false);
    await writeFile(
      join(project, '.archon/workflows/hosted.yaml'),
      'name: hosted\ndescription: Now mutates.\nmutates_checkout: true\nnodes:\n  - id: one\n    bash: echo changed\n'
    );
    await workflowHost.deps.store.completeWorkflowRun(engine.claimed[0]!, { duration_ms: 1 });
    await host.requestDrain();
    await until(() => (engine.claimed.length === 2 ? true : undefined));
    expect(engine.submitted[1]?.options?.preCreatedRun?.metadata.admission_checkout_guard).toBe(
      false
    );
    expect((await workflowHost.deps.store.getWorkflowRun(manual.id))?.status).toBe('running');
  });

  test('a queued receipt retains its prepared AI policy when config changes before admission', async () => {
    const { deliver, engine, host } = await fixture();
    await writeProjectConfig('assistant: codex\nassistants:\n  codex:\n    model: launch-model\n');
    expect((await deliver('first', 'queue')).status).toBe(200);
    const firstRun = (await until(() => engine.submitted[0])).options?.preCreatedRun?.id;
    await until(() => (engine.claimed.length === 1 ? true : undefined));

    expect((await deliver('second', 'queue')).status).toBe(200);
    const queued = await until(async () => {
      const binding = await bindingOf('second');
      return binding.status === 'complete' ? binding : undefined;
    });
    expect(queued.disposition).toMatchObject({
      status: 'queued',
      blocker: { kind: 'run', id: firstRun },
    });
    await host.requestDrain();
    expect(engine.submitted).toHaveLength(1);
    await writeProjectConfig(
      'assistant: claude\nassistants:\n  codex:\n    model: changed-model\n'
    );

    await getDatabase().query(
      "UPDATE remote_agent_workflow_runs SET status = 'completed' WHERE id = $1",
      [firstRun]
    );
    // The scheduler's first tick runs immediately; no receipt or CLI drain happens here.
    startWorkflowContinuationScheduler({
      wake: { host: createSqlWorkflowHost() },
      onTick: () => void host.requestDrain(),
    });
    const second = await until(() => engine.submitted[1]);
    expect(second.options?.preCreatedRun?.id).toBe(queued.disposition?.requestId);
    expect(second.options?.preparedAiConfiguration?.config.assistant).toBe('codex');
    expect(second.options?.preparedAiConfiguration?.config.assistants.codex.model).toBe(
      'launch-model'
    );
    expect(second.options?.preCreatedRun?.metadata.ai_configuration).toEqual(
      second.options?.preparedAiConfiguration?.aiConfigurationSnapshot
    );
    expect((await bindingOf('second')).disposition).toMatchObject({ status: 'admitted' });
  });

  test('a binding whose workflow source lacks the workflow starts nothing, though a global one has the name', async () => {
    const { deliver, engine } = await fixture(false);
    const project = join(root, 'project');
    const source = join(root, 'source');
    await mkdir(join(source, '.archon', 'workflows'), { recursive: true });
    await mkdir(join(root, 'home', 'workflows'));
    await writeFile(
      join(root, 'home', 'workflows', 'hosted.yaml'),
      'name: hosted\ndescription: Global copy.\nnodes:\n  - id: one\n    bash: echo global\n'
    );
    const launch = {
      cwd: project,
      discoveryCwd: source,
      workflowName: 'hosted',
      inputs: {},
      isolation: { kind: 'in-place' },
    };
    expect((await deliver('sourced', 'queue', { launch })).status).toBe(200);

    const drained = drainResourceStartHost({
      ...createSqlWorkflowHost(),
      hostId: HOST_ID,
      startAdmitted: async () => {
        throw new Error('a refused binding is never admitted');
      },
    });
    await expect(drained).rejects.toThrow(ResourceStartDrainError);
    const failure = await drained.catch((error: ResourceStartDrainError) => error.failures[0]);
    expect(String(failure?.error)).toContain(join(source, '.archon', 'workflows'));
    expect((await bindingOf('sourced')).status).toBe('rejected');
    const counts = await getDatabase().query<{ runs: number; requests: number; holders: number }>(
      `SELECT (SELECT COUNT(*) FROM remote_agent_workflow_runs) AS runs,
              (SELECT COUNT(*) FROM remote_agent_resource_start_requests) AS requests,
              (SELECT COUNT(*) FROM remote_agent_resource_slot_holders) AS holders`
    );
    expect(counts.rows[0]).toEqual({ runs: 0, requests: 0, holders: 0 });
    expect(engine.submitted).toHaveLength(0);
  });

  test('a dead chosen credential fails before worktree creation and releases the resource slot on the next drain', async () => {
    const { deliver, engine } = await fixture(false, { kind: 'worktree' });
    const project = join(root, 'project');
    await writeFile(
      join(project, '.archon', 'workflows', 'hosted.yaml'),
      'name: hosted\ndescription: AI start\nnodes:\n  - id: one\n    provider: claude\n    prompt: do work\n'
    );
    await saveCredential({
      vendor: 'anthropic',
      name: 'work',
      kind: 'api_key',
      apiKey: 'planted-secret',
    });
    await setDefault({ vendor: 'anthropic', projectKey: null, name: 'work', setBy: USER_ID });
    await getDatabase().query(
      "UPDATE remote_agent_credentials SET api_key_encrypted = 'unreadable' WHERE vendor = 'anthropic' AND name = 'work'"
    );
    const before = (
      await execFileAsync('git', ['worktree', 'list', '--porcelain'], { cwd: project })
    ).stdout;
    expect((await deliver('dead', 'queue')).status).toBe(200);
    const admitted: string[] = [];
    await drainResourceStartHost({
      ...createSqlWorkflowHost(),
      hostId: HOST_ID,
      startAdmitted: async id => {
        admitted.push(id);
        return null;
      },
    });
    const result = await startAdmittedResourceStart({
      requestId: admitted[0],
      hostId: HOST_ID,
      host: { ...createSqlWorkflowHost(), engine },
      createDelivery: async (run, conversationId) => ({
        platform: new HeadlessPlatform(),
        conversationId,
        run,
      }),
    });
    expect(result.success).toBe(false);
    if (result.success) throw new Error('Expected credential refusal');
    expect(result.error).toContain('Credential preflight failed');
    expect(result.error).not.toContain('planted-secret');
    expect((await getWorkflowRun(admitted[0]))?.status).toBe('failed');
    await expectRefusalShown(admitted[0], result.error);
    expect(engine.submitted).toHaveLength(0);
    expect(
      (await execFileAsync('git', ['worktree', 'list', '--porcelain'], { cwd: project })).stdout
    ).toBe(before);
    expect((await deliver('next', 'queue')).status).toBe(200);
    await drainResourceStartHost({
      ...createSqlWorkflowHost(),
      hostId: HOST_ID,
      startAdmitted: async id => {
        admitted.push(id);
        return null;
      },
    });
    expect(admitted).toHaveLength(2);
  });

  test('an effort the model does not offer fails the start, and attention says the refusal', async () => {
    const { deliver, engine } = await fixture(false);
    await writeFile(
      join(root, 'project', '.archon', 'workflows', 'hosted.yaml'),
      'name: hosted\ndescription: AI start\nnodes:\n  - id: one\n    provider: claude\n    model: opus\n    effort: max\n    prompt: do work\n'
    );
    await saveCredential({
      vendor: 'anthropic',
      name: 'work',
      kind: 'api_key',
      apiKey: 'planted-secret',
    });
    await setDefault({ vendor: 'anthropic', projectKey: null, name: 'work', setBy: USER_ID });
    expect((await deliver('effort', 'queue')).status).toBe(200);
    const requestId = await admitWithoutStarting();
    const sqlHost = createSqlWorkflowHost();
    const result = await startAdmittedResourceStart({
      requestId,
      hostId: HOST_ID,
      host: {
        ...sqlHost,
        engine,
        deps: {
          ...sqlHost.deps,
          listRunModels: async () => ({
            state: 'models',
            models: [{ id: 'opus', label: 'Opus', reasoningLevels: ['low', 'high'] }],
          }),
        },
      },
      createDelivery: async (run, conversationId) => ({
        platform: new HeadlessPlatform(),
        conversationId,
        run,
      }),
    });
    if (result.success) throw new Error('Expected effort refusal');
    expect(result.error).toContain("effort 'max'");
    expect(engine.submitted).toHaveLength(0);
    await expectRefusalShown(requestId, result.error);
  });

  test('switching the default reaches a run paused on the old credential and a start it holds, on the running server', async () => {
    const savedToken = process.env.CLAUDE_CODE_OAUTH_TOKEN;
    // What the server loaded at boot; no start may spend it once credentials are stored.
    process.env.CLAUDE_CODE_OAUTH_TOKEN = 'boot-env-token';
    try {
      const { deliver, engine, host } = await fixture(false, { kind: 'worktree' });
      await writeFile(
        join(root, 'project', '.archon', 'workflows', 'hosted.yaml'),
        'name: hosted\ndescription: AI start\nnodes:\n  - id: one\n    provider: claude\n    prompt: do work\n'
      );
      for (const name of ['work', 'personal'])
        await saveCredential({ vendor: 'anthropic', name, kind: 'api_key', apiKey: `${name}-key` });
      await setDefault({ vendor: 'anthropic', projectKey: null, name: 'work', setBy: USER_ID });
      const workflowHost = { ...createSqlWorkflowHost(), engine };
      const { store } = workflowHost.deps;

      // A run starts on `work`, and its node hits `work`'s usage limit.
      expect((await deliver('limited', 'queue')).status).toBe(200);
      await host.requestDrain();
      const limited = await until(() => engine.claimed[0]);
      // The recording engine runs nothing, so it records no checkout; the real one does.
      await getDatabase().query(
        'UPDATE remote_agent_workflow_runs SET working_path = $1 WHERE id = $2',
        [await realpath(join(root, 'project')), limited]
      );
      await store.persistWorkflowEvent({
        workflow_run_id: limited,
        event_type: 'node_failed',
        step_name: 'one',
        data: {
          provider: 'claude',
          binding: {
            provider: 'claude',
            credential: { vendor: 'anthropic', source: 'archon', name: 'work' },
          },
          error: 'usage limit',
        },
      });
      const wait: Extract<WorkflowWaitContext, { kind: 'quota' }> = {
        owner: 'node',
        nodeId: 'one',
        kind: 'quota',
        pauseId: 'limit',
        waitingSince: new Date().toISOString(),
        resumeAt: new Date(Date.now() + 3_600_000).toISOString(),
      };
      await store.pauseWorkflowRunForWait(limited, wait, { kind: 'started', stepName: 'one' });
      expect(await store.releasePausedRunSlot(limited, deadlineWaitCursor(wait))).toEqual({
        released: true,
      });

      // A start that would spend `work` is held by its limit, and the paused run is not due.
      expect((await deliver('held', 'queue')).status).toBe(200);
      await host.requestDrain();
      const held = await bindingOf('held');
      expect(held.disposition).toMatchObject({
        status: 'queued',
        blocker: { kind: 'run', id: limited },
      });
      expect((await store.listDueWorkflowContinuations(new Date())).map(run => run.id)).toEqual([]);
      // Its attention names the credential that ran out and the operation that switches it.
      expect(await usageLimitedStartItems(store)).toMatchObject([
        {
          kind: 'usage_limited_start',
          provider: 'claude',
          credential: { vendor: 'anthropic', source: 'archon', name: 'work' },
          switchWith: { operation: 'credentialUse', vendor: 'anthropic' },
          heldBy: limited,
        },
      ]);

      // The operator switches the install's default, through the operation every surface runs.
      const switched = await invokeOperation(
        operatorOperations.credentialUse,
        {
          credentials: { store: namedCredentials, codebases: workflowHost.records.codebases },
          userOf: async () => null,
        },
        { vendor: 'anthropic', name: 'personal' },
        { kind: 'operator' },
        'test'
      );
      expect(switched).toMatchObject({ ok: true, result: { previous: 'work' } });
      // The server's own selection port reads the switch; it kept nothing from boot.
      const codebaseId = (await store.getWorkflowRun(limited))?.codebase_id ?? undefined;
      expect(await workflowHost.deps.selectRunCredential?.(codebaseId, 'anthropic')).toMatchObject({
        state: 'stored',
        name: 'personal',
      });

      // The continuation scheduler's next pass resumes the paused run before its reset.
      const nativeSetInterval = globalThis.setInterval;
      const timer = spyOn(globalThis, 'setInterval').mockImplementation((callback: () => void) =>
        nativeSetInterval(callback, 60_000)
      );
      try {
        startWorkflowContinuationScheduler({ wake: { host: workflowHost } });
        await until(() => (engine.resumed.includes(limited) ? true : undefined));
      } finally {
        stopWorkflowContinuationScheduler();
        timer.mockRestore();
      }

      // The next drain admits the start the limit held.
      await host.requestDrain();
      await until(() => (engine.claimed.includes(held.disposition!.requestId) ? true : undefined));
    } finally {
      if (savedToken === undefined) delete process.env.CLAUDE_CODE_OAUTH_TOKEN;
      else process.env.CLAUDE_CODE_OAUTH_TOKEN = savedToken;
    }
  }, 30000);

  test('two starters of one admitted request execute it once', async () => {
    const { deliver, engine } = await fixture(false);
    expect((await deliver('first', 'queue')).status).toBe(200);
    // Admit without starting, so both starters race for the same pending run.
    const admitted: string[] = [];
    await drainResourceStartHost({
      ...createSqlWorkflowHost(),
      hostId: HOST_ID,
      startAdmitted: async requestId => {
        admitted.push(requestId);
        return null;
      },
    });
    const [requestId] = admitted;
    if (!requestId) throw new Error('nothing was admitted');
    const start = (): ReturnType<typeof startAdmittedResourceStart> =>
      startAdmittedResourceStart({
        requestId,
        hostId: HOST_ID,
        host: { ...createSqlWorkflowHost(), engine },
        createDelivery: async (run, conversationId) => ({
          platform: new HeadlessPlatform(),
          conversationId,
          run,
        }),
      });

    await Promise.allSettled([start(), start()]);
    expect(engine.claimed).toEqual([requestId]);
  });

  test('the resource-start signal guard keeps its admitted execution claim', async () => {
    const { deliver, engine } = await fixture(false);
    expect((await deliver('guard', 'queue')).status).toBe(200);
    const requestId = await admitWithoutStarting();
    let getExecutionClaim: () => string | null | undefined = () => {
      throw new Error('guard not installed');
    };
    let released = false;
    const submit = engine.submit.bind(engine);
    engine.submit = async input => {
      expect(getExecutionClaim()).toBeUndefined();
      input.options?.onExecutionClaimed?.('original-claim');
      expect(getExecutionClaim()).toBe('original-claim');
      const result = await submit(input);
      await pauseWorkflowRunForWait(
        requestId,
        {
          owner: 'node',
          nodeId: 'review',
          kind: 'attention',
          pauseId: 'review-1',
          waitingSince: new Date().toISOString(),
          message: 'Review?',
        },
        { kind: 'started', stepName: 'review' }
      );
      await resumeWorkflowRun(requestId);
      expect(getExecutionClaim()).toBe('original-claim');
      return result;
    };
    await startAdmittedResourceStart({
      requestId,
      hostId: HOST_ID,
      host: { ...createSqlWorkflowHost(), engine },
      createDelivery: async (run, conversationId) => ({
        platform: new HeadlessPlatform(),
        conversationId,
        run,
      }),
      guardOwnedRun: owned => {
        getExecutionClaim = owned.getExecutionClaim;
        return () => {
          released = true;
        };
      },
    });
    expect(released).toBe(true);
  });

  // Ambiguous remotes added after admission make worktree creation itself fail.
  test('an isolation failure fails the run and frees the next drain', async () => {
    const { deliver, engine } = await fixture(false, { kind: 'worktree' });
    expect((await deliver('first', 'queue')).status).toBe(200);
    const requestId = await admitWithoutStarting();
    const before = await getWorkflowRun(requestId);
    const receipt = await getStartReceipt(await receiptIdOf('first'));
    expect((await deliver('second', 'queue')).status).toBe(200);
    await drainResourceStartHost({
      ...createSqlWorkflowHost(),
      hostId: HOST_ID,
      startAdmitted: async () => {
        throw new Error('Queued start must not execute');
      },
    });
    expect((await bindingOf('second')).disposition?.status).toBe('queued');
    for (const argv of [
      ['remote', 'rename', 'origin', 'jan'],
      ['remote', 'add', 'feb', join(root, 'origin.git')],
    ])
      await execFileAsync('git', argv, { cwd: join(root, 'project') });
    const host = { ...createSqlWorkflowHost(), engine };
    let diagnostic = '';
    try {
      await startAdmittedResourceStart({
        requestId,
        hostId: HOST_ID,
        host,
        createDelivery: async (run, conversationId) => ({
          platform: new HeadlessPlatform(),
          conversationId,
          run,
        }),
      });
      throw new Error('Expected isolation failure');
    } catch (error) {
      diagnostic = (error as Error).message;
    }
    expect(engine.submitted).toHaveLength(0);
    expect(await getWorkflowRun(requestId)).toMatchObject({
      status: 'failed',
      metadata: {
        error: diagnostic,
        resource_start: before?.metadata.resource_start,
      },
    });
    // Exactly: no preflight refused it, so attention keeps its error masked.
    expect((await getWorkflowRun(requestId))?.metadata.stop_reason).toEqual({
      reason: 'launch_failed',
    });
    expect(await getStartReceipt(await receiptIdOf('first'))).toEqual(receipt);
    const events = await listWorkflowEvents(requestId);
    expect(events.filter(event => event.event_type === 'node_started')).toEqual([]);
    expect(events.filter(event => event.event_type === 'workflow_failed')).toHaveLength(1);
    await admitWithoutStarting();
    expect((await bindingOf('second')).disposition?.status).toBe('admitted');
  });

  test('a checkout_handoff launch failure observes a merged pull request using the run credential and leaves attention', async () => {
    const { deliver, engine } = await fixture(false, { kind: 'worktree' });
    expect((await deliver('merged-outside', 'queue', { itemKey: 'issue-8469' })).status).toBe(200);
    const requestId = await admitWithoutStarting();
    const run = await getWorkflowRun(requestId);
    if (!run || !run.item_id || !run.codebase_id)
      throw new Error('Expected admitted run on item and project');
    const base = createSqlWorkflowHost();
    const host = {
      ...base,
      deps: {
        ...base.deps,
        isPerUserGitHubEnabled: () => true,
        getUserGithubToken: async () => 'run-user-token',
      },
      engine,
    };
    await getDatabase().query(
      'UPDATE remote_agent_codebases SET repository_url = $1 WHERE id = $2',
      ['https://forge.test/o/r', run.codebase_id]
    );
    const priorRun = await host.deps.store.createWorkflowRun({
      workflow_name: 'build',
      user_message: '',
      codebase_id: run.codebase_id,
      item_key: 'issue-8469',
    });
    const nowMs = Date.now();
    const priorStartedAt = new Date(nowMs - 180_000).toISOString();
    const priorCompletedAt = new Date(nowMs - 120_000).toISOString();
    const mergedAt = new Date(nowMs - 60_000).toISOString();
    const createdAt = new Date(nowMs - 150_000).toISOString();
    await getDatabase().query(
      "UPDATE remote_agent_workflow_runs SET status = 'completed', started_at = $1, completed_at = $2 WHERE id = $3",
      [priorStartedAt, priorCompletedAt, priorRun.id]
    );
    await getDatabase().query(
      'UPDATE remote_agent_workflow_runs SET started_at = $1 WHERE id = $2',
      [new Date(nowMs).toISOString(), requestId]
    );
    await host.deps.store.updateWorkflowRun(requestId, {
      metadata: {
        ...run.metadata,
        checkout_handoff: {
          runId: priorRun.id,
          branch: 'feat/merged-outside',
          commit: 'a'.repeat(40),
          lane: 'continue',
        },
      },
    });
    const fakeCli = join(root, 'fake-archon-forge.ts');
    const prUrl = 'https://forge.test/o/r/pull/42';
    const mergeCommit = 'c'.repeat(40);
    await writeFile(
      fakeCli,
      `
import { readFileSync } from 'node:fs';
if (process.env.GH_TOKEN !== 'run-user-token') process.exit(1);
const args = process.argv.slice(2);
const sub = args[1];
const dataFile = args[args.indexOf('--data-file') + 1];
const req = JSON.parse(readFileSync(dataFile, 'utf8'));
const repo = { host: 'forge.test', path: 'o/r' };
if (sub === 'resolve') {
  console.log(JSON.stringify({
    operationId: 'op-resolve',
    ok: true,
    result: { op: 'resolve', value: { kind: 'resolved', forge: 'test', repo, plugin: { name: 'test', version: '1' } } },
  }));
} else if (sub === 'pr.view' && req.selector?.kind === 'head' && req.selector.head === 'feat/merged-outside' && req.selector.state === 'any') {
  console.log(JSON.stringify({
    operationId: 'op-view',
    ok: true,
    result: {
      op: 'pr.view',
      value: {
        pr: {
          schemaVersion: 1,
          repo,
          number: 42,
          url: ${JSON.stringify(prUrl)},
          head: 'feat/merged-outside',
          base: 'main',
          is_draft: false,
          state: 'merged',
          head_repo: repo,
          head_revision: null,
          base_revision: null,
          maintainer_can_modify: null,
        },
        title: 'Merged outside Archon',
        body: '',
        timestamps: { created_at: ${JSON.stringify(createdAt)}, merged_at: ${JSON.stringify(mergedAt)}, closed_at: ${JSON.stringify(mergedAt)} },
        merge_commit: ${JSON.stringify(mergeCommit)},
      },
    },
  }));
} else {
  process.exit(1);
}
`
    );
    const previousCliCommand = process.env.ARCHON_CLI_COMMAND;
    process.env.ARCHON_CLI_COMMAND = JSON.stringify([process.execPath, fakeCli]);
    try {
      await expect(
        startAdmittedResourceStart({
          requestId,
          hostId: HOST_ID,
          host,
          createDelivery: async (admittedRun, conversationId) => ({
            platform: new HeadlessPlatform(),
            conversationId,
            run: admittedRun,
          }),
        })
      ).rejects.toThrow();
    } finally {
      if (previousCliCommand === undefined) delete process.env.ARCHON_CLI_COMMAND;
      else process.env.ARCHON_CLI_COMMAND = previousCliCommand;
    }
    expect(engine.submitted).toHaveLength(0);
    expect(await getWorkflowRun(requestId)).toMatchObject({
      status: 'failed',
      metadata: { stop_reason: { reason: 'launch_failed' } },
    });
    expect(await host.deps.store.getItemMerge(run.item_id)).toMatchObject({
      change: prUrl,
      commit: mergeCommit,
      at: mergedAt,
      via: 'engine',
    });
    expect(await host.deps.store.getItemLanding(run.item_id)).toMatchObject({
      branch: 'main',
    });
    const attention = await listAttentionQueue(
      attentionQueueSource(host.deps.store, host.records.isolation)
    );
    expect(attention.map(entry => ('ref' in entry ? entry.ref : entry))).not.toContain(
      runFailedRef(requestId)
    );
  });

  // What git returned, for an exit and a timeout, is shown with any credential in it masked.
  test.each([
    ['a non-zero exit', ['exited with code 128', 'does not appear to be a git repository']],
    ['a timeout', ['timed out after 10s']],
  ] as const)(
    "a landing branch read that fails with %s shows git's evidence in attention, with no credential",
    async (mode, evidence) => {
      const { deliver, engine } = await fixture(false, { kind: 'worktree' });
      expect((await deliver('landed', 'queue', { itemKey: 'issue-7' })).status).toBe(200);
      const requestId = await admitWithoutStarting();
      const item = await getItem((await getWorkflowRun(requestId))?.item_id ?? '');
      if (!item) throw new Error('Expected the run on an item');
      // Recorded after preparation, so the launch reads the remote again.
      await createSqlWorkflowHost().deps.store.recordItemLanding({
        projectKey: item.projectKey,
        key: item.key,
        branch: 'feat/landing',
        fromRun: null,
      });
      const project = join(root, 'project');
      // Git repeats the remote's path on stderr, so its evidence quotes this value.
      const secret = 'planted-landing-8493';
      registerSecret(secret);
      await execFileAsync('git', [
        '-C',
        project,
        'remote',
        'set-url',
        'origin',
        join(root, secret),
      ]);
      // A killed read, as `execFileAsync` reports one; the 10 s limit itself is not waited out.
      const real = git.execFileAsync;
      const read = spyOn(git, 'execFileAsync');
      if (mode === 'a timeout')
        read.mockImplementation(async (cmd, args, options) => {
          if (!args.includes('ls-remote')) return real(cmd, args, options);
          const killed = Object.assign(new Error('Command failed: git ls-remote origin'), {
            killed: true,
            code: null,
            signal: 'SIGTERM',
            stderr: '',
          });
          throw new git.GitFailure('timeout', killed.message, killed);
        });
      let result: Awaited<ReturnType<typeof startAdmittedResourceStart>>;
      try {
        result = await startAdmittedResourceStart({
          requestId,
          hostId: HOST_ID,
          host: { ...createSqlWorkflowHost(), engine },
          createDelivery: async (run, conversationId) => ({
            platform: new HeadlessPlatform(),
            conversationId,
            run,
          }),
        });
      } finally {
        read.mockRestore();
      }
      if (result.success) throw new Error('Expected the landing refusal');
      expect(engine.submitted).toHaveLength(0);
      expect((await getWorkflowRun(requestId))?.status).toBe('failed');
      for (const text of evidence) expect(result.error).toContain(text);
      expect(result.error).not.toContain(secret);
      // Attention says exactly this message, so neither holds the planted value.
      await expectRefusalShown(requestId, result.error);
    }
  );

  test('an owned frozen-source read failure is recorded before submission', async () => {
    const { deliver, engine } = await fixture(false);
    await deliver('first', 'queue');
    const requestId = await admitWithoutStarting();
    const run = await getWorkflowRun(requestId);
    const source = readWorkflowSourceState(run?.metadata);
    if (source.kind !== 'recorded') throw new Error('Expected frozen source');
    await removeTempTree(source.record.root);
    await expect(
      startAdmittedResourceStart({
        requestId,
        hostId: HOST_ID,
        host: { ...createSqlWorkflowHost(), engine },
        createDelivery: async (run, conversationId) => ({
          platform: new HeadlessPlatform(),
          conversationId,
          run,
        }),
      })
    ).rejects.toThrow();
    expect(await getWorkflowRun(requestId)).toMatchObject({
      status: 'failed',
      metadata: { stop_reason: { reason: 'launch_failed' } },
    });
    expect(engine.submitted).toHaveLength(0);
  });

  test.each(['project', 'claim-race', 'write-error'] as const)(
    'owned preparation failure: %s',
    async mode => {
      const { deliver, engine } = await fixture(false);
      await deliver('first', 'queue');
      const requestId = await admitWithoutStarting();
      const host = { ...createSqlWorkflowHost(), engine };
      const original = new Error('project read failed');
      const writeError = new Error('store unavailable');
      const writer = host.deps.store.failWorkflowRun.bind(host.deps.store);
      host.deps.store.failWorkflowRun = async (...args) => {
        if (mode === 'write-error') throw writeError;
        if (mode === 'claim-race') await host.deps.store.claimPendingWorkflowRun(requestId);
        return writer(...args);
      };
      host.records = {
        ...host.records,
        codebases: {
          ...host.records.codebases,
          getCodebase: async () => {
            throw original;
          },
        },
      };
      const start = startAdmittedResourceStart({
        requestId,
        hostId: HOST_ID,
        host,
        createDelivery: async (run, conversationId) => ({
          platform: new HeadlessPlatform(),
          conversationId,
          run,
        }),
      });
      if (mode === 'write-error') {
        const error = await start.catch(error => error);
        expect(error).toMatchObject({
          name: 'TerminalStatusWriteError',
          cause: writeError,
          failure: original,
        });
      } else await expect(start).rejects.toBe(original);
      expect((await getWorkflowRun(requestId))?.status).toBe(
        mode === 'project' ? 'failed' : mode === 'claim-race' ? 'running' : 'pending'
      );
      expect(engine.submitted).toHaveLength(0);
    }
  );

  test('an engine rejection after claiming execution is never settled by the launch host', async () => {
    const { deliver, engine } = await fixture(false);
    await deliver('first', 'queue');
    const requestId = await admitWithoutStarting();
    engine.submit = async input => {
      await claimPendingWorkflowRun(requestId);
      input.options?.onExecutionClaimed?.(null);
      throw new Error('execution already began');
    };
    await expect(
      startAdmittedResourceStart({
        requestId,
        hostId: HOST_ID,
        host: { ...createSqlWorkflowHost(), engine },
        createDelivery: async (run, conversationId) => ({
          platform: new HeadlessPlatform(),
          conversationId,
          run,
        }),
      })
    ).rejects.toThrow('execution already began');
    expect((await getWorkflowRun(requestId))?.status).toBe('running');
    expect(
      (await listWorkflowEvents(requestId)).filter(event => event.event_type === 'workflow_failed')
    ).toEqual([]);
  });

  test('a retried worktree start reuses and records the checkout its failed attempt made', async () => {
    const { deliver, engine } = await fixture(false, { kind: 'worktree' });
    expect((await deliver('first', 'queue')).status).toBe(200);
    const requestId = await admitWithoutStarting();
    const failedCwds: string[] = [];
    const failing: IWorkflowEngine = {
      async submit(input) {
        failedCwds.push(input.cwd);
        throw new Error('engine unavailable');
      },
      async resume() {
        throw new Error('not used');
      },
      async subscribe() {
        throw new Error('not used');
      },
      async watchAttention() {
        throw new Error('not used');
      },
    };
    const start = (target: IWorkflowEngine): ReturnType<typeof startAdmittedResourceStart> =>
      startAdmittedResourceStart({
        requestId,
        hostId: HOST_ID,
        host: { ...createSqlWorkflowHost(), engine: target },
        createDelivery: async (run, conversationId) => ({
          platform: new HeadlessPlatform(),
          conversationId,
          run,
        }),
      });

    await expect(start(failing)).rejects.toThrow('engine unavailable');
    // The operator's retry of the still-pending run reaches the engine in the same checkout.
    expect((await start(engine)).success).toBe(true);
    const codebase = await findCodebaseByDefaultCwd(join(root, 'project'));
    if (!codebase) throw new Error('Expected registered project');
    const rows = await createSqlWorkflowHost().records.isolation.listByCodebase(codebase.id);
    expect(rows).toHaveLength(1);
    expect(rows[0].metadata.adopted).toBe(true);
    expect(engine.claimed).toEqual([requestId]);
    expect(engine.submitted.map(input => input.cwd)).toEqual(failedCwds);
    expect(failedCwds).toHaveLength(1);
  });

  test('a start that fails before submission logs its run and the recovery command', async () => {
    const { deliver } = await fixture(false);
    expect((await deliver('first', 'queue')).status).toBe(200);
    const host = createServerResourceStartHost(
      [HOST_ID],
      {
        ...createSqlWorkflowHost(),
        engine: {
          async submit() {
            throw new Error('engine unavailable');
          },
          async resume() {
            throw new Error('not used');
          },
          async subscribe() {
            throw new Error('not used');
          },
          async watchAttention() {
            throw new Error('not used');
          },
        },
      },
      new Map()
    );

    const logged = captureLogLines();
    try {
      await host.requestDrain();
      const line = await until(() =>
        logged.lines.find(entry => entry.msg === 'resource_start.start_failed')
      );
      const runId = (await bindingOf('first')).disposition?.requestId;
      expect(line).toMatchObject({
        runId,
        recoveryCommand: `archon start inspect ${runId ?? ''}`,
      });
    } finally {
      logged.restore();
    }
  });
});

/** Admit the host's pending work without starting it; returns the one admitted request. */
/** A platform this server hosts, recording what it is sent and which runs it follows. */
function hostedPlatform(platformType: string, followsWorkers: boolean) {
  const sent: { to: string; text: string; metadata?: WorkflowMessageMetadata }[] = [];
  const followed: { workerConversationId: string; parentConversationId: string }[] = [];
  let finished = 0;
  const platform: RunDeliveryPlatform = {
    sendMessage: async (to, text, metadata) => {
      sent.push({ to, text, metadata });
    },
    getStreamingMode: () => 'stream',
    getPlatformType: () => platformType,
    ...(followsWorkers
      ? {
          prepareBackgroundConversation: async (context: (typeof followed)[number]) => {
            followed.push(context);
            return async () => {
              finished += 1;
            };
          },
        }
      : {}),
  };
  return { platform, sent, followed, finished: () => finished };
}

/**
 * A start that names `conversationId`, as runStart records it (`origin.conversationId`):
 * queued behind the fixture's blocker, then drained on a server that hosts `platforms` once
 * the blocker ends.
 */
async function drainStartNaming(
  conversationId: string,
  platforms: RunDeliveryPlatforms
): Promise<{ id: string; engine: ReturnType<typeof recordingEngine> }> {
  const { deliver } = await fixture(false);
  expect((await deliver('blocker', 'queue')).status).toBe(200);
  const blockerId = await admitWithoutStarting();
  const sqlHost = createSqlWorkflowHost();
  const blocker = await sqlHost.deps.store.getResourceStartRequest(blockerId);
  if (!blocker) throw new Error('Missing blocker');
  const id = randomUUID();
  const launch = {
    ...blocker.launch,
    run: { ...blocker.launch.run, id, origin: { conversationId, userId: USER_ID } },
    execution: { ...blocker.launch.execution, conversationId },
  };
  const queued = await sqlHost.deps.store.admitResourceStart({
    resource: blocker.resource,
    capacity: 1,
    hostId: HOST_ID,
    overlap: 'queue',
    launch,
  });
  expect(queued.status).toBe('queued');
  await sqlHost.deps.store.claimPendingWorkflowRun(blockerId);
  await sqlHost.deps.store.completeWorkflowRun(blockerId, { duration_ms: 1 });
  const engine = recordingEngine();
  await createServerResourceStartHost([HOST_ID], { ...sqlHost, engine }, platforms).requestDrain();
  return { id, engine };
}

describe('where a drained start streams', () => {
  test('a start naming a web chat runs in a hidden worker whose progress and result show in the chat', async () => {
    const web = hostedPlatform('web', true);
    const chat = await getOrCreateConversation('web', 'web-chat-1', undefined, undefined, USER_ID);
    const { id, engine } = await drainStartNaming(chat.id, new Map([['web', web.platform]]));

    const submitted = await until(() => engine.submitted[0]);
    const run = await getWorkflowRun(id);
    expect(run?.parent_conversation_id).toBe(chat.id);
    const worker = await getConversationById(run?.conversation_id ?? '');
    if (!worker) throw new Error('The run records no worker conversation.');
    expect(worker).toMatchObject({ platform_type: 'web', user_id: USER_ID });
    // SQLite reads the flag back as 1.
    expect(Boolean(worker.hidden)).toBe(true);
    expect(submitted.platform).toBe(web.platform);
    expect(submitted.conversationId).toBe(worker.platform_conversation_id);
    expect(submitted.options?.preCreatedRun?.conversation_id).toBe(worker.id);
    expect(web.followed).toEqual([
      {
        workerConversationId: worker.platform_conversation_id,
        parentConversationId: 'web-chat-1',
      },
    ]);
    // The chat is told the run started, with the worker it runs in, before its result card.
    const [announced] = web.sent.filter(message => message.to === 'web-chat-1');
    expect(announced?.text).toContain(id);
    expect(announced?.metadata).toMatchObject({
      category: 'workflow_dispatch_status',
      workflowDispatch: { workerConversationId: worker.platform_conversation_id },
    });
    const card = await until(() =>
      web.sent.find(
        message => message.to === 'web-chat-1' && message.metadata?.category === 'workflow_result'
      )
    );
    expect(card.metadata).toMatchObject({ workflowResult: { runId: id } });
    await until(() => (web.finished() === 1 ? true : undefined));
  });

  test('a start naming a thread on another hosted platform streams into that thread, which keeps its own project', async () => {
    const slack = hostedPlatform('slack', false);
    const other = await createCodebase({ name: 'other-project', default_cwd: join(root, 'other') });
    const thread = await getOrCreateConversation('slack', 'C1:111.0', other.id, undefined, USER_ID);
    const { id, engine } = await drainStartNaming(thread.id, new Map([['slack', slack.platform]]));

    const submitted = await until(() => engine.submitted[0]);
    expect(submitted.platform).toBe(slack.platform);
    expect(submitted.conversationId).toBe('C1:111.0');
    // Announced in the thread itself, naming no worker.
    const announced = slack.sent.find(message => message.to === 'C1:111.0');
    expect(announced?.text).toContain(id);
    expect(announced?.metadata?.category).toBe('workflow_dispatch_status');
    expect(announced?.metadata?.workflowDispatch).toBeUndefined();
    expect(await getWorkflowRun(id)).toMatchObject({
      conversation_id: thread.id,
      parent_conversation_id: null,
    });
    // The run's checkout binds only to a conversation on the run's project.
    expect(await getConversationById(thread.id)).toMatchObject({
      codebase_id: other.id,
      cwd: null,
    });
    // Hosted non-web threads receive their terminal workflow_result card, matching CLI delivery.
    const card = await until(() =>
      slack.sent.find(
        message => message.to === 'C1:111.0' && message.metadata?.category === 'workflow_result'
      )
    );
    expect(card.metadata).toMatchObject({ workflowResult: { runId: id } });
  });

  test('a start naming a conversation on a platform this server does not host fails visibly, creating nothing', async () => {
    const thread = await getOrCreateConversation('matrix', 'room-1', undefined, undefined, USER_ID);
    const { id, engine } = await drainStartNaming(thread.id, new Map());

    const run = await until(async () => {
      const read = await getWorkflowRun(id);
      return read?.status === 'failed' ? read : undefined;
    });
    expect(run.metadata).toMatchObject({
      stop_reason: { reason: 'launch_failed' },
      error: expect.stringContaining("origin adapter 'matrix' is unavailable"),
    });
    expect(run.conversation_id).toBe(thread.id);
    expect(engine.submitted).toEqual([]);
  });
});

/** Run `runId` recorded that preflight refused it, and its attention item says `message`. */
async function expectRefusalShown(runId: string, message: string): Promise<void> {
  expect((await getWorkflowRun(runId))?.metadata.stop_reason).toEqual({
    reason: 'launch_failed',
    preflight_refusal: true,
  });
  const { deps, records } = createSqlWorkflowHost();
  const items = await listAttentionQueue(attentionQueueSource(deps.store, records.isolation));
  expect(items).toContainEqual(
    expect.objectContaining({
      ref: runFailedRef(runId),
      failed: expect.objectContaining({ error: message }),
    })
  );
}

async function admitWithoutStarting(): Promise<string> {
  const admitted: string[] = [];
  await drainResourceStartHost({
    ...createSqlWorkflowHost(),
    hostId: HOST_ID,
    startAdmitted: async requestId => {
      admitted.push(requestId);
      return null;
    },
  });
  const [requestId] = admitted;
  if (!requestId) throw new Error('nothing was admitted');
  return requestId;
}
