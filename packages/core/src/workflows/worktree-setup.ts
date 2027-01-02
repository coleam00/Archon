import type { resolveWorkflowGithubEnvironment } from '@archon/workflows/run-credential-env';
import { randomUUID } from 'node:crypto';
import { join } from 'node:path';
import {
  configureIsolation,
  setUpWorktreeCopy,
  validateWorktreeConfig,
  WorktreePostCreateError,
  type WorktreeCreateConfig,
  type WorktreeSetupExecutor,
  type WorktreeSetupInput,
} from '@archon/isolation';
import { resolveBashPath, toRepoPath } from '@archon/git';
import { archonCredentialHelperEnv } from '@archon/git/credential-helper-env';
import { createLogger, getArchonConfigPath } from '@archon/paths';
import { archonHomeEnv } from '@archon/paths/archon-paths';
import { GIT_CREDENTIAL_ENV_KEY } from '@archon/paths/github-token-env';
import { withoutTelemetryChoice } from '@archon/paths/telemetry-env';
import {
  collectCredentialValues,
  redactCredentialValues,
} from '@archon/paths/credential-redaction';
import {
  runSubprocess,
  isSubprocessTimeout,
  redactSubprocessError,
  retainStreamTail,
  type RawSubprocessRejection,
} from '@archon/workflows/subprocess';
import { logWorktreeSetup } from '@archon/workflows/logger';
import type { WorkflowEnvironment, WorkflowDeps } from '@archon/workflows/deps';
import type { WorkflowRun } from '@archon/workflows/schemas/workflow-run';
import type { WorktreeSetupEvent } from '@archon/workflows/schemas/worktree-setup';
import { loadConfig, loadGlobalConfig, loadRepoConfig } from '../config/config-loader';
import { getCodebaseEnvVars } from '../db/env-vars';
import { installCredentialHelperScript } from '../github-auth/credential-helper-install';

export type WorktreeSetupDeps = Parameters<typeof resolveWorkflowGithubEnvironment>[0] & {
  store: Pick<WorkflowDeps['store'], 'getCodebase' | 'persistWorkflowEvent'>;
};

type SetupRetention =
  { standalone: true } | { logDir: string; workflowRunId: string; label: string };
type SetupAttribution = { parentNodeId: string; childIndex: number };
type SetupFailureKind = WorktreePostCreateError['failureKind'];

/** What every command of one setup attempt shares. */
interface SetupAttempt {
  input: WorktreeSetupInput;
  environment: WorkflowEnvironment;
  retention: SetupRetention;
  credentials: string[];
  emit: (event: WorktreeSetupEvent) => Promise<void>;
}

/** The redacted fields every event of one setup command carries. */
interface SetupCommandIdentity {
  attemptId: string;
  commandIndex: number;
  command: string;
  workingPath: string;
  parentNodeId?: string;
  childIndex?: number;
}

/**
 * A standalone setup's git in App mode asks Archon's helper for the GitHub host and no other.
 * Standalone setup belongs to no run, so no identity was selected for it, and it holds no
 * Archon git credential (`runSubprocess` empties it): the helper refuses and stops git, which
 * then never reaches an inherited helper or askpass program that would answer as the
 * operator. The reset is appended to any Git settings the environment carries, which stay.
 * App mode is the engine's own choice, the GitHub App provider this process registered, never
 * anything the environment carries; outside it setup's git is unchanged. A run's setup gets
 * its helpers from `resolveWorkflowGithubEnvironment` (`'refuse'`) instead.
 */
async function standaloneSetupGitEnvironment(
  environment: WorkflowEnvironment
): Promise<WorkflowEnvironment> {
  // Loaded on call, so importing setup does not load the store adapter and its database modules.
  const { registeredGitHubAppAuth } = await import('../github-auth/process-app');
  if (!registeredGitHubAppAuth()) return environment;
  const helperEnv = archonCredentialHelperEnv(installCredentialHelperScript(), {
    ...process.env,
    ...environment.envVars,
  });
  return { ...environment, envVars: { ...environment.envVars, ...helperEnv } };
}

function createSetupExecutor(
  environment: WorkflowEnvironment,
  audit: (event: WorktreeSetupEvent) => Promise<void>,
  retention: SetupRetention,
  attribution?: SetupAttribution
): WorktreeSetupExecutor {
  return async input => {
    const attemptId = randomUUID();
    const credentials = collectCredentialValues(
      { ...process.env, ...environment.envVars },
      environment.protectedEnvKeys,
      environment.protectedCredentialValues
    );
    const emit = async (event: WorktreeSetupEvent): Promise<void> => {
      try {
        await audit(event);
      } catch (error) {
        throw redactError(error, credentials);
      }
    };
    const attempt: SetupAttempt = { input, environment, retention, credentials, emit };
    for (const [commandIndex, command] of input.commands.entries()) {
      const identity: SetupCommandIdentity = {
        attemptId,
        commandIndex,
        command: redactCredentialValues(command, credentials),
        workingPath: input.workingPath,
        ...attribution,
      };
      await runSetupCommand(attempt, identity, command);
    }
  };
}

