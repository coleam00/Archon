// @archon-test-isolated
/**
 * The resume executor and `workflow wait`, in this process against real SQLite.
 *
 * #3312: with no `archon serve`, the resume executor that owns a run enforces its own
 * durable wait deadline, and an attention wait (no deadline) releases the run to the
 * operator instead of sleeping. Each run starts through `workflow run --no-follow`, run by
 * the in-process executor, and pauses on an attention gate; `continueResumedRun` then owns
 * it. What only a detached owner and a waiter in another process can prove lives in
 * workflow-wait.integration.spec.ts.
 */
import { afterEach, describe, expect, test } from 'bun:test';
import { Database } from 'bun:sqlite';
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { removeTempTree } from '@archon/paths/test-utils';
import { probeRunOwner } from '@archon/core/services/run-live-owner';
import { registerLocalProject } from '@archon/core/handlers/register-local-project';
import { captureWorkflowCommand } from '../test-support/command';
import { route, runRoute } from '../test-support/cli-route';
import { settle } from '../test-support/in-process-executor';
import { spyOnJsonStdout } from '../test-support/workflow-harness-output';
import { continueResumedRun } from './workflow-control';
import { workflowWaitCommand } from './workflow-query';

const cleanupPaths: string[] = [];
afterEach(async () => {
  for (const path of cleanupPaths.splice(0)) await removeTempTree(path);
});

interface Fixture {
  projectRoot: string;
  archonHome: string;
}

function makeFixture(name: string, workflow: string): Fixture {
  const root = mkdtempSync(join(tmpdir(), 'archon-wait-in-process-'));
  cleanupPaths.push(root);
  const projectRoot = join(root, 'project');
  const workflowsDir = join(projectRoot, '.archon', 'workflows');
  mkdirSync(workflowsDir, { recursive: true });
  writeFileSync(join(workflowsDir, `${name}.yaml`), workflow);
  return { projectRoot, archonHome: join(root, 'home') };
}

async function inHost(
  fixture: Fixture,
  command: Parameters<typeof captureWorkflowCommand>[1]
): Promise<void> {
  const result = await captureWorkflowCommand(fixture.archonHome, command);
  if (result.status !== 0) throw new Error(result.output);
}

/**
 * `workflow run --workflow <name> --no-follow` in the fixture's folder project, run to its
 * first pause (or end) by the in-process executor.
 */
async function startRun(fixture: Fixture, name: string): Promise<string> {
  // A suite run inside a workflow node inherits its run identity; no command here may act
  // as that node. A runner may have no USER to name the operator by.
  const env = {
    WORKFLOW_ID: '',
    ARCHON_NODE_EXECUTION: '',
    ARCHON_TRIGGER_HOST: '',
    ARCHON_HOME: fixture.archonHome,
    ARCHON_USER_ID: 'wait-in-process',
  };
  await inHost(fixture, async host => {
    const registered = await registerLocalProject(host.records.codebases, {
      path: fixture.projectRoot,
      folder: true,
      name: 'project',
    });
    if (registered.status !== 'registered') throw new Error('project add refused');
  });
  const started = await runRoute(env, fixture.projectRoot, route.run, [
    ...['workflow', 'run', '--workflow', name, '--project', 'project', '--no-follow'],
    ...['--message', 'wait in process'],
  ]);
  if (started.exitCode !== 0) throw new Error(started.stderr);
  for (const ran of await settle(env, fixture.projectRoot))
    if (ran.exitCode !== 0) throw new Error(ran.stderr);
  return latestRun(fixture).id;
}

/** Start `name`, which pauses on its `gate` attention wait, then resume it in this process. */
async function resumeOwned(fixture: Fixture, name: string): Promise<string> {
  const runId = await startRun(fixture, name);
  expect(latestRun(fixture).status).toBe('paused');
  await inHost(fixture, async host => {
    await continueResumedRun(host, runId);
  });
  return runId;
}

/** The attention gate each durable-wait fixture pauses on before its owner resumes it. */
const GATE = '  - id: gate\n    wait:\n      attention: "Resume me."\n';

function query<T>(fixture: Fixture, sql: string, ...params: string[]): T[] {
  const database = new Database(join(fixture.archonHome, 'archon.db'), { readonly: true });
  try {
    return database.query<T, string[]>(sql).all(...params);
  } finally {
    database.close();
  }
}

function latestRun(fixture: Fixture): { id: string; status: string } {
  const [run] = query<{ id: string; status: string }>(
    fixture,
    'SELECT id, status FROM remote_agent_workflow_runs ORDER BY started_at DESC LIMIT 1'
  );
  if (!run) throw new Error('no run');
  return run;
}

