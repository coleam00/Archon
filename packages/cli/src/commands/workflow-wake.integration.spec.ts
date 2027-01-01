// @archon-test-isolated
/**
 * A cold continuation host: `workflow wake`, `signal` and `answer` continue a
 * run another host paused, from the store and the run's captured workflow source alone.
 *
 * The seed pauses a run with its own engine and owner, then rewrites the live workflow
 * file, so a continuation that read the live file instead of the captured source would
 * run `changed` and never write the marker. Every pass runs in this process against real
 * SQLite. Only `wake --watch` keeps a process: its recurring passes and its SIGTERM handling are the proof.
 */
import { afterEach, describe, expect, spyOn, test } from 'bun:test';
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { execFileSync, spawnSync } from 'node:child_process';
import { generateKeyPairSync } from 'node:crypto';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { removeTempTree } from '@archon/paths/test-utils';
import { loadConfig } from '@archon/core/config/config-loader';
import { createCodebase } from '@archon/core/db/codebases';
import {
  create as registerCheckout,
  updateMetadata as updateCheckoutMetadata,
  withCheckoutRemoval,
} from '@archon/core/db/isolation-environments';
import { getDatabase } from '@archon/core/db/connection';
import { saveCredential, setDefault } from '@archon/core/db/named-credentials';
import { saveUserGithubToken } from '@archon/core/db/user-github-token-store';
import { getOrCreateConversation } from '@archon/core/db/conversations';
import { findOrCreateUserByPlatformIdentity } from '@archon/core/db/users';
import { startRunLiveOwner } from '@archon/core/services/run-live-owner';
import { HeadlessPlatform } from '@archon/core/workflows/headless-platform';
import { createWorkflowDeps } from '@archon/core/workflows/store-adapter';
import * as git from '@archon/git';
import { toBranchName } from '@archon/git';
import { WORKTREE_REMOVAL_OWNER } from '@archon/isolation/types';
import { currentProcessOwner } from '@archon/paths/process-owner';
import { InProcessWorkflowEngine } from '@archon/workflows/in-process-engine';
import { prepareWorkflowSource } from '@archon/workflows/run-source';
import { discoverWorkflowsWithConfig } from '@archon/workflows/workflow-discovery';
import { captureCli, captureWorkflowCommand } from '../test-support/command';
import { spyOnJsonStdout } from '../test-support/workflow-harness-output';
import { continueResumedRun } from './workflow-control';
import { operatorOperationCommand } from './operator-operations';
import { workflowContinuationCommand } from './workflow-continuations';
import { readArchonDb, writeArchonDb } from '../test-support/archon-db';

const roots: string[] = [];
const children = new Set<Bun.Subprocess>();
afterEach(async () => {
  for (const child of children) {
    child.kill();
    await child.exited;
  }
  children.clear();
  for (const root of roots.splice(0)) await removeTempTree(root);
});
const cli = resolve(import.meta.dir, '../cli.ts');
interface Fixture {
  root: string;
  project: string;
  home: string;
}
interface RunRow {
  id: string;
  status: string;
  metadata: string;
  conversation_id: string;
  codebase_id: string | null;
  user_id: string | null;
}
const HOST_ENV = { TOKEN_ENCRYPTION_KEY: 'ab'.repeat(32) };
const FROZEN = 'frozen-original-input-original-config\n';

function row(f: Fixture): RunRow {
  return readArchonDb(f.home, db => {
    const run = db
      .query<RunRow, []>(
        'SELECT * FROM remote_agent_workflow_runs ORDER BY started_at DESC LIMIT 1'
      )
      .get();
    if (!run) throw new Error('no run');
    return run;
  });
}

/** Run one command in this process with a fresh CLI host, capturing its `--json` documents. */
async function command(
  f: Fixture,
  run: (host: Parameters<Parameters<typeof captureWorkflowCommand>[1]>[0]) => Promise<number>,
  env: NodeJS.ProcessEnv = {}
): Promise<{ exitCode: number; docs: Record<string, unknown>[]; stderr: string }> {
  let exitCode = -1;
  const docs: Record<string, unknown>[] = [];
  const captured = await captureWorkflowCommand(
    f.home,
    async host => {
      const stdout = spyOnJsonStdout();
      try {
        exitCode = await run(host);
      } finally {
        for (const [chunk] of stdout.mock.calls)
          docs.push(JSON.parse(String(chunk)) as Record<string, unknown>);
        stdout.mockRestore();
      }
    },
    { ...HOST_ENV, ...env }
  );
  expect(captured.status, captured.stderr).toBe(0);
  return { exitCode, docs, stderr: captured.stderr };
}

async function wake(
  f: Fixture,
  env: NodeJS.ProcessEnv = {}
): Promise<{ exitCode: number; doc: Record<string, unknown> }> {
  const { exitCode, docs, stderr } = await command(
    f,
    host => workflowContinuationCommand(host, [], { json: true }),
    env
  );
  expect(docs, stderr).toHaveLength(1);
  return { exitCode, doc: docs[0] ?? {} };
}