async function runSetupCommand(
  { input, environment, retention, credentials, emit }: SetupAttempt,
  identity: SetupCommandIdentity,
  command: string
): Promise<void> {
  const { attemptId, commandIndex, command: safeCommand } = identity;
  await emit({
    ...identity,
    type: 'worktree_setup_started',
    message: `Worktree setup ${commandIndex + 1} started: ${safeCommand}`,
  });
  // After the audit write: the timeout checks below measure the command alone.
  const started = Date.now();
  let result: Awaited<ReturnType<typeof runSubprocess>>;
  try {
    result = await runSubprocess({ kind: 'host' }, resolveBashPath(), ['-c', command], {
      cwd: input.workingPath,
      timeout: input.timeout,
      ownProcessGroup: true,
      env: { ...environment.envVars, ...archonHomeEnv() },
      protectedEnvKeys: environment.protectedEnvKeys,
      protectedCredentialValues: environment.protectedCredentialValues,
      retention:
        'standalone' in retention
          ? retention
          : { ...retention, nodeId: `setup-${attemptId}-${commandIndex}` },
    });
  } catch (error) {
    const rejection = redactError(error, credentials);
    throw await recordSetupFailure({ input, credentials, emit }, identity, rejection, started);
  }
  await emit({
    ...identity,
    type: 'worktree_setup_completed',
    durationMs: Date.now() - started,
    stdoutTail: retainStreamTail(redactCredentialValues(result.stdout, credentials)),
    stderrTail: retainStreamTail(result.stderr),
    message: `Worktree setup ${commandIndex + 1} completed: ${safeCommand}`,
  });
}

/**
 * Audit a failed setup command and return the error to throw. When the audit write
 * fails too, the error says so and keeps both causes.
 */
async function recordSetupFailure(
  { input, credentials, emit }: Pick<SetupAttempt, 'input' | 'credentials' | 'emit'>,
  identity: SetupCommandIdentity,
  rejection: RawSubprocessRejection,
  started: number
): Promise<WorktreePostCreateError> {
  const failureKind = setupFailureKind(rejection);
  const exitCode = typeof rejection.code === 'number' ? rejection.code : undefined;
  const errno = typeof rejection.code === 'string' ? rejection.code : undefined;
  const signal = rejection.signal ?? undefined;
  const detail = setupFailureDetail(failureKind, input.timeout, exitCode, signal, rejection);
  const failure = new WorktreePostCreateError(
    identity.commandIndex,
    identity.command,
    failureKind,
    `${detail}\n${retainStreamTail(rejection.stderr) ?? ''}\n${retainStreamTail(rejection.stdout) ?? ''}`,
    exitCode,
    errno,
    signal,
    rejection
  );
  try {
    await emit({
      ...identity,
      type: 'worktree_setup_failed',
      durationMs: Date.now() - started,
      failureKind,
      exitCode,
      errno,
      signal,
      stdoutTail: retainStreamTail(rejection.stdout),
      stderrTail: retainStreamTail(rejection.stderr),
      message: failure.message,
    });
  } catch (auditError) {
    const safeAuditError = redactError(auditError, credentials);
    failure.message += `; could not persist setup failure: ${safeAuditError.message}`;
    failure.cause = new AggregateError([rejection, safeAuditError], failure.message);
  }
  return failure;
}