/** A wait node's fixed `{ status, waited_ms }` output: the engine's own record of the wait. */
function nodeOutput(fixture: Fixture, runId: string, nodeId: string): Record<string, unknown> {
  const [row] = query<{ data: string }>(
    fixture,
    `SELECT data FROM remote_agent_workflow_events
     WHERE workflow_run_id = ? AND step_name = ? AND event_type = 'node_completed'`,
    runId,
    nodeId
  );
  if (!row) throw new Error(`${nodeId} did not complete`);
  const data = JSON.parse(row.data) as { structured_output?: unknown; node_output?: unknown };
  const output = data.structured_output ?? data.node_output;
  return (typeof output === 'string' ? JSON.parse(output) : output) as Record<string, unknown>;
}

describe('wait immediately after resume', () => {
  for (const nextPause of [false, true]) {
    test(nextPause
      ? 'reports a new attention pause'
      : 'does not report the cleared pause', async () => {
      const name = 'resume-attention';
      const fixture = makeFixture(
        name,
        `name: ${name}\ndescription: Resume acknowledgement fixture.\nnodes:\n` +
          '  - id: warmup\n    bash: "echo ready"\n' +
          '  - id: old-pause\n    depends_on: [warmup]\n    wait:\n      attention: "First action"\n' +
          (nextPause
            ? '  - id: new-pause\n    depends_on: [old-pause]\n    wait:\n      attention: "Second action"\n'
            : '  - id: finish\n    depends_on: [old-pause]\n    bash: "echo done"\n')
      );
      const runId = await resumeOwned(fixture, name);
      let code = -1;
      let payload: unknown;
      await inHost(fixture, async host => {
        const stdout = spyOnJsonStdout();
        try {
          code = await workflowWaitCommand(host, runId, true, fixture.projectRoot, 30);
          payload = JSON.parse(String(stdout.mock.calls.at(-1)?.[0]));
        } finally {
          stdout.mockRestore();
        }
      });
      expect(code).toBe(0);
      expect(payload).toMatchObject({
        result: 'attention',
        attention: nextPause
          ? { kind: 'attention', nodeId: 'new-pause', message: 'Second action', form: 'message' }
          : { kind: 'terminal', runId, status: 'completed' },
      });
    }, 30_000);
  }
});

describe('a durable wait deadline is enforced by the resume executor that owns the run', () => {
  test('carries one owner through two sequential waits', async () => {
    // One owner has to carry the run through both, so a loop that resumes once and stops
    // leaves the run parked at `wait-two`.
    const fixture = makeFixture(
      'wait-twice',
      'name: wait-twice\ndescription: Two sequential durable waits.\n' +
        'nodes:\n' +
        GATE +
        '  - id: wait-one\n    depends_on: [gate]\n    wait:\n      duration_ms: 200\n' +
        '  - id: wait-two\n    depends_on: [wait-one]\n    wait:\n      duration_ms: 200\n'
    );
    const runId = await resumeOwned(fixture, 'wait-twice');
    expect(latestRun(fixture).status).toBe('completed');
    // The deadline was genuinely waited, and only then did the owner resume the run,
    // in the run's own (headless) conversation rather than a fresh one.
    for (const node of ['wait-one', 'wait-two']) {
      const output = nodeOutput(fixture, runId, node);
      expect(output).toMatchObject({ status: 'satisfied' });
      expect(Number(output.waited_ms)).toBeGreaterThanOrEqual(200);
    }
    expect(
      query(
        fixture,
        "SELECT platform_conversation_id FROM remote_agent_conversations WHERE platform_type = 'cli'"
      )
    ).toEqual([]);
  }, 30_000);

  test('expires an event wait by its deadline and finishes the run', async () => {
    const fixture = makeFixture(
      'wait-event',
      'name: wait-event\ndescription: Durable event wait fixture.\n' +
        'nodes:\n' +
        GATE +
        '  - id: checks\n    depends_on: [gate]\n    wait:\n      event: checks.complete\n      deadline_ms: 50\n'
    );
    const runId = await resumeOwned(fixture, 'wait-event');
    expect(latestRun(fixture).status).toBe('completed');
    const output = nodeOutput(fixture, runId, 'checks');
    expect(output).toMatchObject({ status: 'expired', event: 'checks.complete' });
    expect(Number(output.waited_ms)).toBeGreaterThanOrEqual(50);
  }, 30_000);

  test('leaves an attention wait for the operator and releases its owner', async () => {
    const fixture = makeFixture(
      'wait-attention',
      'name: wait-attention\ndescription: Durable attention wait fixture.\n' +
        'nodes:\n' +
        GATE +
        '  - id: await-operator\n    depends_on: [gate]\n    wait:\n      attention: "Do the outside action, then resume."\n'
    );
    // An attention wait has no deadline, so the resume executor returns rather than
    // sleeping, and nothing is left that could advance the run: that keeps a human
    // decision out of the continuation loop.
    const runId = await resumeOwned(fixture, 'wait-attention');
    expect(latestRun(fixture).status).toBe('paused');
    await inHost(fixture, async () => {
      expect(await probeRunOwner(runId)).toBe('absent');
    });
  }, 30_000);
});
