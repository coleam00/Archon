import type { ExecutionContext } from '@archon/provider-contract';
import { archonHomeEnv, type AgentHomeEnv } from '@archon/paths/archon-paths';
import { archonCliShimPath } from '@archon/paths/cli-command';
import { CHILD_TELEMETRY_OFF } from '@archon/paths/telemetry-env';
import type { NodeProcessIdentity } from './schemas/node-execution';
import { USER_CONTROLLED_VARIABLES } from './user-controlled-variables';
import { currentNodeScratchDir, currentPackDir, currentRunScope } from './workflow-variables';
import { packDirOrThrow, type PackDirScope } from './pack-dir';

/** The part of a node's execution record its own process may read. */
export type NodeExecutionIdentity = Omit<NodeProcessIdentity, 'pack'>;

/**
 * The engine key mapping each run value (input, binding, user-controlled variable) to the
 * file that holds it, as a JSON object (`env-delivery.ts`). Reserved here, empty, so project env cannot
 * shadow it and load-time validation counts it as engine-provided.
 */
export const ENV_FILES_KEY = 'ARCHON_ENV_FILES';

export interface ExecNodeEnvironmentContext {
  artifactsDir: string;
  stateDir: string;
  logDir: string;
  workflowId: string;
  baseBranch: string;
  userMessage: string;
  loopPrevOutput: string;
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
  // Read from the run's scope rather than passed by each caller, so no exec path can forget
  // one. Undefined only outside a run, where the reserved-name set below is computed.
  const run = currentRunScope();
  const env: Record<string, string> = {
    ARTIFACTS_DIR: context.artifactsDir,
    STATE_DIR: context.stateDir,
    LOG_DIR: context.logDir,
    ADOPTED_RUN_DIR: run?.adoptedRunDir ?? '',
    // From the dispatch scope, for the same reason. Empty for a workflow outside a pack, as
    // ADOPTED_RUN_DIR is without one; a pack the run's source does not hold fails the node
    // instead of reading ''.
    PACK_DIR: packDirEnvValue(currentPackDir()),
    // From the dispatch scope too. Empty only outside dispatch, where the reserved-name
    // set below is computed; every node invocation runs inside the scope.
    NODE_SCRATCH_DIR: currentNodeScratchDir() ?? '',
    // $WORKFLOW_ID substitutes into the body, but a heredoc'd python/node block
    // reads os.environ and found it missing while its siblings above were all
    // present. Deliver it the same way.
    WORKFLOW_ID: context.workflowId,
    BASE_BRANCH: context.baseBranch,
    RUN_START_COMMIT: run?.startCommit ?? '',
    ...userVariables,
    // The listing path, delivered like the other engine-reserved keys: configured
    // project env and node bindings spread before this bag, so neither can shadow it.
    TYPED_ARTIFACTS_FILE: context.typedArtifactsFile,
    NODE_OUTCOMES_FILE: context.nodeOutcomesFile,
    ARCHON_RUN_REPOSITORY: run?.repository ?? '',
    ARCHON_RUN_ENV_KEYS: '',
    // `{}` until env delivery writes the run values to their files (env-delivery.ts).
    [ENV_FILES_KEY]: '{}',
    ARCHON_NODE_EXECUTION:
      context.nodeExecution === null ? '' : nodeExecutionEnvValue(context.nodeExecution),
    // Blanked so a run started from an agent's shell does not hand its exec nodes the mark.
    ARCHON_AGENT_SHELL: '',
  };
  env.ARCHON_RUN_ENV_KEYS = JSON.stringify([...Object.keys(env), ...context.inputEnvKeys]);
  return env;
}

/**
 * The pack is read from the dispatch scope, as PACK_DIR is. A pack the run's source does not
 * hold is still the node's pack.
 */
function nodeExecutionEnvValue(execution: NodeExecutionIdentity): string {
  const scope = currentPackDir();
  const identity: NodeProcessIdentity = {
    runId: execution.runId,
    path: execution.path,
    invocation: execution.invocation,
    attempt: execution.attempt,
    ...(scope === undefined || scope.kind === 'none' ? {} : { pack: { key: scope.pack.key } }),
    simulation: execution.simulation,
  };
  return JSON.stringify(identity);
}