function setMetadata(f: Fixture, path: string, value: string): void {
  writeArchonDb(f.home, db =>
    db.run(`UPDATE remote_agent_workflow_runs SET metadata = json_set(metadata, '${path}', ?)`, [
      value,
    ])
  );
}

/** Make the paused wait due now, instead of sleeping until its recorded deadline. */
function makeDue(f: Fixture): void {
  setMetadata(f, '$.wait.resumeAt', new Date(Date.now() - 1000).toISOString());
}

/**
 * `first` is the body of the paused first node; `second` an optional node between it and finish;
 * `head` optional workflow-level lines; `beforeStart` runs on the install before the run starts.
 */
async function seed(
  first: string,
  second = '',
  head = '',
  beforeStart: () => Promise<void> = async () => undefined
): Promise<Fixture> {
  // Canonical, so the CLI's project lookup from the project directory finds the codebase.
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'archon-cold-wake-')));
  roots.push(root);
  const project = join(root, 'project');
  const home = join(root, 'home');
  mkdirSync(join(project, '.archon/workflows'), { recursive: true });
  // Conversations need a configured default provider.
  mkdirSync(home);
  writeFileSync(join(home, 'config.yaml'), 'defaultAssistant: claude\n');
  const workflowPath = join(project, '.archon/workflows/cold.yaml');
  writeFileSync(
    workflowPath,
    `name: cold\ndescription: cold continuation\nprovider: claude\n${head}inputs:\n  proof:\n    required: true\nnodes:\n  - id: first\n${first}\n${second}  - id: finish\n    depends_on: [${second ? 'second' : 'first'}]\n    bash: echo "frozen-$INPUTS_PROOF-$WAKE_CONFIG_PROOF" >> marker\n`
  );
  const fixture = { root, project, home };
  await command(fixture, async () => {
    await beforeStart();
    const codebase = await createCodebase({ name: 'cold', default_cwd: project, kind: 'folder' });
    const user = await findOrCreateUserByPlatformIdentity('cli', 'cold-operator');
    const conversation = await getOrCreateConversation(
      'cli',
      'cold-fixture',
      codebase.id,
      undefined,
      user.id
    );
    const deps = createWorkflowDeps();
    const source = await prepareWorkflowSource(deps, { sourceRoot: project });
    const discovery = await discoverWorkflowsWithConfig(project, loadConfig, source.roots);
    const workflow = discovery.workflows.find(entry => entry.workflow.name === 'cold')?.workflow;
    if (!workflow) throw new Error(JSON.stringify(discovery.errors));
    // The seed's owner closes before any continuation, as the seeding process exiting did.
    const owner = await startRunLiveOwner(source.runId);
    try {
      const result = await new InProcessWorkflowEngine(deps).submit({
        platform: new HeadlessPlatform(),
        conversationId: conversation.id,
        origin: { conversationId: conversation.id, userId: user.id },
        cwd: project,
        workflow,
        userMessage: 'original request',
        options: {
          codebaseId: codebase.id,
          preparedSource: source,
          inputs: { proof: 'original-input' },
          runConfig: {
            layer: { envVars: { WAKE_CONFIG_PROOF: 'original-config' } },
            source: { kind: 'cli', label: 'cold-fixture' },
          },
        },
      });
      if (!('paused' in result)) throw new Error(JSON.stringify(result));
    } finally {
      await owner.close();
    }
    return 0;
  });
  expect(row(fixture).status).toBe('paused');
  writeFileSync(workflowPath, 'name: changed\nnodes:\n  - id: fail\n    bash: exit 1\n');
  return fixture;
}
function metadata(f: Fixture): {
  wait: { resumeAt: string; pauseId: string; signaledAt?: string; payload?: unknown };
  continuation_retry_at?: string;
  continuation_given_up?: { reason?: string };
  continuation_refused?: { message: string };
  scheduled_resume?: unknown;
  workflow_source: { root: string };
  stop_reason?: { reason: string };
} {
  return JSON.parse(row(f).metadata) as ReturnType<typeof metadata>;
}

/** Run `act` against the fixture's store, as a command of this host would reach it. */
async function inStore<T>(f: Fixture, act: () => Promise<T>): Promise<T> {
  let result: T | undefined;
  await command(f, async () => {
    result = await act();
    return 0;
  });
  return result as T;
}

/** A worktree of the run's project, on the branch `moveToCheckout` records. */
function linkedWorktree(f: Fixture): string {
  const worktree = join(f.root, 'worktree');
  const git = (...args: string[]) => execFileSync('git', args, { cwd: f.project });
  git('init', '-q');
  git('config', 'user.name', 'Test');
  git('config', 'user.email', 'test@example.com');
  git('config', 'commit.gpgsign', 'false');
  git('commit', '-q', '--allow-empty', '-m', 'seed');
  git('worktree', 'add', '-q', '-b', 'removed', worktree);
  return worktree;
}

