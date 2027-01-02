/**
 * A scratch ARCHON_HOME selecting the file-backed store, and the CLI's workflow commands run
 * in this process against the file host the CLI builds from it, with every SQL open trapped.
 * A spec calls `registerFileStoreScratch()` once at its top level. Importing this replaces the
 * hand-off of admitted starts (`in-process-executor`), so a spec that imports it must start
 * with `// @archon-test-isolated`.
 */
import { afterEach, beforeEach, expect, spyOn } from 'bun:test';
import { mkdirSync, mkdtempSync, realpathSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import * as connection from '@archon/core/db/connection';
import { clearPlatformPolicies } from '@archon/core/platforms/registry';
import { registerLocalProject } from '@archon/core/handlers/register-local-project';
import type { WorkflowHost } from '@archon/core/workflows/host-store';
import { getArchonConfigPath, getLogLevel, setLogLevel } from '@archon/paths';
import { removeTempTree } from '@archon/paths/test-utils';
import { createFileWorkflowStore } from '@archon/workflows/file-store';
import type { WorkflowRun } from '@archon/workflows/schemas/workflow-run';
import { operatorOperationCommand } from '../commands/operator-operations';
import { startCommand } from '../commands/start';
import * as workflowCommands from '../commands/workflow';
import { runWorkflowRuns, type WorkflowCommandRoute, type WorkflowRoute } from '../routes/workflow';
import { operationOf, operatorCliOperations, runOperation } from '../routes/operator-operations';
import { modeOf } from '../accepted-flags';
import { runResumeOwner } from '../routes/workflow-run';
import { commandHostOf } from '../utils/command-host';
import { captureWorkflowCommand } from './command';
import { queuedStarts } from './in-process-executor';
import { OPERATOR_CALLER } from '../utils/cli-caller';

const roots: string[] = [];
/**
 * Restores the environment and log level a test's fixture changed, and removes its scratch
 * roots, after each test.
 */
export function registerFileStoreScratch(): void {
  let originalEnv: NodeJS.ProcessEnv;
  let originalLogLevel: ReturnType<typeof getLogLevel>;
  beforeEach(() => {
    originalEnv = { ...process.env };
    originalLogLevel = getLogLevel();
  });
  afterEach(async () => {
    try {
      for (const root of roots.splice(0)) await removeTempTree(root);
    } finally {
      process.env = originalEnv;
      setLogLevel(originalLogLevel);
      clearPlatformPolicies();
    }
  });
}
export interface Fixture {
  root: string;
  project: string;
  home: string;
}
/**
 * A scratch home selecting `config`, and a project with the `portable` workflow. The home and
 * the CLI's environment are this process's for the test, as a CLI process would read them.
 */
export function fixture(config = 'store: files\n'): Fixture {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'cli-file-store-')));
  roots.push(root);
  const project = join(root, 'project'),
    home = join(root, 'home');
  mkdirSync(join(project, '.archon/workflows'), { recursive: true });
  mkdirSync(home);
  writeFileSync(getArchonConfigPath(home), config);
  writeFileSync(
    join(project, '.archon/workflows/portable.yaml'),
    `name: portable
description: file-backed lifecycle
worktree:
  enabled: false
nodes:
  - id: before
    bash: echo executed >> before-count; echo before
  - id: review
    depends_on: [before]
    wait:
      attention: Approve?
      form: approval
  - id: after
    depends_on: [review]
    bash: echo finished > result.txt
`
  );
  Object.assign(process.env, {
    ARCHON_HOME: home,
    GITHUB_APP_CLIENT_ID: '',
    TOKEN_ENCRYPTION_KEY: '',
    ARCHON_USER_ID: 'file-operator',
    WORKFLOW_ID: '',
    ARCHON_NODE_EXECUTION: '',
  });
  return { root, project, home };
}

