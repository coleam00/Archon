/**
 * A scratch ARCHON_HOME with a real SQLite store for the `archon trigger` integration specs,
 * and the ways they drive it: in this process through the command functions
 * (`inProcess`, `fire`, `execute`, `drain`), or across a process boundary (`runProcess`,
 * `detach`). A spec calls `registerTriggerScratch()` once at its top level.
 */
import { afterAll, afterEach, beforeAll, expect } from 'bun:test';
import { Database } from 'bun:sqlite';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { removeTempTree } from '@archon/paths/test-utils';
import type { WorkflowRunStatus } from '@archon/workflows/schemas/workflow-run';
import { requestDetachedRunStop } from '@archon/core/services/run-owner-stop';
import type { WorkflowHost } from '@archon/core/workflows/host-store';
import { HeadlessPlatform } from '@archon/core/workflows/headless-platform';
import { startAdmittedResourceStart } from '@archon/core/workflows/resource-start-host';
import { spawnAdmitted, triggerCommand } from '../commands/trigger';
import { captureWorkflowCommand } from './command';

/** Scratch roots the current test made; removed after it. */
export const tempRoots: string[] = [];
/** Runs a detached owner may still be executing; stopped after the test. */
export const activeRuns = new Set<string>();
const DEADLINE_MS = 15_000;
export const cliPath = resolve(import.meta.dir, '..', 'cli.ts');

// A suite run inside a workflow node inherits its run identity; the in-process commands, and
// the detached owners they start, must not act as that node's caller. Forge credentials from
// the operator's shell must not reach the host either: a GitHub App id without its key fails
// host setup.
const callerEnv: NodeJS.ProcessEnv = {
  WORKFLOW_ID: '',
  ARCHON_NODE_EXECUTION: '',
  GITHUB_TOKEN: '',
  GH_TOKEN: '',
  GITHUB_APP_ID: '',
  GITHUB_APP_PRIVATE_KEY: '',
  GITHUB_APP_PRIVATE_KEY_PATH: '',
};

/**
 * Clears the caller identity for the spec, and after each test stops the detached runs it
 * left in `activeRuns` and removes its `tempRoots`.
 */