function setupFailureKind(rejection: RawSubprocessRejection): SetupFailureKind {
  if (isSubprocessTimeout(rejection)) return 'timeout';
  if (rejection.code === 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER') return 'output_limit';
  if (typeof rejection.code === 'number' || rejection.signal) return 'exit';
  return 'spawn';
}

function setupFailureDetail(
  failureKind: SetupFailureKind,
  timeout: WorktreeSetupInput['timeout'],
  exitCode: number | undefined,
  signal: string | undefined,
  rejection: RawSubprocessRejection
): string {
  if (failureKind === 'timeout') return `timed out after ${timeout} ms`;
  if (failureKind !== 'exit') return `failed (${failureKind}): ${rejection.message}`;
  return exitCode !== undefined
    ? `failed with exit code ${exitCode}`
    : `terminated by signal ${signal}`;
}

function redactError(error: unknown, credentials: readonly string[]): RawSubprocessRejection {
  return redactSubprocessError(
    error instanceof Error ? error : new Error(String(error)),
    credentials
  );
}

export function createRunWorktreeSetupExecutor(
  deps: WorktreeSetupDeps,
  run: Pick<WorkflowRun, 'id' | 'user_id'>,
  environment: WorkflowEnvironment,
  attribution?: { parentNodeId: string; childIndex: number }
): WorktreeSetupExecutor {
  return async input => {
    const { resolveProjectPaths } = await import('@archon/workflows/run-paths');
    const { resolveWorkflowGithubEnvironment } = await import(
      '@archon/workflows/run-credential-env'
    );
    const effectiveEnvironment = await resolveWorkflowGithubEnvironment(
      deps,
      input.codebaseId,
      run.user_id ?? undefined,
      environment,
      // Setup holds no run git credential: with no helper chain selected, its git refuses
      // rather than reach the operator's own helpers.
      { unselectedGitHubGit: 'refuse' }
    );
    const { logDir } = await resolveProjectPaths(
      deps,
      input.canonicalRepoPath,
      run.id,
      input.codebaseId
    );
    await createSetupExecutor(
      effectiveEnvironment,
      async event => {
        await deps.store.persistWorkflowEvent({
          workflow_run_id: run.id,
          event_type: event.type,
          data: event,
        });
        await logWorktreeSetup(logDir, run.id, event);
      },
      { logDir, workflowRunId: run.id, label: '<worktree.postCreate>' },
      attribution
    )(input);
  };
}

/**
 * The engine's `setUpCheckoutCopy`: the setup a run's own worktree gets, in a copy of its
 * checkout. Nothing applies to a run without a project or in a folder project, which gets no
 * worktree either.
 */
export function createCheckoutCopySetup(
  deps: WorktreeSetupDeps
): NonNullable<WorkflowDeps['setUpCheckoutCopy']> {
  return async ({ run, environment, checkout, copy }) => {
    if (!run.codebase_id) return [];
    const codebase = await deps.store.getCodebase(run.codebase_id);
    if (!codebase) throw new Error(`the run's project ${run.codebase_id} is gone`);
    if (codebase.kind === 'folder') return [];
    const { runProjectConfigRoot } = await import('@archon/workflows/workflow-source');
    const { remoteReadIdentity } = await import('./remote-read');
    // Submodules are read as the run's user, as in the run's own worktree.
    const remote = await remoteReadIdentity(deps, codebase, run.user_id ?? undefined);
    // `postCreate` never holds the run's git credential, which the run's own steps do.
    const { [GIT_CREDENTIAL_ENV_KEY]: _credential, ...envVars } = environment.envVars ?? {};
    ensureIsolationConfigured();
    return setUpWorktreeCopy(
      {
        codebaseId: codebase.id,
        remoteEnv: remote.env,
        repoPath: toRepoPath(codebase.default_cwd),
        configRoot: runProjectConfigRoot(run.metadata, codebase.default_cwd),
        copyFrom: checkout,
        worktreePath: copy,
      },
      createRunWorktreeSetupExecutor(deps, run, { ...environment, envVars })
    );
  };
}

export const executeStandaloneWorktreeSetup: WorktreeSetupExecutor = async input => {
  const config = await loadConfig(input.canonicalRepoPath);
  const managed = await getCodebaseEnvVars(input.codebaseId);
  const log = createLogger('isolation.worktree-setup');
  await createSetupExecutor(
    await standaloneSetupGitEnvironment({
      envVars: withoutTelemetryChoice({ ...config.envVars, ...managed }),
      protectedCredentialValues: Object.values(managed),
    }),
    async event => {
      if (event.type === 'worktree_setup_failed') log.error(event, event.type);
      else log.info(event, event.type);
    },
    { standalone: true }
  )(input);
};

export function configureWorktreeIsolation(): void {
  configureIsolation(loadWorktreeConfig, executeStandaloneWorktreeSetup);
}

let isolationConfigured = false;

/** Configure worktree isolation once per process; configuring again resets the provider. */
export function ensureIsolationConfigured(): void {
  if (isolationConfigured) return;
  configureWorktreeIsolation();
  isolationConfigured = true;
}

/**
 * The repo's `worktree` block, with the global `worktree.linkFiles` filling in when the
 * repo sets none. A repo list replaces the global one; `linkFiles: []` opts a repo out.
 */
export async function loadWorktreeConfig(repoPath: string): Promise<WorktreeCreateConfig | null> {
  const [global, repo] = await Promise.all([loadGlobalConfig(), loadRepoConfig(repoPath)]);
  const linkFiles = global.worktree?.linkFiles;
  if (linkFiles === undefined || repo.worktree?.linkFiles !== undefined) {
    return repo.worktree ?? null;
  }
  const merged = { ...repo.worktree, linkFiles };
  try {
    validateWorktreeConfig(merged);
  } catch (error) {
    // The repo file alone was valid, so the conflict is with the global list.
    const detail = error instanceof Error ? error.message : String(error);
    throw new Error(
      `${detail} (linkFiles comes from ${getArchonConfigPath()}; set worktree.linkFiles in ${join(repoPath, '.archon', 'config.yaml')} to override it)`,
      { cause: error }
    );
  }
  return merged;
}