/** Register `path` as a worktree of the run's project and make it the run's checkout. */
function moveToCheckout(f: Fixture, path: string): ReturnType<typeof registerCheckout> {
  return inStore(f, async () => {
    const { id, codebase_id } = row(f);
    if (codebase_id === null) throw new Error('the seeded run has no codebase');
    await getDatabase().query(
      'UPDATE remote_agent_workflow_runs SET working_path = $1 WHERE id = $2',
      [path, id]
    );
    return registerCheckout({
      codebase_id,
      workflow_type: 'task',
      workflow_id: 'removed',
      working_path: path,
      branch_name: toBranchName('removed'),
    });
  });
}

/** Put a deferred continuation's retry time in the past, instead of sleeping until it. */
function pastRetry(f: Fixture): void {
  setMetadata(f, '$.continuation_retry_at', new Date(Date.now() - 1000).toISOString());
}

/** What `workflow attention` lists for the fixture's run. */
async function attention(f: Fixture): Promise<unknown[]> {
  const env = { ...process.env, ...HOST_ENV, ARCHON_HOME: f.home };
  const { stdout } = await captureCli(['workflow', 'attention', '--all', '--json'], env);
  const { items } = JSON.parse(stdout) as { items: { run?: { id: string } }[] };
  return items.filter(item => item.run?.id === row(f).id);
}

/** The structured output node `nodeId` of the fixture's run completed with. */
function nodeOutput(f: Fixture, nodeId: string): unknown {
  return readArchonDb(f.home, db => {
    const data = db
      .query<{ data: string }, [string]>(
        "SELECT data FROM remote_agent_workflow_events WHERE event_type = 'node_completed' AND step_name = ? ORDER BY created_at DESC LIMIT 1"
      )
      .get(nodeId)?.data;
    if (data === undefined) return undefined;
    const { node_output: output } = JSON.parse(data) as { node_output?: unknown };
    return typeof output === 'string' ? (JSON.parse(output) as unknown) : output;
  });
}

function events(f: Fixture, type: string): number {
  return readArchonDb(f.home, db => {
    return (
      db
        .query<{ count: number }, [string]>(
          'SELECT COUNT(*) AS count FROM remote_agent_workflow_events WHERE event_type = ?'
        )
        .get(type)?.count ?? 0
    );
  });
}

/** Start `workflow wake --watch` on the fixture: its process, its stderr and its next pass report. */
function startWatch(f: Fixture) {
  const child = Bun.spawn([process.execPath, cli, 'workflow', 'wake', '--watch', '--json'], {
    cwd: f.root,
    env: {
      ...process.env,
      ...HOST_ENV,
      ARCHON_HOME: f.home,
      DATABASE_URL: '',
      ARCHON_TELEMETRY_DISABLED: '1',
      LOG_LEVEL: 'silent',
    },
    stdout: 'pipe',
    stderr: 'pipe',
  });
  children.add(child);
  const stderr = new Response(child.stderr).text();
  const reader = child.stdout.getReader();
  const decoder = new TextDecoder();
  let pending = '';
  const readPass = async (): Promise<{ accepted: number }> => {
    while (!pending.includes('\n')) {
      const chunk = await reader.read();
      if (chunk.done) throw new Error('Watcher stdout ended before the next wake report');
      pending += decoder.decode(chunk.value, { stream: true });
    }
    const end = pending.indexOf('\n');
    const line = pending.slice(0, end);
    pending = pending.slice(end + 1);
    const parsed: Record<string, unknown> = JSON.parse(line);
    // The watch writes other reports beside its passes (retention, engine unknown,
    // observe); only a pass report carries a numeric `accepted`.
    const { accepted } = parsed;
    return typeof accepted === 'number' ? { accepted } : readPass();
  };
  return { child, stderr, readPass };
}

/** End the watch as an operator does; only POSIX can prove the handler exits cleanly. */
async function stopWatch({ child }: ReturnType<typeof startWatch>): Promise<void> {
  child.kill('SIGTERM');
  const exitCode = await child.exited;
  // Windows has no catchable SIGTERM: Bun terminates the child outright (143).
  if (process.platform !== 'win32') expect(exitCode).toBe(0);
  children.delete(child);
}