/**
 * The run identity an AI node's provider subprocess carries, so an `archon state`
 * write from the agent's shell records this run and node (#4059). Spread after the
 * configured project env so none of these keys can be shadowed by it. `cliEnv` is
 * {@link hostCliEnvironment}'s bag: which engine `archon` reaches from the agent's shell.
 * `ARCHON_AGENT_SHELL` marks the process as an agent's shell, whose shell tool ends a
 * command after minutes, so `archon forge` there waits out only a short rate limit.
 * `homeEnv` is `agentArchonHomeEnv`'s bag: ARCHON_HOME blank and the install's home under
 * ARCHON_INSTALL_HOME, so a shell slip on `$ARCHON_HOME` cannot name the install while
 * `archon` still reaches it. Bash and script nodes keep ARCHON_HOME: they act on the
 * install by design.
 * `ARTIFACTS_DIR` is the same directory `$ARTIFACTS_DIR` substitutes in the node's prompt,
 * so a provider (an out-of-process plugin included) can store its own per-run files there
 * as bash and script nodes do.
 */
export function buildAiNodeEnvironment(
  execution: NodeExecutionIdentity,
  artifactsDir: string,
  cliEnv: Record<string, string>,
  homeEnv: AgentHomeEnv
): Record<string, string> {
  return {
    WORKFLOW_ID: execution.runId,
    ARTIFACTS_DIR: artifactsDir,
    ARCHON_NODE_EXECUTION: nodeExecutionEnvValue(execution),
    ARCHON_AGENT_SHELL: '1',
    ...cliEnv,
    ...homeEnv,
  };
}

/**
 * The engine-owned keys through which a node's process reaches the engine that runs the
 * run: `ARCHON_CLI_COMMAND`, and on the host a search path whose first entry is an
 * `archon` shim running that same argv (see `archonCliShimPath`), so `archon` typed in an
 * agent or bash shell cannot resolve to another install later on PATH (#6525), and the
 * engine's own home (`archonHomeEnv`), so a bash or script node acts on the install the engine runs
 * on, also when the engine was started from an agent's shell, where ARCHON_HOME is blank
 * and the home is carried in ARCHON_INSTALL_HOME. An AI node lays `agentArchonHomeEnv`
 * over this. Spread after the configured project env, so a project value shadows none of
 * them. `baseEnv` is the env the node already lays over the process env; its search path
 * follows the shim.
 *
 * A container gets an empty command and no search path: the host executable is not
 * assumed to exist there. Telemetry is off in it: neither the operator's environment nor
 * their `ARCHON_HOME/.env` reaches it, so an `archon` there cannot know their decision.
 */
export function hostCliEnvironment(
  execContext: ExecutionContext,
  baseEnv: Readonly<Record<string, string | undefined>>
): Record<string, string> {
  if (execContext.kind !== 'host') {
    return { ARCHON_CLI_COMMAND: '', ...CHILD_TELEMETRY_OFF };
  }
  return hostEnvironment(process.env, archonCliShimPath({ ...process.env, ...baseEnv }));
}

/**
 * The host branch of {@link hostCliEnvironment}, apart from the shim it installs, so
 * {@link EXEC_NODE_ENVIRONMENT_NAMES} can read its keys at load.
 */
function hostEnvironment(
  env: NodeJS.ProcessEnv,
  searchPath: ReturnType<typeof archonCliShimPath>
): Record<string, string> {
  return {
    ARCHON_CLI_COMMAND: env.ARCHON_CLI_COMMAND ?? '',
    ...archonHomeEnv(env),
    ...(searchPath ? { [searchPath[0]]: searchPath[1] } : {}),
  };
}

/**
 * What the engine sets for script nodes only (a dry run sets it for every node). Named
 * Python scripts run from the frozen capture, and CPython writes bytecode caches beside any
 * module it imports. A cache landing in the capture would change it under the run and fail
 * the next integrity check with a misleading message. Inline scripts have no siblings, so
 * the flag costs them nothing.
 */
export const SCRIPT_NODE_ENVIRONMENT = { PYTHONDONTWRITEBYTECODE: '1' } as const;

/**
 * Every name the engine gives a bash or script node, on the host or in a container, read
 * from the builders' own keys. A name only one of them gets counts too: validation does not
 * know where a run will execute. The blank env keeps this machine's settings out of it, and
 * `PATH` stands for the search path however the platform spells it.
 */
export const EXEC_NODE_ENVIRONMENT_NAMES: ReadonlySet<string> = new Set(
  Object.keys({
    ...buildExecNodeEnvironment({
      artifactsDir: '',
      stateDir: '',
      logDir: '',
      workflowId: '',
      baseBranch: '',
      userMessage: '',
      loopPrevOutput: '',
      typedArtifactsFile: '',
      nodeOutcomesFile: '',
      nodeExecution: null,
      inputEnvKeys: [],
    }),
    ...hostEnvironment({}, ['PATH', '']),
    ...hostCliEnvironment({ kind: 'container', containerId: '' }, {}),
    ...SCRIPT_NODE_ENVIRONMENT,
  })
);

function packDirEnvValue(scope: PackDirScope | undefined): string {
  return scope === undefined || scope.kind === 'none' ? '' : packDirOrThrow(scope);
}
