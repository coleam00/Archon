// @archon-test-isolated
import { multiAttentionWorkflows } from '../test-support/multi-attention-fixture';
import { attentionQueueItemSchema, isHeldByRun } from '@archon/workflows/attention-queue';
import {
  resourceStartDispositionSchema,
  type ResourceStartDisposition,
} from '@archon/workflows/schemas/resource-start';
import { z } from '@hono/zod-openapi';
import { answeredPauseContinuation, runAttention } from '@archon/workflows/schemas/workflow-run';
import { workflowEventRowSchema } from '@archon/workflows/schemas/workflow-event';
import { expect, test, setSystemTime, spyOn } from 'bun:test';
import { createFileWorkflowStore } from '@archon/workflows/file-store';
import * as discovery from '@archon/workflows/workflow-discovery';
import { readdir } from 'node:fs/promises';
import {
  existsSync,
  mkdirSync,
  realpathSync,
  writeFileSync,
  readFileSync,
  unlinkSync,
} from 'node:fs';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { captureCommand } from '../test-support/command';
import { setLogLevel } from '@archon/paths';
import { registerBuiltinProviders } from '@archon/providers/in-process';
import { setPlatformPolicies } from '@archon/core/platforms/registry';
import { createFileWorkflowHost } from '@archon/core/workflows/file-host';
import { stateCommand } from './state';
import { triggerCommand } from './trigger';
import { workflowContinuationCommand } from './workflow-continuations';
import { workflowAttentionCommand } from './workflow-attention';
import {
  type Fixture,
  type Result,
  fixture,
  inPlace,
  inProcess,
  isolatedCheckout,
  listRuns,
  registerFileStoreScratch,
  routeWorkflow,
  workflow,
  withoutClaudeLogin,
} from '../test-support/file-store-scratch';