describe('cold CLI continuation host', () => {
  test('a pass whose drain fails prints one failed result naming the trigger file', async () => {
    const root = realpathSync(mkdtempSync(join(tmpdir(), 'archon-wake-drain-')));
    roots.push(root);
    const home = join(root, 'home');
    mkdirSync(join(home, 'triggers'), { recursive: true });
    writeFileSync(join(home, 'triggers', 'bad.json'), '{ not json');
    const output = await wake({ root, project: root, home });
    expect(output.exitCode).toBe(1);
    expect(output.doc).toMatchObject({
      ok: false,
      action: 'wake',
      drainErrors: [expect.stringContaining('bad.json')],
    });
  }, 30_000);

  test('two concurrent passes wake a due wait once using captured source', async () => {
    const f = await seed('    wait:\n      duration_ms: 1000');
    const original = row(f);
    expect(original.user_id).toBeString();
    makeDue(f);
    // Two passes on one store. The race between two connections is the resume CAS's own
    // proof (core/src/db/workflows.resume-cas.integration.test.ts).
    const { docs, stderr } = await command(f, async host => {
      const codes = await Promise.all([
        workflowContinuationCommand(host, [], { json: true }),
        workflowContinuationCommand(host, [], { json: true }),
      ]);
      expect(codes).toEqual([0, 0]);
      return 0;
    });
    expect(docs, stderr).toHaveLength(2);
    expect(docs.reduce((sum, batch) => sum + Number(batch.accepted), 0)).toBe(1);
    expect(row(f)).toMatchObject({
      id: original.id,
      status: 'completed',
      conversation_id: original.conversation_id,
      user_id: original.user_id,
    });
    expect(readFileSync(join(f.project, 'marker'), 'utf8')).toBe(FROZEN);
    expect(events(f, 'workflow_completed')).toBe(1);
    expect((await wake(f)).doc.accepted).toBe(0);
  }, 30_000);

  test('a missing directory is retried until its worktree record is retired, then given up once', async () => {
    const f = await seed('    wait:\n      duration_ms: 1000');
    makeDue(f);
    const checkout = await moveToCheckout(f, join(f.root, 'removed-worktree'));

    const first = await wake(f);
    expect(first.exitCode).toBe(0);
    expect(first.doc.outcomes).toMatchObject([{ kind: 'checkout_missing' }]);
    expect(metadata(f).continuation_given_up).toBeUndefined();

    await inStore(f, () =>
      withCheckoutRemoval(checkout, { force: true }, markDestroyed => markDestroyed())
    );
    pastRetry(f);
    expect((await wake(f)).doc.outcomes).toMatchObject([{ kind: 'failed' }]);
    expect(metadata(f).continuation_given_up).toMatchObject({ reason: 'checkout_gone' });
    pastRetry(f);
    expect((await wake(f)).doc.outcomes).toEqual([]);
  }, 30_000);

  for (const missing of ['directory', 'source'] as const) {
    test(`a run whose worktree is being removed is retried with its ${missing} missing, and continues if the removal fails`, async () => {
      const f = await seed('    wait:\n      duration_ms: 1000');
      makeDue(f);
      const worktree = linkedWorktree(f);
      const checkout = await moveToCheckout(f, worktree);
      const lost = missing === 'directory' ? worktree : metadata(f).workflow_source.root;
      renameSync(lost, `${lost}-away`);
      await inStore(f, () =>
        updateCheckoutMetadata(checkout.id, { [WORKTREE_REMOVAL_OWNER]: currentProcessOwner })
      );

      // One pass more than the three failed source reads a host gives up after.
      for (let pass = 0; pass < 4; pass += 1) {
        pastRetry(f);
        expect((await wake(f)).doc.outcomes).toMatchObject([
          { kind: 'failed', error: expect.stringContaining('is being removed') },
        ]);
        expect(metadata(f).continuation_given_up).toBeUndefined();
      }

      renameSync(`${lost}-away`, lost);
      await inStore(f, () =>
        getDatabase().query(
          "UPDATE remote_agent_isolation_environments SET metadata = '{}' WHERE id = $1",
          [checkout.id]
        )
      );
      pastRetry(f);
      expect((await wake(f)).doc.accepted).toBe(1);
      expect(row(f).status).toBe('completed');
    }, 30_000);
  }

  test('a run whose worktree lost its link is listed in attention with the repair, and a later pass continues it', async () => {
    const f = await seed('    wait:\n      duration_ms: 1000');
    makeDue(f);
    const worktree = linkedWorktree(f);
    await moveToCheckout(f, worktree);
    rmSync(join(worktree, '.git'));
    const repair = expect.stringContaining(`git worktree repair ${worktree}`);
    expect((await wake(f)).doc.outcomes).toMatchObject([
      { kind: 'checkout_unlinked', message: repair },
    ]);
    expect(row(f).status).toBe('paused');
    expect(await attention(f)).toMatchObject([
      {
        kind: 'unreadable',
        reason: 'checkout_unlinked',
        cause: repair,
        moves: [{ action: 'resume' }, { action: 'abandon' }],
      },
    ]);

    // Git restores a missing link and still exits 1.
    spawnSync('git', ['worktree', 'repair', worktree], { cwd: f.project });
    pastRetry(f);
    expect((await wake(f)).doc.accepted).toBe(1);
    expect(row(f).status).toBe('completed');
    expect(await attention(f)).toEqual([]);
  }, 30_000);

  test('a run whose directory is missing is listed in attention, and a later pass continues it once the directory is back', async () => {
    const f = await seed('    wait:\n      duration_ms: 1000');
    makeDue(f);
    const worktree = linkedWorktree(f);
    await moveToCheckout(f, worktree);
    renameSync(worktree, `${worktree}-away`);

    await wake(f);
    expect(row(f).status).toBe('paused');
    expect(await attention(f)).toMatchObject([
      {
        kind: 'unreadable',
        reason: 'checkout_missing',
        detail: expect.stringContaining(worktree),
        cause: expect.stringContaining(worktree),
        moves: [{ action: 'abandon' }],
      },
    ]);

    renameSync(`${worktree}-away`, worktree);
    pastRetry(f);
    expect((await wake(f)).doc.accepted).toBe(1);
    expect(row(f).status).toBe('completed');
    expect(await attention(f)).toEqual([]);
  }, 30_000);

  test.each(['paused', 'failed'] as const)(
    'a %s run whose worktree git could not check in time is left as it is and continued by a later pass',
    async status => {
      const f = await seed('    wait:\n      duration_ms: 1000');
      await moveToCheckout(f, linkedWorktree(f));
      const scheduled = {
        reason: 'quota',
        resumeAt: '2026-08-24T11:00:00.000Z',
        deadlineAt: '2026-08-25T11:00:00.000Z',
        attempt: 1,
        maxAttempts: 2,
        error: 'usage limit reached',
      };
      if (status === 'paused') makeDue(f);
      else
        writeArchonDb(f.home, db =>
          db.run(
            "UPDATE remote_agent_workflow_runs SET status = 'failed', metadata = json_set(json_remove(metadata, '$.wait'), '$.scheduled_resume', json(?))",
            [JSON.stringify(scheduled)]
          )
        );
      const execute = git.execFileAsync;
      const stuck = spyOn(git, 'execFileAsync').mockImplementation(async (...call) => {
        if (call[1].includes('--git-common-dir')) throw new git.GitFailure('timeout', 'timed out');
        return execute(...call);
      });
      try {
        expect((await wake(f)).doc.outcomes).toMatchObject([
          { kind: 'failed', error: expect.stringContaining('timed out') },
        ]);
      } finally {
        stuck.mockRestore();
      }
      expect(row(f).status).toBe(status);
      expect(metadata(f).continuation_refused).toBeUndefined();
      if (status === 'failed') expect(metadata(f).scheduled_resume).toEqual(scheduled);

      pastRetry(f);
      expect((await wake(f)).doc.accepted).toBe(1);
    },
    30_000
  );

  // The link is the run's one reference to its shared store entry and is never recreated, so
  // a resume that finds either gone fails the run rather than leave it paused.
  test('a resume by hand fails a run whose source link is gone, and says why', async () => {
    const f = await seed('    wait:\n      duration_ms: 60000');
    const { id } = row(f);
    const link = metadata(f).workflow_source.root;
    rmSync(link);

    const resumed = await command(f, host =>
      operatorOperationCommand(host, 'runResume', { run: id }, true, process.env)
    );

    expect(resumed.exitCode).toBe(2);
    expect(resumed.docs).toMatchObject([
      {
        ok: false,
        refusal: {
          code: 'source_unavailable',
          final: true,
          message: expect.stringContaining(
            `link to its stored workflow source, ${link}, is missing`
          ),
          restartCommand: `archon workflow restart --run ${id}`,
        },
      },
    ]);
    expect(row(f).status).toBe('failed');
    expect(metadata(f).stop_reason).toEqual({ reason: 'source_unavailable' });
  }, 30_000);

  test('a wake fails a due run whose stored source entry is gone at once, and never lists it again', async () => {
    const f = await seed('    wait:\n      duration_ms: 1000');
    makeDue(f);
    const entry = realpathSync(metadata(f).workflow_source.root);
    // Within its own parent: a sealed directory cannot move to another one.
    renameSync(entry, `${entry}-away`);

    expect((await wake(f)).doc.outcomes).toMatchObject([
      { kind: 'failed', error: expect.stringContaining(`${entry} is missing`) },
    ]);
    expect(row(f).status).toBe('failed');
    expect(metadata(f).stop_reason).toEqual({ reason: 'source_unavailable' });
    expect(metadata(f).continuation_given_up).toBeUndefined();
    expect((await wake(f)).doc.outcomes).toEqual([]);
  }, 30_000);

  for (const { form, options, refused, choose, reads, recorded } of [
    {
      form: 'message',
      options: '',
      refused: ['approve'],
      choose: [],
      reads: 'text',
      recorded: 'ship it',
    },
    {
      form: 'approval',
      options: '',
      refused: ['maybe'],
      choose: ['reject'],
      reads: 'decision',
      recorded: 'reject',
    },
    {
      form: 'select',
      options: '\n      options:\n        - { id: use-main }\n        - { id: use-dev }',
      refused: ['use-main', 'use-dev'],
      choose: ['use-dev'],
      reads: 'decision',
      recorded: 'use-dev',
    },
    {
      form: 'multi_select',
      options: '\n      options:\n        - { id: lint }\n        - { id: test }',
      refused: ['build'],
      choose: ['lint', 'test'],
      reads: 'decisions',
      recorded: '["lint","test"]',
    },
  ]) {
    test(`a ${form} attention answer is refused when undeclared, then continued by the next wake`, async () => {
      const f = await seed(
        `    wait:\n      attention: Decide\n      form: ${form}${options}`,
        `  - id: second\n    depends_on: [first]\n    bash: answer=$first.output.${reads}; printf '%s\\n' "$answer" >> answer\n`
      );
      const id = row(f).id;
      const occurrence = metadata(f).wait.pauseId;
      const answer = (pause: string, chosen: string[], text?: string) =>
        command(f, host =>
          operatorOperationCommand(
            host,
            'attentionAnswer',
            { ref: `${id}:${pause}`, choose: chosen, ...(text === undefined ? {} : { text }) },
            true,
            process.env
          )
        );
      // A refused `--json` answer reports `ok: false` with its typed refusal.
      const bad = await answer(occurrence, refused);
      expect(bad.docs).toMatchObject([{ ok: false, refusal: { code: 'answer_invalid' } }]);
      expect(bad.exitCode).toBe(2);
      const stale = await answer('stale', choose);
      expect(stale.docs).toMatchObject([
        { ok: false, refusal: { code: 'item_moved', movedTo: `${id}:${occurrence}` } },
      ]);
      expect(stale.exitCode).toBe(2);
      expect(row(f).status).toBe('paused');
      expect(events(f, 'wait_answered')).toBe(0);

      const answered = await answer(occurrence, choose, 'ship it');
      expect(answered.exitCode, JSON.stringify(answered.docs)).toBe(0);
      expect(row(f).status).toBe('paused');
      expect(events(f, 'wait_answered')).toBe(1);
      const woken = await wake(f);
      expect(woken.exitCode).toBe(0);
      expect(woken.doc.accepted).toBe(1);
      expect(row(f).status).toBe('completed');
      expect(readFileSync(join(f.project, 'answer'), 'utf8')).toBe(`${recorded}\n`);
    }, 60_000);
  }

  test('signals an event wait by its ref and continues it at once, and refuses the stale ref', async () => {
    const f = await seed(
      '    wait:\n      event: ready\n      deadline_ms: 60000',
      '  - id: second\n    depends_on: [first]\n    wait:\n      event: ready\n      deadline_ms: 60000\n'
    );
    const id = row(f).id;
    const first = `${id}:${metadata(f).wait.pauseId}`;
    const input = (ref: string) => {
      const file = join(f.root, 'signal.json');
      writeFileSync(file, JSON.stringify({ ref, data: { answer: 42 } }));
      return file;
    };
    // Through the CLI's own argument parsing and dispatch, as an operator types it.
    const a = await captureCli(
      ['workflow', 'signal', '--data-file', input(first), '--json', '--cwd', f.project],
      { ARCHON_HOME: f.home, ...HOST_ENV }
    );
    expect(a.status, a.output).toBe(0);
    expect(JSON.parse(a.stdout)).toMatchObject({
      ok: true,
      ref: first,
      action: 'signal',
      runId: id,
      event: 'ready',
      // The CLI continued the run itself, to its next wait; no waker was needed.
      continuation: { kind: 'accepted', status: 'paused' },
    });
    // The resumed node read the data as its event's payload.
    expect(nodeOutput(f, 'first')).toMatchObject({
      status: 'satisfied',
      event: 'ready',
      payload: { answer: 42 },
    });
    const second = `${id}:${metadata(f).wait.pauseId}`;
    expect(second).not.toBe(first);
    const signal = (ref: string) =>
      command(f, host =>
        operatorOperationCommand(host, 'waitSignal', { 'data-file': input(ref) }, true, process.env)
      );
    const stale = await signal(first);
    expect(stale.exitCode).toBe(2);
    expect(stale.docs).toMatchObject([
      { ok: false, refusal: { code: 'item_moved', movedTo: second } },
    ]);
    expect(metadata(f).wait.signaledAt).toBeUndefined();
    expect(events(f, 'wait_signaled')).toBe(1);
    const b = await signal(second);
    expect(b.exitCode, b.stderr).toBe(0);
    expect(b.docs).toMatchObject([{ ok: true, continuation: { status: 'completed' } }]);
    expect(row(f).status).toBe('completed');
    expect(events(f, 'wait_signaled')).toBe(2);
  }, 30_000);

  test('a signal stands when its continuation is refused, and reports the refusal beside it', async () => {
    const f = await seed('    wait:\n      event: ready\n      deadline_ms: 60000');
    setMetadata(f, '$.isolation', 'container');
    const ref = `${row(f).id}:${metadata(f).wait.pauseId}`;
    const output = await command(f, host =>
      operatorOperationCommand(host, 'waitSignal', { ref }, true, process.env)
    );
    expect(output.exitCode).toBe(0);
    expect(output.docs).toMatchObject([
      {
        ok: true,
        continuation: { kind: 'unavailable', reason: expect.stringContaining('container') },
      },
    ]);
    expect(row(f).status).toBe('paused');
    expect(metadata(f).wait.signaledAt).toBeString();
  }, 30_000);

  test('watch scans again after an empty pass, wakes a deadline that fell due while it idled, and SIGTERM exits cleanly', async () => {
    // The deadline is ahead at the first pass, so that pass admits nothing; it is made due
    // only after that report. Admitting it therefore needs a later pass after the idle
    // sleep, and the SIGTERM afterwards lands while the watch idles again.
    const f = await seed('    wait:\n      duration_ms: 3600000');
    const watch = startWatch(f);
    const { readPass, stderr } = watch;
    expect(await readPass()).toMatchObject({ accepted: 0 });
    makeDue(f);
    // Observe the report before SIGTERM, which terminates outright on Windows.
    let pass = await readPass();
    while (pass.accepted === 0) pass = await readPass();
    expect(pass.accepted).toBe(1);
    expect(row(f).status).toBe('completed');
    await stopWatch(watch);
    expect(await stderr).not.toContain('fatal');
    expect(readFileSync(join(f.project, 'marker'), 'utf8')).toBe(FROZEN);
  }, 30_000);

  test('watch expires a question nobody answered, once, and the run takes the expired route', async () => {
    const f = await seed(
      '    wait:\n      attention: Ship it?\n      form: approval\n      deadline_ms: 3000',
      `  - id: second\n    depends_on: [first]\n    when: "$first.output.decision == 'expired'"\n    bash: echo reminded >> reminded\n`
    );
    const watch = startWatch(f);
    let accepted = 0;
    while (accepted === 0) accepted = (await watch.readPass()).accepted;
    // A later pass finds nothing left to expire.
    expect((await watch.readPass()).accepted).toBe(0);
    await stopWatch(watch);
    expect(row(f).status).toBe('completed');
    expect(readFileSync(join(f.project, 'reminded'), 'utf8')).toBe('reminded\n');
    const answers = readArchonDb(f.home, db =>
      db
        .query<{ data: string }, []>(
          "SELECT data FROM remote_agent_workflow_events WHERE event_type = 'wait_answered'"
        )
        .all()
    );
    expect(answers.map(({ data }) => JSON.parse(data) as unknown)).toEqual([
      { via: 'engine', occurrence: expect.any(String), answer: { decision: 'expired', text: '' } },
    ]);
    expect(events(f, 'wait_expired')).toBe(1);
  }, 60_000);
});