export function registerTriggerScratch(): void {
  const savedEnv = Object.fromEntries(Object.keys(callerEnv).map(key => [key, process.env[key]]));
  beforeAll(() => {
    Object.assign(process.env, callerEnv);
  });
  afterAll(() => {
    for (const [key, value] of Object.entries(savedEnv)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  });
  afterEach(async () => {
    for (const runId of activeRuns) {
      try {
        const target = await requestDetachedRunStop(runId);
        await target.stop();
      } catch {
        // A completed execution owner has already removed its endpoint.
      }
    }
    activeRuns.clear();
    for (const root of tempRoots.splice(0)) await removeTempTree(root);
  });
}

export async function waitFor<T>(
  read: () => T | undefined,
  label: string,
  deadlineMs = DEADLINE_MS
): Promise<T> {
  const deadline = Date.now() + deadlineMs;
  let lastError: unknown;
  while (Date.now() < deadline) {
    try {
      const value = read();
      if (value !== undefined) return value;
    } catch (error) {
      lastError = error;
    }
    await Bun.sleep(25);
  }
  const detail = lastError instanceof Error ? `: ${lastError.message}` : '';
  throw new Error(`Timed out waiting for ${label}${detail}`);
}

export async function runProcess(
  entry: string,
  cwd: string,
  archonHome: string,
  args: string[],
  expectSuccess = true
): Promise<{ exitCode: number; stdout: string; stderr: string }> {
  const child = Bun.spawn([process.execPath, entry, ...args], {
    cwd,
    env: {
      ...process.env,
      DATABASE_URL: '',
      ARCHON_HOME: archonHome,
      TOKEN_ENCRYPTION_KEY: 'ab'.repeat(32),
      ARCHON_SOURCE_PLUGIN_TEST_SECRET: 'test-secret',
    },
    stdout: 'pipe',
    stderr: 'pipe',
  });
  const [exitCode, stdout, stderr] = await Promise.all([
    child.exited,
    new Response(child.stdout).text(),
    new Response(child.stderr).text(),
  ]);
  if (expectSuccess && exitCode !== 0) {
    throw new Error(`Process failed (${String(exitCode)}): ${stderr || stdout}`);
  }
  return { exitCode, stdout, stderr };
}

/**
 * One CLI invocation's work, in this process, against the scratch home's SQLite store, with
 * what it printed. A failure inside `body`, an assertion's included, is rethrown as it is.
 */
export async function inProcess<T>(
  archonHome: string,
  body: (host: WorkflowHost) => Promise<T>
): Promise<{ value: T; stdout: string; stderr: string }> {
  let outcome: { value: T } | { error: unknown } | undefined;
  const printed = await captureWorkflowCommand(archonHome, async host => {
    try {
      outcome = { value: await body(host) };
    } catch (error) {
      outcome = { error };
    }
  });
  if (!outcome) throw new Error(`The command did not run:\n${printed.output}`);
  if ('error' in outcome) throw outcome.error;
  return { value: outcome.value, stdout: printed.stdout, stderr: printed.stderr };
}

export type TriggerOptions = Parameters<typeof triggerCommand>[3];

/**
 * `trigger fire` as the CLI maps its flags, from no calling run unless `env` names one.
 * Each admitted start is handed to `dispatch`; by default it is returned unrun.
 */
export async function fire(
  host: WorkflowHost,
  options: TriggerOptions,
  env: NodeJS.ProcessEnv = {},
  dispatch?: (requestId: string, hostId: string) => Promise<unknown>
): Promise<string[]> {
  const admitted: string[] = [];
  await triggerCommand(host, 'fire', [], options, {
    env,
    dispatch: async (requestId, hostId) => {
      admitted.push(requestId);
      await dispatch?.(requestId, hostId);
      return null;
    },
  });
  return admitted;
}

/**
 * Runs an admitted start to its end here, as its `trigger execute` owner would. A start
 * refused while its checkout is prepared rejects, after the run is recorded failed.
 */
export async function execute(
  host: WorkflowHost,
  hostId: string,
  requestId: string
): Promise<{ success: boolean }> {
  return await startAdmittedResourceStart({
    host,
    hostId,
    requestId,
    createPlatform: () => new HeadlessPlatform(),
  });
}

/** `trigger drain`, then runs here each start it admitted. */
export async function drain(host: WorkflowHost, hostId: string): Promise<string[]> {
  const admitted: string[] = [];
  await triggerCommand(
    host,
    'drain',
    [],
    { host: hostId },
    {
      dispatch: async requestId => {
        admitted.push(requestId);
        return null;
      },
    }
  );
  for (const requestId of admitted) await execute(host, hostId, requestId);
  return admitted;
}

/**
 * Hands an admitted start to a real detached `trigger execute` process, as the CLI's own
 * fire does. `spawnAdmitted` starts the program this process runs, which under `bun test`
 * is the test runner, so the CLI's entry stands in for it while it spawns.
 */
export async function detach(host: WorkflowHost, requestId: string, hostId: string): Promise<void> {
  const argv = process.argv;
  process.argv = [process.execPath, cliPath];
  try {
    await spawnAdmitted(host, requestId, hostId);
  } finally {
    process.argv = argv;
  }
}

/** The identity a node of run `runId` hands the commands it runs. */
export function nodeOf(runId: string): NodeJS.ProcessEnv {
  return {
    WORKFLOW_ID: runId,
    ARCHON_NODE_EXECUTION: JSON.stringify({ runId, path: 'hold' }),
  };
}

/** A user the scratch store knows, to run trigger starts as. */
export async function seedUser(archonHome: string): Promise<string> {
  const { value } = await inProcess(archonHome, async host => {
    const user = await host.records.users.findOrCreateUserByPlatformIdentity('cli', 'trigger');
    if (!user) throw new Error('Expected a test identity');
    return user.id;
  });
  return value;
}

export interface RequestRow {
  id: string;
  status: 'queued' | 'admitted' | 'skipped' | 'withdrawn';
  launch: string;
}

export interface RunRow {
  id: string;
  status: WorkflowRunStatus;
  metadata: string;
  output_root: string | null;
}

export function readRows<T>(databasePath: string, sql: string): T[] {
  if (!existsSync(databasePath)) return [];
  const database = new Database(databasePath, { readonly: true });
  try {
    database.run('PRAGMA busy_timeout = 5000');
    return database.query<T, []>(sql).all();
  } finally {
    database.close();
  }
}

/**
 * The node holds until the test creates `release`. The loop is bounded so a run the
 * teardown fails to stop cannot outlive the job.
 */
export function workflow(marker: string, release: string): string {
  return `name: queued-trigger-proof
description: Durable trigger source proof.
mutates_checkout: false
inputs:
  count:
    required: true
nodes:
  - id: hold
    bash: |
      for _ in $(seq 240); do [ -f '${release}' ] && break; sleep 0.25; done
      [ -f '${release}' ] || { echo "hold: no release file at ${release} after 60 s" >&2; exit 1; }
      echo "${marker}-$INPUTS_COUNT-$TRIGGER_CONFIG_PROOF" > "$ARTIFACTS_DIR/result.txt"
`;
}

/**
 * A trigger binding on a capacity-1 resource whose run holds its node in `sleep`, in a
 * scratch ARCHON_HOME whose store knows the binding's run-as user. `fire(host)` fires in
 * this process and returns the admitted starts unrun; `fireDetached()` hands the admitted
 * start to a real detached `trigger execute` owner and waits for it to run. The bash node
 * records `$PPID $$`, which is that owner and the node. `holdPrefix` runs first in the
 * node's shell.
 */
export async function heldTriggerRun(label: string, holdPrefix = '') {
  const root = realpathSync(mkdtempSync(join(tmpdir(), `archon-trigger-${label}-`)));
  tempRoots.push(root);
  const archonHome = join(root, 'home');
  const projectRoot = join(root, 'project');
  const workflowPath = join(projectRoot, '.archon', 'workflows', `${label}-proof.yaml`);
  mkdirSync(join(projectRoot, '.archon', 'workflows'), { recursive: true });
  expect(await Bun.spawn(['git', 'init', '-q'], { cwd: projectRoot }).exited).toBe(0);
  const pidFile = join(root, 'owner.pid');
  const writeWorkflow = (body: string): void => {
    writeFileSync(
      workflowPath,
      `name: ${label}-proof\ndescription: ${label} proof.\nmutates_checkout: false\nnodes:\n  - id: hold\n    bash: |\n      ${body}\n`
    );
  };
  writeWorkflow(`${holdPrefix}echo "$PPID $$" > '${pidFile}'; exec sleep 60`);

  const databasePath = join(archonHome, 'archon.db');
  const hostId = `${label}-host`;
  const configPath = join(root, 'trigger.json');
  writeFileSync(
    configPath,
    JSON.stringify({
      version: 1,
      sourceInstanceId: `${label}-timer`,
      binding: {
        bindingId: `${label}-proof`,
        bindingRevision: null,
        hostId,
        runAsUserId: await seedUser(archonHome),
        resource: `${label}:resource`,
        overlap: 'queue',
        launch: {
          cwd: projectRoot,
          workflowName: `${label}-proof`,
          inputs: {},
          isolation: { kind: 'in-place' },
        },
      },
      schedule: { intervalSeconds: 60, runAtLoad: false },
    })
  );
  const runs = (): RunRow[] =>
    readRows<RunRow>(
      databasePath,
      'SELECT id,status,metadata,output_root FROM remote_agent_workflow_runs ORDER BY started_at'
    );
  return {
    root,
    projectRoot,
    archonHome,
    databasePath,
    configPath,
    workflowPath,
    hostId,
    pidFile,
    writeWorkflow,
    // biome-ignore lint/suspicious/noExplicitAny: a test edits the binding file's JSON freely.
    editConfig: (edit: (config: any) => void): void => {
      const config = JSON.parse(readFileSync(configPath, 'utf8'));
      edit(config);
      writeFileSync(configPath, JSON.stringify(config));
    },
    fire: (
      host: WorkflowHost,
      options: Omit<TriggerOptions, 'config'> = {},
      env: NodeJS.ProcessEnv = {}
    ): Promise<string[]> => fire(host, { ...options, config: configPath }, env),
    /** The detached run's id, once its owner has claimed it. */
    fireDetached: async (): Promise<string> => {
      const { value } = await inProcess(archonHome, async host => {
        const [requestId] = await fire(host, { config: configPath }, {}, (id, hostOf) =>
          detach(host, id, hostOf)
        );
        return String(requestId);
      });
      activeRuns.add(value);
      await waitFor(
        () => (runs()[0]?.status === 'running' ? true : undefined),
        'trigger execution to start'
      );
      return value;
    },
    runs,
    requests: (): RequestRow[] =>
      readRows<RequestRow>(
        databasePath,
        'SELECT id,status,launch FROM remote_agent_resource_start_requests ORDER BY queue_position'
      ),
  };
}

export function processAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}