export interface Result {
  code: number;
  output: string;
  error: string;
}
/** Runs `command` in this process on the CLI's own file host, with every SQL open trapped. */
export async function inProcess(
  command: (host: WorkflowHost) => Promise<number | void>
): Promise<Result> {
  const opened = (): never => {
    throw new Error('SQL open trap');
  };
  const traps = [
    spyOn(connection, 'getDatabase').mockImplementation(opened),
    spyOn(connection, 'getDialect').mockImplementation(opened),
    spyOn(connection.pool, 'query').mockImplementation(opened),
  ];
  try {
    const result = await captureWorkflowCommand(process.env.ARCHON_HOME ?? '', command);
    for (const trap of traps) expect(trap).not.toHaveBeenCalled();
    return { code: result.status, output: result.stdout, error: result.stderr };
  } finally {
    for (const trap of traps) trap.mockRestore();
  }
}

/** A workflow route over the file host this process built, which the start and resume run on. */
type HostRoute = WorkflowCommandRoute & { host: WorkflowHost };
/** A query route reads through the command host, as `prepareWorkflowRoute` builds it. */
const asQuery = (route: HostRoute): WorkflowRoute => ({
  ...route,
  host: commandHostOf(route.host),
});

export const routes = {
  // The `runStart` operation on this host, or, given `--internal-resume-run`, a resume's
  // detached owner, as the CLI's dispatch selects them.
  run: (route: HostRoute) =>
    route.values['internal-resume-run'] === undefined
      ? operatorOperationCommand(
          route.host,
          'runStart',
          route.values,
          route.json,
          route.forgeTrustedEnv,
          route.cwd
        )
      : runResumeOwner(route),
  // The `runList` operation on this host, or, given `--item` or `--item-of`, the item read.
  runs: (route: HostRoute) =>
    modeOf(route.positionals, route.values)?.kind === 'operation'
      ? operatorOperationCommand(
          route.host,
          'runList',
          route.values,
          route.json,
          route.forgeTrustedEnv,
          route.cwd
        )
      : runWorkflowRuns(asQuery(route)),
  get: (route: HostRoute) => runOperation(asQuery(route), operatorCliOperations, 'runGet'),
  abandon: (route: WorkflowCommandRoute) =>
    runOperation(route, operatorCliOperations, 'runAbandon'),
  // `workflow cleanup` serves the run cleanup operations, its flags choosing the mode.
  cleanup: (route: WorkflowCommandRoute) =>
    runOperation(
      route,
      operatorCliOperations,
      operationOf(operatorCliOperations.declarations, ['workflow', 'cleanup'], route.values) ??
        'runDeleteOld'
    ),
  // `workflow answer` is the operator operation's, by ref.
  answer: (route: WorkflowCommandRoute) =>
    runOperation(route, operatorCliOperations, 'attentionAnswer'),
} as const;
/**
 * `archon workflow <positionals> <values>` through its route, as cli.ts dispatches it once
 * argv is parsed and the project gate resolved `cwd`.
 */
function routeWorkflow(
  host: WorkflowHost,
  positionals: [keyof typeof routes, ...string[]],
  values: Record<string, unknown> = {},
  cwd: string
): Promise<number> {
  const route: HostRoute = {
    values,
    positionals: ['workflow', ...positionals],
    command: 'workflow',
    subcommand: positionals[0],
    cwd,
    effectiveCwd: cwd,
    json: values.json as boolean | undefined,
    inheritedEnv: process.env,
    forgeTrustedEnv: process.env,
    caller: OPERATOR_CALLER,
    commands: workflowCommands,
    host,
  };
  return routes[positionals[0]](route);
}
/** One in-process `archon workflow ...` invocation. */
export function workflow(
  f: Fixture,
  positionals: [keyof typeof routes, ...string[]],
  values: Record<string, unknown> = {},
  cwd = f.project
): Promise<Result> {
  return inProcess(host => routeWorkflow(host, positionals, values, cwd));
}
/** The name `registerProject` registers the fixture's project under. */
const PROJECT = 'project';
/** Registers the fixture's project, a folder unless `folder` is false, as `project add` does. */
export async function registerProject(f: Fixture, folder = true): Promise<void> {
  const registered = await inProcess(async host => {
    const registration = await registerLocalProject(host.records.codebases, {
      path: f.project,
      folder,
      name: PROJECT,
    });
    if (registration.status !== 'registered') throw new Error(`Not registered: ${f.project}`);
  });
  expect(registered, registered.output + registered.error).toMatchObject({ code: 0 });
}
/**
 * The starts handed off and not yet executed, each as its `start execute <request> --host
 * <host>` would, on one file host of their own, with the starts their ends hand off, until
 * none is left. Its code is the first non-zero executor's.
 */
