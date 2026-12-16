/**
 * A scratch ARCHON_HOME selecting the file-backed store, and the CLI's workflow commands run
 * in this process against the file host the CLI builds from it, with every SQL open trapped.
 * A spec calls `registerFileStoreScratch()` once at its top level.
 */
import { afterEach, beforeEach, expect, spyOn } from 'bun:test';
import { mkdirSync, mkdtempSync, realpathSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { defaultPlatformPolicies } from '@archon/adapters/platform-policies';
import * as connection from '@archon/core/db/connection';
import { clearPlatformPolicies, setPlatformPolicies } from '@archon/core/platforms/registry';
import type { WorkflowHost } from '@archon/core/workflows/host-store';
import { registerGitHubAppAuthProvider } from '@archon/core/workflows/store-adapter';
import { getArchonConfigPath, getLogLevel, setLogLevel } from '@archon/paths';
import { removeTempTree } from '@archon/paths/test-utils';
import { clearRegistry } from '@archon/providers';
import { ClaudeProvider } from '@archon/providers/claude/provider';
import { registerBuiltinProviders } from '@archon/providers/in-process';
import { createFileWorkflowStore } from '@archon/workflows/file-store';
import type { WorkflowRun } from '@archon/workflows/schemas/workflow-run';
import * as workflowCommands from '../commands/workflow';
import {
  runWorkflowGet,
  runWorkflowRuns,
  type WorkflowCommandRoute,
  type WorkflowRoute,
} from '../routes/workflow';
import { operationOf, operatorCliOperations, runOperation } from '../routes/operator-operations';
import { runWorkflowRun, type WorkflowRunRoute } from '../routes/workflow-run';
import { commandHostOf } from '../utils/command-host';
import { createCliWorkflowHost } from '../utils/workflow-host';
import { captureCommand, captureWorkflowCommand } from './command';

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
export type NativeStatus = 'usable' | 'not_connected' | 'real';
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
/**
 * Runs `command` in this process on the CLI's own file host, with every SQL open trapped.
 * `claude` registers the in-process providers instead of the host's, with Claude's native
 * login reported as `status` (or checked for real), under `env`.
 */
export async function inProcess(
  command: (host: WorkflowHost) => Promise<number | void>,
  claude?: { status: NativeStatus; env?: NodeJS.ProcessEnv }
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
    const result = claude
      ? await captureCommand(claude.env ?? {}, async () => {
          setPlatformPolicies(defaultPlatformPolicies);
          clearRegistry();
          registerGitHubAppAuthProvider(null);
          registerBuiltinProviders();
          const check =
            claude.status === 'real'
              ? undefined
              : spyOn(ClaudeProvider.prototype, 'checkCredential').mockResolvedValue({
                  state: claude.status,
                  source: 'native',
                });
          try {
            return await command(await createCliWorkflowHost({ forgeTrustedEnv: process.env }));
          } finally {
            check?.mockRestore();
            clearRegistry();
          }
        })
      : await captureWorkflowCommand(process.env.ARCHON_HOME ?? '', command);
    for (const trap of traps) expect(trap).not.toHaveBeenCalled();
    return { code: result.status, output: result.stdout, error: result.stderr };
  } finally {
    for (const trap of traps) trap.mockRestore();
  }
}

/** A query route reads through the command host, as `prepareWorkflowRoute` builds it. */
const asQuery = (route: WorkflowRunRoute): WorkflowRoute => ({
  ...route,
  host: commandHostOf(route.host),
});

export const routes = {
  // Through its whole route: a resume's detached owner (`--internal-resume-run`) included.
  run: runWorkflowRun,
  runs: (route: WorkflowRunRoute) => runWorkflowRuns(asQuery(route)),
  get: (route: WorkflowRunRoute) => runWorkflowGet(asQuery(route)),
  abandon: (route: WorkflowCommandRoute) =>
    runOperation(route, operatorCliOperations, 'runAbandon'),
  // `workflow cleanup` serves the run cleanup operations, its flags choosing the mode.
  cleanup: (route: WorkflowCommandRoute) =>
    runOperation(
      route,
      operatorCliOperations,
      operationOf(operatorCliOperations.declarations, 'workflow', 'cleanup', route.values) ??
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
export function routeWorkflow(
  host: WorkflowHost,
  positionals: [keyof typeof routes, ...string[]],
  values: Record<string, unknown> = {},
  cwd: string
): Promise<number> {
  const route: WorkflowRunRoute = {
    values,
    positionals: ['workflow', ...positionals],
    command: 'workflow',
    subcommand: positionals[0],
    cwd,
    effectiveCwd: cwd,
    json: values.json as boolean | undefined,
    detachedRunConfig: undefined,
    inheritedEnv: process.env,
    forgeTrustedEnv: process.env,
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
/** A folder run in place, as `workflow run <name> --folder --no-worktree`. */
export const inPlace = { folder: true, 'no-worktree': true };
/** A route call inside a larger in-process command: its status, or its error as status 1. */
export async function attempt(started: Promise<number>): Promise<{ code: number; error: string }> {
  try {
    return { code: await started, error: '' };
  } catch (error) {
    return { code: 1, error: error instanceof Error ? error.message : String(error) };
  }
}
export async function until(done: () => boolean | Promise<boolean>): Promise<void> {
  const deadline = Date.now() + 15000;
  while (!(await done())) {
    if (Date.now() > deadline) throw new Error('Timed out');
    await Bun.sleep(50);
  }
}
/**
 * Resolves once a start of `workflowName` has waited at admission: its pending row exists and
 * a full admission poll (1 s) has passed without admitting it.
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
export function withoutClaudeLogin(claudeConfig: string): NodeJS.ProcessEnv {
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
/** The file store's runs; a detached launch is awaited until its run settles. */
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