/** An install where users connect their own GitHub account. */
const perUserEnv = {
  GITHUB_APP_ID: '1',
  GITHUB_APP_PRIVATE_KEY: generateKeyPairSync('rsa', {
    modulusLength: 2048,
    privateKeyEncoding: { type: 'pkcs1', format: 'pem' },
    publicKeyEncoding: { type: 'pkcs1', format: 'pem' },
  }).privateKey,
};

describe('a run whose login cannot be used', () => {
  /** The stored login as written, or one that cannot be read, which a check calls unusable. */
  const storedLogin = (f: Fixture): string =>
    readArchonDb(
      f.home,
      db =>
        db
          .query<{ key: string }, []>(
            'SELECT api_key_encrypted AS key FROM remote_agent_credentials'
          )
          .get()?.key ?? ''
    );
  const storeLogin = (f: Fixture, key: string): void => {
    writeArchonDb(f.home, db =>
      db.run('UPDATE remote_agent_credentials SET api_key_encrypted = ?', [key])
    );
  };
  const runs = (f: Fixture): unknown[] =>
    readArchonDb(f.home, db => db.query('SELECT * FROM remote_agent_workflow_runs').all());
  /** A due run with an AI node it never reaches: the login is checked for the whole workflow. */
  async function dueRun(): Promise<Fixture> {
    const f = await seed(
      '    wait:\n      duration_ms: 1000',
      '  - id: second\n    depends_on: [first]\n    when: "$first.output == \'never\'"\n    prompt: hi\n',
      '',
      async () => {
        await saveCredential({ vendor: 'anthropic', name: 'work', kind: 'api_key', apiKey: 'key' });
        await setDefault({ vendor: 'anthropic', projectKey: null, name: 'work', setBy: 'op' });
      }
    );
    makeDue(f);
    return f;
  }
  const spawnCli = (f: Fixture, ...args: string[]) =>
    spawnSync(process.execPath, [cli, 'workflow', ...args, '--json'], {
      encoding: 'utf8',
      cwd: f.project,
      env: { ...process.env, ...HOST_ENV, ARCHON_HOME: f.home },
    });

  test('is left as it is by a resume and by a wake pass, shown with the reason, and goes on once it works', async () => {
    const f = await dueRun();
    const before = runs(f);
    const login = storedLogin(f);
    storeLogin(f, 'unreadable');

    const resumed = spawnCli(f, 'resume', '--run', row(f).id);
    expect(resumed.status, resumed.stderr).toBe(2);
    const { ok, refusal } = JSON.parse(resumed.stdout) as {
      ok: boolean;
      refusal: { code: string; final: boolean; message: string };
    };
    expect(ok).toBe(false);
    expect(refusal).toMatchObject({ code: 'ai_not_ready', final: false });
    expect(refusal.message).toContain("vendor 'anthropic'");
    expect(runs(f)).toEqual(before);

    const reason = refusal.message;
    expect((await wake(f)).doc.outcomes).toMatchObject([{ kind: 'ai_not_ready', message: reason }]);
    expect(row(f).status).toBe('paused');
    expect(events(f, 'workflow_unpaused')).toBe(0);
    const attention = (): { items: unknown[] } =>
      JSON.parse(spawnCli(f, 'attention', '--all').stdout) as { items: unknown[] };
    expect(attention().items).toMatchObject([
      { kind: 'unreadable', reason: 'ai_not_ready', cause: reason },
    ]);

    storeLogin(f, login);
    pastRetry(f);
    expect((await wake(f)).doc.accepted).toBe(1);
    expect(row(f).status).toBe('completed');
    expect(attention().items).toEqual([]);
  }, 60_000);
});