// The file-backed store, proven in this process against the real file host the CLI builds
// from `store: files`, with every SQL open trapped. Where the CLI process is the subject
// (cli.ts routing and startup refusals, foreground progress, admission and exit codes across
// processes, SIGINT, a detached launch, nested CLIs), the case is in
// workflow-file-store-process.integration.spec.ts; whether a hand start waits for, takes or is
// refused a resource slot is in workflow-file-store-admission.integration.spec.ts.
registerFileStoreScratch();
test('a CLI user can launch a Claude workflow with files and native authentication', async () => {
  const f = fixture('store: files\ndefaultAssistant: claude\n');
  writeFileSync(
    join(f.project, '.archon/workflows/native.yaml'),
    `name: native
description: native credential preflight
provider: claude
worktree:
  enabled: false
nodes:
  - id: review
    approval:
      message: Ready to call Claude?
      decisions:
        - id: approve
        - id: reject
  - id: ai
    depends_on: [review]
    prompt: Say hello
`
  );
  const started = await inProcess(
    host => routeWorkflow(host, ['run', 'native'], inPlace, f.project),
    { status: 'usable' }
  );
  expect(started, started.output + started.error).toMatchObject({ code: 0 });
  const listed = await workflow(f, ['runs'], { json: true });
  expect(listed.code).toBe(0);
  expect(JSON.parse(listed.output).runs).toMatchObject([
    { workflow_name: 'native', status: 'paused', user_id: expect.any(String) },
  ]);
  expect(existsSync(join(f.home, 'archon.db'))).toBe(false);
}, 30000);
for (const nodeOverride of [false, true]) {
  test(`Claude native CLI preflight uses --cwd and node settings (override=${nodeOverride})`, async () => {
    const f = fixture(
      `store: files\ndefaultAssistant: claude\nassistants:\n  claude:\n    settingSources: ${nodeOverride ? '[]' : '[project]'}\n`
    );
    mkdirSync(join(f.project, '.claude'));
    writeFileSync(
      join(f.project, '.claude/settings.json'),
      JSON.stringify({ apiKeyHelper: 'printf project-key' })
    );
    const claudeConfig = join(f.root, 'claude-config');
    mkdirSync(claudeConfig);
    writeFileSync(
      join(f.project, '.archon/workflows/native.yaml'),
      `name: native
description: scoped native credentials
provider: claude
worktree:
  enabled: false
nodes:
  - id: review
    approval:
      message: Ready?
      decisions:
        - id: approve
        - id: reject
  - id: ai
    depends_on: [review]
    ${nodeOverride ? 'settingSources: [project]' : ''}
    prompt: Say hello
`
    );
    // `--cwd` is the route's directory; this process's working directory is not the project.
    expect(process.cwd()).not.toBe(f.project);
    const started = await inProcess(
      host => routeWorkflow(host, ['run', 'native'], { ...inPlace, cwd: f.project }, f.project),
      { status: 'real', env: withoutClaudeLogin(claudeConfig) }
    );
    expect(started, started.output + started.error).toMatchObject({ code: 0 });
    const listed = await workflow(f, ['runs'], { json: true });
    expect(listed.code).toBe(0);
    expect(JSON.parse(listed.output).runs).toMatchObject([
      { workflow_name: 'native', status: 'paused' },
    ]);
  }, 30000);
}
/** A git project whose Claude login is in `.claude/settings.json`, committed or ignored. */
function isolatedClaudeFixture(launchOnly: boolean): { f: Fixture; env: NodeJS.ProcessEnv } {
  const f = fixture(
    'store: files\ndefaultAssistant: claude\nassistants:\n  claude:\n    settingSources: [project]\n'
  );
  const git = (...args: string[]): void => {
    const result = Bun.spawnSync(['git', ...args], {
      cwd: f.project,
      stdout: 'pipe',
      stderr: 'pipe',
    });
    expect(result.exitCode, result.stderr.toString()).toBe(0);
  };
  git('init', '-b', 'main');
  git('remote', 'add', 'origin', f.project);
  git('config', 'user.email', 'fixture@example.invalid');
  git('config', 'user.name', 'Fixture');
  writeFileSync(join(f.project, '.gitignore'), launchOnly ? '.claude/\n' : '');
  mkdirSync(join(f.project, '.claude'));
  const settings = join(f.project, '.claude/settings.json');
  writeFileSync(settings, JSON.stringify({ apiKeyHelper: 'printf worktree-key' }));
  writeFileSync(
    join(f.project, '.archon/workflows/native.yaml'),
    `name: native
description: isolated credentials
provider: claude
nodes:
  - id: before
    bash: echo executed > before-count
  - id: review
    depends_on: [before]
    approval:
      message: Ready?
      decisions:
        - id: approve
        - id: reject
  - id: ai
    depends_on: [review]
    prompt: Say hello
`
  );
  git('add', '.gitignore', '.archon');
  if (!launchOnly) git('add', '.claude');
  git('commit', '-m', 'Fixture');
  if (!launchOnly) unlinkSync(settings);
  const claudeConfig = join(f.root, 'claude-config');
  mkdirSync(claudeConfig);
  return { f, env: withoutClaudeLogin(claudeConfig) };
}
const isolatedRun = { branch: 'credential-test', base: 'main' };
for (const detached of [false, true]) {
  test(`isolated Claude CLI refuses a login missing from the launch checkout before isolation (detached=${detached})`, async () => {
    const { f, env } = isolatedClaudeFixture(false);
    const started = await inProcess(
      host =>
        routeWorkflow(host, ['run', 'native'], { ...isolatedRun, detach: detached }, f.project),
      { status: 'real', env }
    );
    // The login is committed but missing from the launch checkout, so the host check
    // before isolation refuses: no run row, no worktree, so nothing was handed to a child.
    expect(started, started.output + started.error).toMatchObject({ code: 1 });
    expect(started.error).toContain('no usable login');
    expect(await listRuns(f, false)).toEqual([]);
    expect(() => isolatedCheckout(f.project)).toThrow('Missing isolated checkout');
  }, 30000);
}
test('isolated Claude CLI checks the worktree after the launch checkout (foreground)', async () => {
  const { f, env } = isolatedClaudeFixture(true);
  const started = await inProcess(
    host => routeWorkflow(host, ['run', 'native'], isolatedRun, f.project),
    { status: 'real', env }
  );
  // The launch checkout's login is gitignored, so the worktree has none: the check in
  // the worktree refuses before any node runs.
  expect(started, started.output + started.error).toMatchObject({ code: 1 });
  expect(started.error).toContain('no usable login');
  expect(await listRuns(f, false)).toMatchObject([{ workflow_name: 'native', status: 'failed' }]);
  expect(existsSync(join(f.project, 'before-count'))).toBe(false);
  expect(existsSync(join(isolatedCheckout(f.project), 'before-count'))).toBe(false);
}, 30000);
for (const detach of [false, true]) {
  test(`file-store CLI refuses missing native login before launch (${detach ? '--detach' : 'foreground'})`, async () => {
    const f = fixture('store: files\ndefaultAssistant: claude\n');
    writeFileSync(
      join(f.project, '.archon/workflows/native.yaml'),
      `name: native
description: refuse before launch
provider: claude
worktree:
  enabled: false
nodes:
  - id: before
    bash: echo executed > before-count
  - id: ai
    depends_on: [before]
    prompt: Say hello
`
    );
    const refused = await inProcess(
      host => routeWorkflow(host, ['run', 'native'], { ...inPlace, detach }, f.project),
      { status: 'not_connected' }
    );
    expect(refused.code).toBe(1);
    expect(refused.output + refused.error).toContain('no usable login');
    expect(existsSync(join(f.project, 'before-count'))).toBe(false);
    const listed = await workflow(f, ['runs'], { json: true });
    expect(listed.code).toBe(0);
    expect(JSON.parse(listed.output).runs).toEqual([]);
    expect(existsSync(join(f.home, 'archon.db'))).toBe(false);
  }, 30000);
}
test('a run paused on its gate is approved and resumed by later hosts over the store', async () => {
  const f = fixture();
  // The pause, the approval and the resume each build their own file host, so each reads only
  // what the store persisted.
  const started = await workflow(f, ['run', 'portable'], inPlace);
  expect(started, started.output + started.error).toMatchObject({ code: 0 });
  expect(started.error).toContain('[review] Waiting for approval: Approve?');
  const listed = await workflow(f, ['runs'], { json: true });
  expect(listed.code).toBe(0);
  const rows = JSON.parse(listed.output).runs;
  expect(rows).toHaveLength(1);
  expect(rows[0].status).toBe('paused');
  const id = rows[0].id;
  const approved = await workflow(f, ['approve', id, 'Ship it'], { json: true });
  expect(approved.code).toBe(0);
  expect(JSON.parse(approved.output)).toEqual({
    ok: true,
    runId: id,
    action: 'approve',
    type: 'approval_gate',
    workflowName: 'portable',
    resumable: true,
  });
  const resumed = await workflow(f, ['resume', id]);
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
  expect(log.filter(event => event.event_type === 'approval_received')).toHaveLength(1);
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
test('detached JSON resume returns a refusal status to the process', async () => {
  const f = fixture();
  const started = await workflow(f, ['run', 'portable'], inPlace);
  expect(started, started.output + started.error).toMatchObject({ code: 0 });
  const id = randomUUID();
  const result = await workflow(f, ['resume', id], { detach: true, json: true });
  expect(result.code).toBe(1);
  expect(JSON.parse(result.output)).toEqual({
    ok: false,
    runId: id,
    action: 'resume',
    error: `Workflow run not found: ${id}`,
  });
}, 30000);
test('timer fire admits, queues, skips and drains through files without SQL', async () => {
  const f = fixture();
  writeFileSync(
    join(f.project, '.archon/workflows/register.yaml'),
    `name: register
description: register project
worktree:
  enabled: false
nodes:
  - id: ready
    bash: echo ready
`
  );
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
  const registered = await workflow(f, ['run', 'register'], { ...inPlace, quiet: true });
  expect(registered, registered.output + registered.error).toMatchObject({ code: 0 });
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
      await inProcess(host => triggerCommand(host, 'fire', [], { config: path }, { env: {} }))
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
  // wait in the queue instead of failing the path lock.
  const queued = await fire(queueConfig);
  expect(queued).toMatchObject({ status: 'queued', blocker: { kind: 'run', id: first.runId } });
  const skipped = await fire(skipConfig);
  expect(skipped).toMatchObject({ status: 'skipped', blocker: { kind: 'run', id: first.runId } });
  const held = await drain();
  expect(held, held.output + held.error).toMatchObject({ code: 0 });
  expect(existsSync(join(f.home, 'store/runs', queued.requestId))).toBe(false);
  expect(existsSync(join(f.home, 'store/runs', skipped.requestId))).toBe(false);
  const cancelled = await workflow(f, ['abandon', first.runId]);
  expect(cancelled, cancelled.output + cancelled.error).toMatchObject({ code: 0 });
  const drained = await drain();
  expect(drained, drained.output + drained.error).toMatchObject({ code: 0 });
  await paused(queued.requestId);
  const cancelledNext = await workflow(f, ['abandon', queued.requestId]);
  expect(cancelledNext, cancelledNext.output + cancelledNext.error).toMatchObject({ code: 0 });
  expect(readFileSync(join(f.project, 'timer-count'), 'utf8')).toBe('timer\ntimer\n');
  expect(existsSync(join(f.home, 'archon.db'))).toBe(false);
}, 60000);

test('state commands use files, retain scope and CAS, and cleanup preserves latest tombstones', async () => {
  const f = fixture();
  expect(Bun.spawnSync(['git', 'init', '-q', f.project]).exitCode).toBe(0);
  const flags = (args: string[]) => ({
    cwd: f.project,
    ...(args.includes('--if-revision')
      ? { ifRevision: args[args.indexOf('--if-revision') + 1] }
      : {}),
    ...(args.includes('--project') ? { project: args[args.indexOf('--project') + 1] } : {}),
    ...(args.includes('--install') ? { install: true } : {}),
    ...(args.includes('--raw') ? { raw: true } : {}),
  });
  /** `archon state <args>` with `input` on stdin, as runState maps its flags. */
  function state(args: string[], input = '', env?: NodeJS.ProcessEnv) {
    const [subcommand, ...rest] = args;
    const positional = rest.filter(
      (arg, index) =>
        !arg.startsWith('--') && !['--if-revision', '--project'].includes(rest[index - 1] ?? '')
    );
    return inProcess(host =>
      stateCommand(host, subcommand, positional, flags(rest), {
        storeKind: 'files',
        readInput: async () => input,
        ...(env ? { env } : {}),
      })
    );
  }
  const put = await state(
    ['put', 'notes', '--project', 'owner/repo', '--if-revision', '0'],
    '{"seen":[]}'
  );
  expect(put, put.output + put.error).toMatchObject({ code: 0 });
  expect(JSON.parse(put.output)).toMatchObject({
    revision: 1,
    writer: { kind: 'surface', via: 'cli' },
  });
  const patch = await state(
    ['patch', 'notes', '--project', 'owner/repo'],
    '{"ops":[{"op":"append","path":"/seen","value":1}]}'
  );
  expect(patch, patch.output + patch.error).toMatchObject({ code: 0 });
  const get = await state(['get', 'notes', '--project', 'owner/repo']);
  expect(JSON.parse(get.output)).toMatchObject({ revision: 2, value: { seen: [1] } });
  const conflict = await state(
    ['put', 'notes', '--project', 'owner/repo', '--if-revision', '1'],
    '{}'
  );
  expect(conflict.code).toBe(3);
  const mismatch = await state(
    ['patch', 'notes'],
    '{"ops":[{"op":"set","path":"/wrong","value":true}]}',
    { ...process.env, WORKFLOW_ID: 'unknown-run', ARCHON_NODE_EXECUTION: '{}' }
  );
  expect(mismatch.code).toBe(5);
  expect(JSON.parse(mismatch.output).error).toContain('files does not know WORKFLOW_ID');
  const log = await state(['log', 'notes', '--project', 'owner/repo']);
  expect(JSON.parse(log.output).revisions.map((row: { revision: number }) => row.revision)).toEqual(
    [2, 1]
  );
  expect(
    (await state(['put', 'notes', '--install', '--raw', '--if-revision', '0'], 'hello')).code
  ).toBe(0);
  const raw = await state(['get', 'notes', '--install', '--raw']);
  expect(raw.output).toBe('hello');
  const deleted = await state(['delete', 'notes', '--project', 'owner/repo']);
  expect(deleted.code).toBe(0);
  const list = await state(['list', '--project', 'owner/repo']);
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
  const cleanup = await workflow(f, ['cleanup', '7']);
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

/** `answer`, `respond`, `approve` or `reject` on `id`, as its CLI flags map onto the route. */
function answerValues(
  action: 'answer' | 'respond' | 'approve' | 'reject',
  occurrence: string,
  flags: { json?: boolean; detach?: boolean } = {}
): { positionals: string[]; values: Record<string, unknown> } {
  return {
    positionals: action === 'respond' ? ['retry'] : [],
    values: { occurrence, ...flags, ...(action === 'answer' ? { choose: ['approve'] } : {}) },
  };
}

for (const action of ['answer', 'respond', 'approve', 'reject'] as const) {
  test(`${action} preserves its JSON answer acknowledgment fields`, async () => {
    const f = fixture();
    writeFileSync(
      join(f.project, '.archon/workflows/portable.yaml'),
      `name: portable
description: JSON answer acknowledgment
worktree:
  enabled: false
nodes:
  - id: review
    wait:
      attention: Continue?
      form: select
      options:
        - { id: approve }
        - { id: reject }
        - { id: retry }
`
    );
    const started = await workflow(f, ['run', 'portable'], inPlace);
    expect(started, started.output + started.error).toMatchObject({ code: 0 });
    const store = await createFileWorkflowStore({ root: join(f.home, 'store') });
    const {
      runs: [run],
    } = await store.listWorkflowRuns();
    if (!run) throw new Error('Missing paused run');
    const attention = runAttention(run);
    if (attention?.kind !== 'attention') throw new Error('Run not awaiting answer');
    // Reading and answering a run reads no definition, so none of these discovers one.
    const discovered = spyOn(discovery, 'discoverWorkflowsWithConfig').mockImplementation(() => {
      throw new Error('discovery trap');
    });
    try {
      for (const read of [['runs'], ['get', run.id]] as const) {
        const listed = await workflow(f, [...read], { json: true });
        expect(listed, listed.output + listed.error).toMatchObject({ code: 0 });
      }
      const { positionals, values } = answerValues(action, attention.occurrence, { json: true });
      const result = await workflow(f, [action, run.id, ...positionals], values);
      expect(result, result.output + result.error).toMatchObject({ code: 0 });
      expect(discovered).not.toHaveBeenCalled();
      expect(JSON.parse(result.output)).toEqual({
        ok: true,
        runId: run.id,
        action,
        workflowName: 'portable',
        resumable: true,
        ...(action === 'answer'
          ? { answer: { decision: 'approve', text: '' } }
          : action === 'approve'
            ? { type: 'attention' }
            : action === 'reject'
              ? { cancelled: false, maxAttemptsReached: false }
              : { decision: 'retry' }),
      });
    } finally {
      discovered.mockRestore();
    }
  }, 30000);

  test(`${action} accepts an answer at capacity and refuses stale answers in supported modes`, async () => {
    const f = fixture();
    writeFileSync(
      join(f.project, '.archon/workflows/portable.yaml'),
      `name: portable
description: answer while resource is full
worktree:
  enabled: false
nodes:
  - id: review
    wait:
      attention: Continue?
      form: select
      options:
        - { id: approve }
        - { id: reject }
        - { id: retry }
  - id: after
    depends_on: [review]
    bash: echo finished >> result.txt
`
    );
    setLogLevel('error');
    registerBuiltinProviders();
    setPlatformPolicies([{ id: 'cli', workspaceRetention: 'age-based' }]);
    const host = await createFileWorkflowHost(join(f.home, 'store'));
    await host.records.codebases.createCodebase({
      name: 'capacity-test',
      default_cwd: realpathSync(f.project),
      kind: 'folder',
    });
    const user = await host.records.users.findOrCreateUserByPlatformIdentity(
      'cli',
      'file-operator'
    );
    if (!user) throw new Error('Missing test user');
    const config = join(f.root, 'trigger.json');
    writeFileSync(
      config,
      JSON.stringify({
        version: 1,
        sourceInstanceId: 'answer-test',
        schedule: { intervalSeconds: 60, runAtLoad: false },
        binding: {
          bindingId: 'answer-test',
          bindingRevision: null,
          hostId: 'answer-test',
          runAsUserId: user.id,
          resource: 'answer-test',
          capacity: 1,
          overlap: 'queue',
          launch: {
            cwd: f.project,
            workflowName: 'portable',
            inputs: {},
            isolation: { kind: 'in-place' },
          },
        },
      })
    );
    const command = async (run: () => Promise<number | void>): Promise<Result> => {
      const result = await captureCommand({}, run);
      return { code: result.status, output: result.stdout, error: result.stderr };
    };
    const fired = await command(() => triggerCommand(host, 'fire', [], { config }, { env: {} }));
    expect(fired, fired.output + fired.error).toMatchObject({ code: 0 });
    const store = host.deps.store;
    const {
      runs: [run],
    } = await store.listWorkflowRuns();
    if (!run) throw new Error('Missing resource run');
    const id = run.id;
    expect(run.status).toBe('paused');
    const attention = runAttention(run);
    if (attention?.kind !== 'attention') throw new Error('Run not awaiting answer');
    const answer = (occurrence: string, flags: { json?: boolean; detach?: boolean } = {}) => {
      const { positionals, values } = answerValues(action, occurrence, flags);
      return command(() => routeWorkflow(host, [action, id, ...positionals], values, f.project));
    };
    const unchangedRun = await store.getWorkflowRun(id);
    const unchangedEvents = await store.listWorkflowEvents(id);
    for (const flags of [
      {},
      { json: true },
      ...(action === 'answer' ? [] : [{ detach: true }, { detach: true, json: true }]),
    ]) {
      const refused = await answer('stale', flags);
      expect(refused, refused.output + refused.error).toMatchObject({ code: 1 });
      if (flags.json) expect(JSON.parse(refused.output)).toMatchObject({ ok: false });
      expect(refused.output + refused.error).toContain(
        `awaiting occurrence '${attention.occurrence}'`
      );
      expect(await store.getWorkflowRun(id)).toEqual(unchangedRun);
      expect(await store.listWorkflowEvents(id)).toEqual(unchangedEvents);
    }
    const blocker = randomUUID();
    expect(
      await store.admitResourceStart({
        resource: 'answer-test',
        capacity: 1,
        hostId: 'answer-test',
        overlap: 'queue',
        launch: {
          version: 2,
          run: {
            id: blocker,
            workflow_name: 'holder',
            codebase_id: 'holder',
            user_message: '',
            metadata: {},
          },
          execution: {
            cwd: join(f.root, 'holder'),
            conversationId: blocker,
            isolation: { kind: 'in-place' },
          },
        },
      })
    ).toMatchObject({ status: 'admitted' });
    await store.claimPendingWorkflowRun(blocker);
    const answered = await answer(attention.occurrence);
    expect(answered, answered.output + answered.error).toMatchObject({ code: 0 });
    expect(answered.output).toContain('answer was recorded');
    expect(answered.output).toContain('waiting for capacity');
    expect(answered.output).toContain(blocker);
    expect(answered.output).toContain('continues when a slot frees');
    expect(answered.output + answered.error).not.toContain('failed to resume');
    expect(answered.output + answered.error).not.toContain('workflow resume');
    expect(answered.output + answered.error).not.toContain('resume_failed');
    expect(answered.output + answered.error).not.toContain('"level":50');
    const waiting = await store.getWorkflowRun(id);
    expect(waiting?.status).toBe('paused');
    expect(waiting?.metadata.capacity_wait).toMatchObject({ since: expect.any(String) });
    expect(waiting && answeredPauseContinuation(waiting)).toBeDefined();
    await store.completeWorkflowRun(blocker, { duration_ms: 1 });
    const woken = await command(() =>
      workflowContinuationCommand(host, 'wake', [], { json: true })
    );
    expect(woken, woken.output + woken.error).toMatchObject({ code: 0 });
    expect(JSON.parse(woken.output)).toMatchObject({
      outcomes: [{ runId: id, kind: 'accepted', status: 'completed' }],
    });
    expect(readFileSync(join(f.project, 'result.txt'), 'utf8')).toBe('finished\n');
    expect(
      (await store.listWorkflowEvents(id)).filter(event => event.event_type === 'wait_answered')
    ).toHaveLength(1);
  }, 30_000);
}

test('independent questions survive separate hosts over the store and apply second first', async () => {
  const f = fixture();
  for (const [name, yaml] of Object.entries(multiAttentionWorkflows))
    writeFileSync(join(f.project, '.archon/workflows', `${name}.yaml`), yaml);
  // The questions outlive the host that opened them: each queue read and each answer builds
  // its own file host over the store, so it reads only what the store persisted.
  const started = await workflow(f, ['run', 'questions'], inPlace);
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
    if (item.kind !== 'attention') throw new Error('Expected attention');
    const answered = await workflow(f, ['answer', item.run.id], {
      occurrence: item.run.occurrence,
      choose: [choose],
    });
    expect(answered, answered.output + answered.error).toMatchObject({ code: 0 });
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