async function executeStarts(): Promise<Result> {
  const executed = new Set<string>();
  return inProcess(async host => {
    let code = 0;
    for (
      let start = queuedStarts().find(({ requestId }) => !executed.has(requestId));
      start;
      start = queuedStarts().find(({ requestId }) => !executed.has(requestId))
    ) {
      executed.add(start.requestId);
      const status = await startCommand(host, 'execute', [start.requestId], {
        host: start.hostId,
      });
      if (code === 0 && typeof status === 'number') code = status;
    }
    return code;
  });
}
/**
 * `archon workflow run --workflow <name> --project project --no-worktree --no-follow
 * [values]` in this process, then its executor (`executeStarts`): the run in place in the
 * registered project, to its end or its pause.
 */
export async function startRun(
  f: Fixture,
  workflowName: string,
  values: Record<string, unknown> = {}
): Promise<Result> {
  const started = await workflow(f, ['run'], {
    workflow: workflowName,
    project: PROJECT,
    'no-worktree': true,
    'no-follow': true,
    ...values,
  });
  if (started.code !== 0) return started;
  const executed = await executeStarts();
  return {
    code: executed.code,
    output: started.output + executed.output,
    error: started.error + executed.error,
  };
}
export async function until(done: () => boolean | Promise<boolean>): Promise<void> {
  const deadline = Date.now() + 15000;
  while (!(await done())) {
    if (Date.now() > deadline) throw new Error('Timed out');
    await Bun.sleep(50);
  }
}
/**
 * Resolves once a run of `workflowName` has waited at admission: its pending row exists and a
 * full admission poll (1 s) has passed without admitting it.
 */
export async function waitingForSlot(f: Fixture, workflowName: string): Promise<void> {
  const store = await createFileWorkflowStore({ root: join(f.home, 'store') });
  await until(async () =>
    (await store.listWorkflowRuns()).runs.some(
      run => run.workflow_name === workflowName && run.status === 'pending'
    )
  );
  await Bun.sleep(1100);
}
/** A Claude environment with no login, so only project settings can supply one. */
export function withoutClaudeLogin(claudeConfig: string): Record<string, string> {
  return {
    CLAUDE_CONFIG_DIR: claudeConfig,
    ANTHROPIC_API_KEY: '',
    CLAUDE_API_KEY: '',
    CLAUDE_CODE_OAUTH_TOKEN: '',
    ANTHROPIC_AUTH_TOKEN: '',
    CLAUDE_CODE_USE_BEDROCK: '0',
    CLAUDE_CODE_USE_VERTEX: '0',
    CLAUDE_CODE_USE_FOUNDRY: '0',
    CLAUDE_CODE_USE_MANTLE: '0',
    CLAUDE_CODE_USE_ANTHROPIC_AWS: '0',
    CLAUDE_CODE_USE_ANTHROPIC_GOOGLE_CLOUD: '0',
    CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: '1',
  };
}
/** The file store's runs; with `awaitSettled`, once one has failed or paused (up to 15 s). */
export async function listRuns(f: Fixture, awaitSettled: boolean): Promise<WorkflowRun[]> {
  const store = await createFileWorkflowStore({ root: join(f.home, 'store') });
  let { runs } = await store.listWorkflowRuns();
  const deadline = Date.now() + 15000;
  while (
    awaitSettled &&
    Date.now() < deadline &&
    !runs.some(run => ['failed', 'paused'].includes(run.status))
  ) {
    await Bun.sleep(25);
    ({ runs } = await store.listWorkflowRuns());
  }
  return runs;
}
export function isolatedCheckout(project: string): string {
  const paths = Bun.spawnSync(['git', 'worktree', 'list', '--porcelain', '-z'], { cwd: project });
  const worktree = paths.stdout
    .toString()
    .split('\0')
    .filter(field => field.startsWith('worktree '))
    .map(field => field.slice('worktree '.length))
    .find(path => realpathSync(path) !== realpathSync(project));
  if (!worktree) throw new Error('Missing isolated checkout');
  return worktree;
}