describe('a run whose workflow requires a GitHub connection', () => {
  /** A due run of `cold-operator` (A). */
  async function dueRun(): Promise<Fixture> {
    const f = await seed('    wait:\n      duration_ms: 1000', '', 'requires: [github]\n');
    makeDue(f);
    return f;
  }
  const connect = (f: Fixture, name: string): Promise<void> =>
    inStore(f, async () => {
      const user = await findOrCreateUserByPlatformIdentity('cli', name);
      const githubUserId = name === 'cold-operator' ? 1 : 2;
      await saveUserGithubToken({
        userId: user.id,
        githubUserId,
        githubLogin: name,
        accessToken: 'gho_test',
      });
    });
  /** Continue the run as `by`: its refusal, or undefined when it went on. */
  async function continueBy(f: Fixture, by: string): Promise<string | undefined> {
    if (by === 'wake') {
      pastRetry(f);
      const [outcome] = (await wake(f, perUserEnv)).doc.outcomes as {
        kind: string;
        message?: string;
      }[];
      return outcome?.kind === 'requirement_unmet' ? outcome.message : undefined;
    }
    let refusal: string | undefined;
    await command(
      f,
      async host => {
        await continueResumedRun(host, row(f).id).catch((error: Error) => {
          refusal = error.message;
        });
        return 0;
      },
      { ...perUserEnv, ARCHON_USER_ID: by }
    );
    return refusal;
  }

  test.each(['wake', 'cold-operator', 'other-operator'])(
    "continued by %s, it goes on by its own user's connection alone",
    async by => {
      const f = await dueRun();
      await connect(f, 'other-operator');
      const refusal = await continueBy(f, by);
      expect(refusal).toContain(`the user it runs as ('${String(row(f).user_id)}')`);
      expect(row(f).status).toBe('paused');
      expect(events(f, 'workflow_unpaused')).toBe(0);

      await connect(f, 'cold-operator');
      expect(await continueBy(f, by)).toBeUndefined();
      expect(row(f).status).toBe('completed');
      expect(metadata(f).continuation_refused).toBeUndefined();
    },
    30_000
  );

  test("an unconnected resumer continues a connected user's run", async () => {
    const f = await dueRun();
    await connect(f, 'cold-operator');
    expect(await continueBy(f, 'other-operator')).toBeUndefined();
    expect(row(f).status).toBe('completed');
  }, 30_000);

  test('a refused pass is listed once in attention, with the reason the command prints', async () => {
    const f = await dueRun();
    const reason = await continueBy(f, 'wake');
    expect(metadata(f).continuation_refused).toMatchObject({ message: reason });
    const env = { ...process.env, ...HOST_ENV, ...perUserEnv, ARCHON_HOME: f.home };
    const listed = await captureCli(['workflow', 'attention', '--all', '--json'], env);
    const { items } = JSON.parse(listed.stdout) as { items: { run?: { id: string } }[] };
    expect(items.filter(item => item.run?.id === row(f).id)).toMatchObject([
      { kind: 'unreadable', reason: 'requirement_unmet', detail: reason },
    ]);

    // Real processes: the refusal comes back from the detached owner over its receipt.
    const resume = async (...flags: string[]) => {
      const child = Bun.spawn(
        [process.execPath, cli, 'workflow', 'resume', '--run', row(f).id, ...flags],
        {
          cwd: f.project,
          env: { ...env, DATABASE_URL: '', ARCHON_TELEMETRY_DISABLED: '1' },
          stdout: 'pipe',
          stderr: 'pipe',
        }
      );
      const [stdout, stderr, code] = await Promise.all([
        new Response(child.stdout).text(),
        new Response(child.stderr).text(),
        child.exited,
      ]);
      return { stdout, stderr, code };
    };
    const [text, json] = [await resume(), await resume('--json')];
    // 2 is `runResume`'s exit for a refusal, as for the missing source above.
    expect([text.code, json.code]).toEqual([2, 2]);
    expect(text.stderr).toContain(String(reason));
    expect(text.stderr).toContain('archon auth github');
    expect(text.stdout + text.stderr).not.toMatch(/not confirmed|\.log|\n\s+at /);
    expect(JSON.parse(json.stdout)).toMatchObject({
      ok: false,
      refusal: { code: 'requirement_unmet', final: false, message: reason },
    });
    expect(row(f).status).toBe('paused');
  }, 60_000);
});
