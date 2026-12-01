import { delimiter } from 'node:path';
import type { ExecutionContext } from '@archon/provider-contract';
import { installArchonCliShim, readArchonCliCommand } from '@archon/paths/cli-command';
import { envPathKey } from '@archon/paths/env-path';
import type { NodeExecutionMetadata } from './schemas/node-execution';
import { USER_CONTROLLED_VARIABLES } from './user-controlled-variables';
import { currentNodeScratchDir, currentPackDir } from './workflow-variables';
import { packDirOrThrow, type PackDirScope } from './pack-dir';

/** The part of a node's execution record its own process may read. */
export type NodeExecutionIdentity = Pick<
  NodeExecutionMetadata,
  'runId' | 'path' | 'invocation' | 'attempt'
>;

export interface ExecNodeEnvironmentContext {
  artifactsDir: string;
  stateDir: string;
  logDir: string;
  workflowId: string;
  baseBranch: string;
  userMessage: string;
  loopUserInput: string;
  loopPrevOutput: string;
  rejectionReason: string;
  issueContext?: string;
  adoptedRunDir?: string | undefined;
  /**
   * This invocation's typed-artifact listing. Required so a real invocation cannot
   * forget it and hand its script an empty pointer; only a caller with no listing
   * (the dry run) passes `''` explicitly. The path is inside the run's artifact dir,
   * so a container that mounts it reads the same bytes at the same path.
   */
  typedArtifactsFile: string;
  /** This invocation's node-outcome listing, required for the same reason. */
  nodeOutcomesFile: string;
  /**
   * The execution this process belongs to: identity plus the invocation's and this
   * attempt's checkout starts (#3375). Carries manifest pointers and digests, never
   * manifest contents. Required for the same reason as `typedArtifactsFile`; only a
   * caller with no execution record passes `null`, which delivers an empty value.
   */
  nodeExecution: NodeExecutionIdentity | null;
  inputEnvKeys: readonly string[];
}

export function buildExecNodeEnvironment(context: ExecNodeEnvironmentContext): NodeJS.ProcessEnv {
  const userVariables: Record<string, string> = {};
  for (const group of USER_CONTROLLED_VARIABLES) {
    for (const name of group.names) userVariables[name] = context[group.source] ?? '';
  }
  const env: Record<string, string> = {
    ARTIFACTS_DIR: context.artifactsDir,
    STATE_DIR: context.stateDir,
    LOG_DIR: context.logDir,
    ADOPTED_RUN_DIR: context.adoptedRunDir ?? '',
    // Read from the dispatch scope rather than passed by each caller, so no exec path can
    // forget it. Empty for a workflow outside a pack, as ADOPTED_RUN_DIR is without one;
    // a pack the run's source does not hold fails the node instead of reading ''.
    PACK_DIR: packDirEnvValue(currentPackDir()),
    // From the dispatch scope too. Empty only outside dispatch, where the reserved-name
    // set below is computed; every node invocation runs inside the scope.
    NODE_SCRATCH_DIR: currentNodeScratchDir() ?? '',
    // $WORKFLOW_ID substitutes into the body, but a heredoc'd python/node block
    // reads os.environ and found it missing while its siblings above were all
    // present. Deliver it the same way.
    WORKFLOW_ID: context.workflowId,
    BASE_BRANCH: context.baseBranch,
    ...userVariables,
    // The listing path, delivered like the other engine-reserved keys: configured
    // project env and node bindings spread before this bag, so neither can shadow it.
    TYPED_ARTIFACTS_FILE: context.typedArtifactsFile,
    NODE_OUTCOMES_FILE: context.nodeOutcomesFile,
    ARCHON_RUN_ENV_KEYS: '',
    ARCHON_NODE_EXECUTION:
      context.nodeExecution === null ? '' : nodeExecutionEnvValue(context.nodeExecution),
  };
  env.ARCHON_RUN_ENV_KEYS = JSON.stringify([...Object.keys(env), ...context.inputEnvKeys]);
  return env;
}

function nodeExecutionEnvValue(execution: NodeExecutionIdentity): string {
  return JSON.stringify({
    runId: execution.runId,
    path: execution.path,
    invocation: execution.invocation,
    attempt: execution.attempt,
  });
}

/**
 * The run identity an AI node's provider subprocess carries, so an `archon state`
 * write from the agent's shell records this run and node (#4059). Spread after the
 * configured project env so none of these keys can be shadowed by it. `cliEnv` is
 * {@link hostCliEnvironment}'s bag: which engine `archon` reaches from the agent's shell.
 */
export function buildAiNodeEnvironment(
  execution: NodeExecutionIdentity,
  cliEnv: Record<string, string>
): Record<string, string> {
  return {
    WORKFLOW_ID: execution.runId,
    ARCHON_NODE_EXECUTION: nodeExecutionEnvValue(execution),
    ...cliEnv,
  };
}

/**
 * The engine-owned keys through which a node's process reaches the engine that runs the
 * run: `ARCHON_CLI_COMMAND`, and on the host a PATH whose first entry is an `archon` shim
 * running that same argv, so `archon` typed in an agent or bash shell cannot resolve to
 * another install later on PATH (#6525). Spread after the configured project env, so a
 * project value shadows neither.
 *
 * A container gets an empty command and no PATH: the host executable is not assumed to
 * exist there. A host with no usable command (an SDK host that published none) gets no
 * shim either, since there is no engine argv to point it at. `baseEnv` is the env the node
 * already layers over the process env; its PATH, under whatever key it is spelled (`Path`
 * on Windows), follows the shim, and the same key is written back so the merge leaves one.
 */
export function hostCliEnvironment(
  execContext: ExecutionContext,
  baseEnv: Readonly<Record<string, string | undefined>>
): Record<string, string> {
  if (execContext.kind !== 'host') return { ARCHON_CLI_COMMAND: '' };
  const raw = process.env.ARCHON_CLI_COMMAND ?? '';
  const command = readArchonCliCommand();
  if (command === undefined) return { ARCHON_CLI_COMMAND: raw };
  const shimDir = installArchonCliShim(command);
  const merged = { ...process.env, ...baseEnv };
  const key = envPathKey(merged);
  const base = merged[key];
  // A nested run in the same process layers over an env that already carries the shim.
  const path = !base
    ? shimDir
    : base.split(delimiter)[0] === shimDir
      ? base
      : shimDir + delimiter + base;
  return { ARCHON_CLI_COMMAND: raw, [key]: path };
}

export const EXEC_NODE_ENVIRONMENT_NAMES: ReadonlySet<string> = new Set(
  Object.keys(
    buildExecNodeEnvironment({
      artifactsDir: '',
      stateDir: '',
      logDir: '',
      workflowId: '',
      baseBranch: '',
      userMessage: '',
      loopUserInput: '',
      loopPrevOutput: '',
      rejectionReason: '',
      typedArtifactsFile: '',
      nodeOutcomesFile: '',
      nodeExecution: null,
      inputEnvKeys: [],
    })
  )
);

function packDirEnvValue(scope: PackDirScope | undefined): string {
  return scope === undefined || scope.kind === 'none' ? '' : packDirOrThrow(scope);
}
