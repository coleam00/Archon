import {
  type RunNodeScope,
  walkProviderInvokingNodes,
  walkRunProviderNodes,
} from './dag/capability-preflight';
import {
  assertRunModelEfforts,
  collectRunModelEfforts,
  type ModelListingUnavailable,
  type RunModelEffort,
} from './run-model-efforts';
import { getArchonConfigPath } from '@archon/paths/archon-paths';
import {
  type ExecutionContext,
  type ProviderRegistry,
  type NodeConfig,
  type StoredCredentialKind,
  consumesStoredCredential,
  requireProvider,
  unconsumedStoredCredentialReason,
  NoDefaultProviderError,
} from '@archon/provider-contract';
import {
  createRunAiConfigurationSnapshot,
  readRunAiConfigurationSnapshot,
  restoreRunAiConfigurationDefaults,
} from './run-ai-configuration';
import { RunPreflightRefusedError } from './run-preflight-refusal';
import type { RunAiConfigurationSnapshot } from './schemas/run-ai-configuration';
import type { NodeCredential } from './schemas/node-execution';
import type { CredentialSource, CredentialStatus } from '@archon/provider-contract';
import type { RunCredentialSelection, WorkflowConfig, WorkflowDeps } from './deps';
import { isLoopNode, type DagNode, type ResolvedWorkflow, type WorkflowRun } from './schemas';
import {
  buildBaseAiProfile,
  readUserAiPrefs,
  UserAiPrefsError,
  type UserAiPrefsLayer,
} from './base-ai-profile';
import { readComposedFanOutBody } from './compiled-command';
import {
  assistantModelDefaults,
  resolveWorkflowModelScope,
  type WorkflowModelScope,
} from './node-model-resolution';
import {
  applyResolvedRunModelOverrides,
  createRunModelBindingsMetadata,
  readRunModelBindingsMetadata,
  resolveRunModelOverrides,
} from './model-validation';
import type {
  ResolvedAiProfile,
  ResolvedRunModelOverrides,
  RunModelOverrides,
  RunModelBindingsMetadata,
} from './model-validation';
import { applyWorkflowRunConfigLayer, readWorkflowRunConfigMetadata } from './run-config';
import type {
  WorkflowRunConfigInput,
  WorkflowRunConfigLayer,
  WorkflowRunConfigMetadata,
} from './schemas/run-config';
import { createLogger } from '@archon/paths';
import { withoutTelemetryChoice } from '@archon/paths/telemetry-env';

export { assistantModelDefaults, resolveWorkflowModelScope } from './node-model-resolution';

const log = createLogger('workflow.run-preflight');

export interface RunAiConfigurationOptions {
  codebaseId?: string;
  userId?: string;
  continuationRun?: WorkflowRun;
  aiConfigurationRun?: Pick<WorkflowRun, 'metadata'>;
  inheritAiConfiguration?: boolean;
  runConfig?: WorkflowRunConfigInput;
  modelOverrideLayer?:
    | { kind: 'raw'; overrides: RunModelOverrides }
    | { kind: 'resolved'; overrides: ResolvedRunModelOverrides };
  /**
   * Where the project `.archon/config.yaml` is read, when not `cwd`: the run's capture
   * when its definitions came from the base branch (`runProjectConfigRoot`). Provider
   * lookups keep `cwd`.
   */
  configRoot?: string;
}

/**
 * Managed database values still in effect: a value a later layer replaced is no longer
 * delivered, so it is not protected. Preflight and the executor both apply this rule,
 * the executor again after it layers GitHub and provider credentials over the env.
 */
export function effectiveDbCredentialValues(
  dbEnvVars: Record<string, string>,
  envVars: Record<string, string> | undefined
): string[] {
  return Object.entries(dbEnvVars).flatMap(([key, value]) =>
    envVars?.[key] === value ? [value] : []
  );
}

export function applyRunEnvironment(
  fileConfig: WorkflowConfig,
  dbEnvVars: Record<string, string>,
  layer?: WorkflowRunConfigLayer
): WorkflowConfig {
  const config = applyWorkflowRunConfigLayer(
    { ...fileConfig, envVars: { ...fileConfig.envVars, ...dbEnvVars } },
    layer
  );
  config.envVars = withoutTelemetryChoice(config.envVars ?? {});
  config.protectedCredentialValues = [
    ...new Set([
      ...(config.protectedCredentialValues ?? []),
      ...effectiveDbCredentialValues(dbEnvVars, config.envVars),
    ]),
  ];
  return config;
}

export async function prepareRunAiConfiguration(
  ...args: Parameters<typeof prepareAiConfiguration>
): Promise<PreparedRunAiConfiguration> {
  try {
    return await prepareAiConfiguration(...args);
  } catch (error) {
    throw withInstallHint(args[0].providers, error);
  }
}

// The resolvers that throw NoDefaultProviderError are pure and shared with the executor,
// which holds no registry. Preflight does, so it adds the install hint here.
function withInstallHint(providers: ProviderRegistry, error: unknown): unknown {
  return error instanceof NoDefaultProviderError
    ? new NoDefaultProviderError(getArchonConfigPath(), providers)
    : error;
}

type PreflightDeps = Pick<
  WorkflowDeps,
  | 'providers'
  | 'loadConfig'
  | 'getUserAiPrefs'
  | 'getAgentProvider'
  | 'sealRunConfig'
  | 'unsealRunConfig'
  | 'readRecordedProviderDefaults'
> & { store: Pick<WorkflowDeps['store'], 'getCodebaseEnvVars'> };

interface EffectiveRunConfig {
  effectiveRunConfig?: WorkflowRunConfigInput;
  runConfigMetadata?: WorkflowRunConfigMetadata;
}

async function prepareAiConfiguration(
  deps: PreflightDeps,
  workflow: ResolvedWorkflow,
  cwd: string,
  options: RunAiConfigurationOptions = {}
): Promise<PreparedRunAiConfiguration> {
  const executionUserId = options.continuationRun
    ? (options.continuationRun.user_id ?? undefined)
    : options.userId;
  const { effectiveRunConfig, runConfigMetadata } = resolveEffectiveRunConfig(deps, options);
  const fileConfig = await deps.loadConfig(options.configRoot ?? cwd);
  const dbEnvVars = options.codebaseId
    ? await deps.store.getCodebaseEnvVars(options.codebaseId)
    : {};
  const config = applyRunEnvironment(fileConfig, dbEnvVars, effectiveRunConfig?.layer);
  const snapshot = readRecordedAiConfiguration(deps, options);
  if (snapshot) restoreRunAiConfigurationDefaults(deps.providers, config, snapshot);
  const baseAiProfile = snapshot
    ? snapshot.baseAiProfile
    : buildBaseAiProfile(
        await loadUserAiPrefs(deps, executionUserId),
        fileConfig,
        effectiveRunConfig?.layer
      );
  const resolvedModelOverrides = resolveModelOverrides(
    deps.providers,
    options,
    snapshot,
    baseAiProfile
  );
  const aiProfile = applyResolvedRunModelOverrides(baseAiProfile, resolvedModelOverrides);
  const modelBindingsMetadata = createRunModelBindingsMetadata(resolvedModelOverrides, aiProfile);
  const unresolved = resolveRunModels(deps.providers, workflow, config, aiProfile).filter(
    r => r.model === undefined
  );
  if (!snapshot) await resolveCredentialModels(deps, cwd, config, unresolved);
  const aiConfigurationSnapshot =
    snapshot ??
    createRunAiConfigurationSnapshot(deps.providers, config, baseAiProfile, resolvedModelOverrides);
  if (!snapshot) restoreRunAiConfigurationDefaults(deps.providers, config, aiConfigurationSnapshot);
  const scope = resolveWorkflowModelScope(
    workflow,
    config.assistant,
    assistantModelDefaults(config),
    aiProfile
  );
  const prepared = { config, aiProfile, scope };
  return {
    aiConfigurationSnapshot,
    config,
    dbEnvVars,
    baseAiProfile,
    aiProfile,
    resolvedModelOverrides,
    modelBindingsMetadata,
    scope,
    effectiveRunConfig,
    runConfigMetadata,
    executionUserId,
    ...(options.codebaseId !== undefined ? { codebaseId: options.codebaseId } : {}),
    requirements: collectRunCredentialRequirements(deps.providers, workflow, prepared),
    modelEfforts: collectRunModelEfforts(deps.providers, workflow.nodes, prepared),
    credentialSources: [],
  };
}

/** A continuation restores the run config it sealed at start; a fresh run seals its own. */
function resolveEffectiveRunConfig(
  deps: Pick<WorkflowDeps, 'sealRunConfig' | 'unsealRunConfig'>,
  options: RunAiConfigurationOptions
): EffectiveRunConfig {
  if (options.continuationRun !== undefined) {
    const runConfigMetadata = readWorkflowRunConfigMetadata(options.continuationRun.metadata);
    if (!runConfigMetadata) return { runConfigMetadata };
    if (!deps.unsealRunConfig) {
      throw new Error('This Archon build cannot restore persisted workflow run config.');
    }
    return {
      runConfigMetadata,
      effectiveRunConfig: {
        layer: deps.unsealRunConfig(runConfigMetadata),
        source: runConfigMetadata.source,
      },
    };
  }
  const effectiveRunConfig = options.runConfig;
  if (!effectiveRunConfig) return { effectiveRunConfig };
  if (!deps.sealRunConfig) {
    throw new Error('This Archon build cannot persist workflow run config.');
  }
  return {
    effectiveRunConfig,
    runConfigMetadata: deps.sealRunConfig(effectiveRunConfig.layer, effectiveRunConfig.source),
  };
}

/**
 * The AI configuration recorded on the continued run, else on the run this one inherits
 * from. An inherited configuration refuses a fresh run's own AI overrides unless the
 * caller asked to inherit it.
 */
function readRecordedAiConfiguration(
  deps: Pick<WorkflowDeps, 'providers' | 'readRecordedProviderDefaults'>,
  options: RunAiConfigurationOptions
): RunAiConfigurationSnapshot | undefined {
  const snapshot =
    readRunAiConfigurationSnapshot(deps, options.continuationRun?.metadata) ??
    readRunAiConfigurationSnapshot(deps, options.aiConfigurationRun?.metadata);
  if (
    snapshot &&
    options.aiConfigurationRun &&
    !options.continuationRun &&
    !options.inheritAiConfiguration &&
    overridesAiConfiguration(options)
  ) {
    throw new Error('Cannot override AI configuration inherited from a recorded run.');
  }
  return snapshot;
}

function overridesAiConfiguration(options: RunAiConfigurationOptions): boolean {
  const layer = options.runConfig?.layer;
  if (options.modelOverrideLayer) return true;
  return (
    layer !== undefined &&
    ['assistant', 'assistants', 'tiers', 'aliases'].some(key => Object.hasOwn(layer, key))
  );
}

/** The preferences of the user a run executes as; none without a user or a database. */
export async function loadUserAiPrefs<Prefs extends UserAiPrefsLayer>(
  deps: { getUserAiPrefs?: (userId: string) => Promise<Prefs> },
  executionUserId: string | undefined
): Promise<Partial<Prefs> | UserAiPrefsError> {
  const { getUserAiPrefs } = deps;
  return getUserAiPrefs && executionUserId
    ? readUserAiPrefs(() => getUserAiPrefs(executionUserId))
    : {};
}

/**
 * Why the recorded profile would miss names the user's preferences decide. An unusable tier
 * or alias is recorded as stored, so only a tier left to an unusable default is missing.
 */
function incompleteProfileError(profile: ResolvedAiProfile): UserAiPrefsError | undefined {
  if (profile.userPrefsError) return profile.userPrefsError;
  return Object.entries(profile.unusableUserBindings ?? {}).find(
    ([name]) => !Object.hasOwn(profile.aliases, name)
  )?.[1];
}

/**
 * The nodes that start a child run. A child resolves its models against this run's recorded
 * profile, so these need that profile complete whatever the child's own models are.
 */
function childRunNodes(nodes: readonly DagNode[]): DagNode[] {
  return nodes.flatMap(node => {
    if (node.kind === 'workflow') return [node];
    if (isLoopNode(node)) return childRunNodes(node.loop.nodes);
    return childRunNodes(readComposedFanOutBody(node) ?? []);
  });
}

/**
 * The nodes a run would refuse because the user's preferences cannot be used, and why, for
 * the callers that report problems and prepare no run. `workflow` is collapsed, as a run's
 * is: a workflow-level model no node uses needs nothing.
 */
export function userAiPrefsRefusals(
  workflow: Parameters<typeof resolveWorkflowModelScope>[0] & {
    readonly nodes: readonly DagNode[];
  },
  config: Pick<WorkflowConfig, 'assistant'> & Parameters<typeof assistantModelDefaults>[0],
  aiProfile: ResolvedAiProfile
): { nodeId: string; error: UserAiPrefsError }[] {
  if (!aiProfile.userPrefsError && !aiProfile.unusableUserBindings) return [];
  const error = incompleteProfileError(aiProfile);
  const refusals = error
    ? childRunNodes(workflow.nodes).map(node => ({ nodeId: node.id, error }))
    : [];
  const assistantModels = assistantModelDefaults(config);
  walkProviderInvokingNodes(
    workflow.nodes,
    {
      scope: resolveWorkflowModelScope(workflow, config.assistant, assistantModels, aiProfile),
      assistantModels,
      aiProfile,
      persistSessions: false,
    },
    ({ node, resolved }) => {
      if (!resolved.ok && resolved.error instanceof UserAiPrefsError) {
        refusals.push({ nodeId: node.id, error: resolved.error });
      }
    }
  );
  return refusals;
}

/**
 * The providers and models a start needs, or the refusal of the first binding it cannot use.
 * Every AI node counts, also one a `when:` may skip: that is only known once the run spends.
 */
function resolveRunModels(
  providers: ProviderRegistry,
  workflow: ResolvedWorkflow,
  config: WorkflowConfig,
  aiProfile: ResolvedAiProfile
): RunCredentialRequirement[] {
  const incomplete = incompleteProfileError(aiProfile);
  if (incomplete && childRunNodes(workflow.nodes).length > 0) throw incomplete;
  const scope = resolveWorkflowModelScope(
    workflow,
    config.assistant,
    assistantModelDefaults(config),
    aiProfile
  );
  if (scope.provider !== undefined) requireProvider(providers, scope.provider);
  return collectRunCredentialRequirements(providers, workflow, { config, aiProfile, scope });
}

/** The AI profile a run would resolve with; throws what the run's preparation throws. */
export function resolveDryRunAiProfile(
  providers: ProviderRegistry,
  workflow: ResolvedWorkflow,
  config: WorkflowConfig,
  baseAiProfile: ResolvedAiProfile,
  modelOverrides: RunModelOverrides | undefined
): ResolvedAiProfile {
  try {
    const aiProfile = applyResolvedRunModelOverrides(
      baseAiProfile,
      resolveRunModelOverrides(providers, baseAiProfile, modelOverrides)
    );
    resolveRunModels(providers, workflow, config, aiProfile);
    return aiProfile;
  } catch (error) {
    throw withInstallHint(providers, error);
  }
}

/** Recorded overrides win, then a continuation's persisted bindings, then this dispatch's. */
function resolveModelOverrides(
  providers: ProviderRegistry,
  options: RunAiConfigurationOptions,
  snapshot: RunAiConfigurationSnapshot | undefined,
  baseAiProfile: ResolvedAiProfile
): ResolvedRunModelOverrides {
  const persistedModelBindings =
    !snapshot && options.continuationRun
      ? readRunModelBindingsMetadata(providers, options.continuationRun.metadata)
      : undefined;
  const layer = options.modelOverrideLayer;
  return (
    snapshot?.modelOverrides ??
    persistedModelBindings?.overrides ??
    (layer?.kind === 'resolved'
      ? layer.overrides
      : resolveRunModelOverrides(providers, baseAiProfile, layer?.overrides))
  );
}

/** Pin the model a provider's credential resolves to, for providers no node names a model for. */
async function resolveCredentialModels(
  deps: Pick<WorkflowDeps, 'getAgentProvider'>,
  cwd: string,
  config: WorkflowConfig,
  unresolved: readonly RunCredentialRequirement[]
): Promise<void> {
  for (const provider of new Set(unresolved.map(r => r.provider))) {
    const runtime = deps.getAgentProvider(provider);
    if (!runtime.resolveCredentialModel) continue;
    const model = await runtime.resolveCredentialModel({
      cwd,
      assistantConfig: config.assistants[provider],
    });
    if (model !== undefined) {
      config.assistants = {
        ...config.assistants,
        [provider]: { ...config.assistants[provider], model },
      };
    }
  }
}

/**
 * Where one provider of a run execution takes its credential for a vendor: a stored
 * credential by name, chosen at this start or resume, or the provider's native login.
 */
export type RunCredentialSource =
  | (Extract<NodeCredential, { source: 'archon' }> & {
      provider: string;
      scope: 'project' | 'install';
    })
  | { provider: string; vendor?: string; source: 'native' };

export interface PreparedRunAiConfiguration {
  aiConfigurationSnapshot: RunAiConfigurationSnapshot;
  requirements: readonly RunCredentialRequirement[];
  /**
   * Per provider and vendor, the credential this execution spends, filled by
   * {@link assertRunCredentials} at this start or resume. Delivery delivers exactly the
   * stored ones, by name, and the run records all of them (`run_credential_sources`).
   */
  credentialSources: RunCredentialSource[];
  /** Every model and effort pairing the run's AI nodes send, with the setting that chose it. */
  modelEfforts: readonly RunModelEffort[];
  config: WorkflowConfig;
  dbEnvVars: Record<string, string>;
  baseAiProfile: ResolvedAiProfile;
  aiProfile: ResolvedAiProfile;
  resolvedModelOverrides: ResolvedRunModelOverrides;
  modelBindingsMetadata: RunModelBindingsMetadata;
  scope: WorkflowModelScope;
  effectiveRunConfig?: WorkflowRunConfigInput;
  runConfigMetadata?: WorkflowRunConfigMetadata;
  /** The user the run executes as: their AI preferences apply. Never chooses a credential. */
  executionUserId?: string;
  /** The run's project, whose credential defaults apply; none: the install's. */
  codebaseId?: string;
}
export interface RunCredentialRequirement {
  settingSources?: NodeConfig['settingSources'];
  provider: string;
  model?: string;
  vendor?: string;
}

export function collectRunCredentialRequirements(
  providers: ProviderRegistry,
  workflow: ResolvedWorkflow,
  prepared: RunNodeScope
): RunCredentialRequirement[] {
  const requirements = new Map<string, RunCredentialRequirement>();
  walkRunProviderNodes(providers, workflow.nodes, prepared, (node, { provider, model }) => {
    requirements.set(JSON.stringify([provider, model, node.settingSources]), {
      provider,
      model,
      ...(node.settingSources !== undefined ? { settingSources: node.settingSources } : {}),
      vendor: requireProvider(providers, provider).credentials.vendorFor(model),
    });
  });
  return [...requirements.values()];
}

export class WorkflowCredentialPreflightError extends RunPreflightRefusedError {
  constructor(requirement: RunCredentialRequirement, reason: string) {
    super(
      `Credential preflight failed for provider '${requirement.provider}'${requirement.vendor ? ` (vendor '${requirement.vendor}')` : ''}: ${reason}`
    );
    this.name = 'WorkflowCredentialPreflightError';
  }
}

/**
 * A credential check that could not decide, which the run starts despite. A bad
 * credential behind it then fails the first AI node as `auth`.
 */
export interface InconclusiveCredentialCheck {
  provider: string;
  vendor?: string;
  source: CredentialSource;
  evidence: string;
}

/** What preflight could not decide; the caller that owns the run records it. */
export interface RunPreflightNotes {
  credentials: InconclusiveCredentialCheck[];
  modelListings: ModelListingUnavailable[];
}

export function credentialRefusal(
  requirement: RunCredentialRequirement,
  status: CredentialStatus
): WorkflowCredentialPreflightError {
  switch (status.state) {
    case 'not_connected':
      return new WorkflowCredentialPreflightError(
        requirement,
        'no usable login; connect a credential or log in with the provider'
      );
    case 'unusable':
      return new WorkflowCredentialPreflightError(
        requirement,
        `credential cannot be used: ${status.evidence}`
      );
    case 'check_failed':
      return new WorkflowCredentialPreflightError(
        requirement,
        `could not verify: ${status.evidence}`
      );
    case 'usable':
    case 'not_checked':
      return new WorkflowCredentialPreflightError(
        requirement,
        'credential adapter returned an unsupported stored status'
      );
  }
}

/** Refuses a definite bad credential; returns a check that could not decide. */
export function assertCredentialStatus(
  requirement: RunCredentialRequirement,
  status: CredentialStatus
): InconclusiveCredentialCheck | undefined {
  switch (status.state) {
    case 'usable':
    case 'not_checked':
      return undefined;
    case 'check_failed':
      return {
        provider: requirement.provider,
        ...(requirement.vendor !== undefined ? { vendor: requirement.vendor } : {}),
        source: status.source,
        evidence: status.evidence,
      };
    case 'not_connected':
    case 'unusable':
      throw credentialRefusal(requirement, status);
  }
}

// A native probe can spawn the provider's CLI. When many runs launch at once, machine load
// slows that spawn well past a quiet machine's few seconds, so the bound leaves room for a
// launch burst. A definite answer still returns as soon as the probe has it.
const NATIVE_CREDENTIAL_TIMEOUT_MS = 60_000;

async function checkNativeCredential(
  deps: Pick<WorkflowDeps, 'getAgentProvider'>,
  prepared: PreparedRunAiConfiguration,
  requirement: RunCredentialRequirement,
  context: { cwd: string; execContext?: ExecutionContext }
): Promise<CredentialStatus> {
  // A container runs with only the environment Archon forwards, never the host's.
  const baseEnv = context.execContext?.kind === 'container' ? {} : process.env;
  const signal = AbortSignal.timeout(NATIVE_CREDENTIAL_TIMEOUT_MS);
  const timedOut = (): CredentialStatus => ({
    state: 'check_failed',
    source: 'native',
    evidence: `native authentication check timed out after ${NATIVE_CREDENTIAL_TIMEOUT_MS / 1000}s; the provider did not answer, which is not a definite authentication failure`,
  });
  let status: CredentialStatus;
  try {
    status = await deps.getAgentProvider(requirement.provider).checkCredential({
      ...context,
      settingSources: requirement.settingSources,
      model: requirement.model,
      assistantConfig: prepared.config.assistants[requirement.provider],
      env: {
        ...Object.fromEntries(
          Object.entries(baseEnv).flatMap(([key, value]) =>
            value === undefined ? [] : [[key, value]]
          )
        ),
        ...prepared.config.envVars,
      },
      signal,
    });
  } catch (error) {
    log.warn(
      { err: error as Error, provider: requirement.provider },
      'workflow.native_credential_check_failed'
    );
    if (signal.aborted) return timedOut();
    // The provider's raw error is not guaranteed redacted, so it stays in the log.
    return {
      state: 'check_failed',
      source: 'native',
      evidence: 'the native authentication check failed unexpectedly',
    };
  }
  // Some providers report their own abort as a failed check rather than throwing.
  if (status.state === 'check_failed' && signal.aborted) return timedOut();
  return status;
}

type CredentialCheckDeps = Pick<
  WorkflowDeps,
  'providers' | 'getAgentProvider' | 'selectRunCredential' | 'credentialStore' | 'listRunModels'
>;

const NO_SELECTION = 'could not read which stored credential to use';
const NO_STATUS = 'could not verify the stored credential';

/** Selections and statuses already read for this preflight, by vendor. */
interface StoredCredentialReads {
  selections: Map<string, RunCredentialSelection>;
  statuses: Map<string, CredentialStatus>;
}

/**
 * What the stored-credential check left for the native check: nothing when a stored
 * credential is connected, otherwise the kind of a stored credential this provider
 * cannot consume, which only explains a missing native login.
 */
type StoredCredentialOutcome =
  | {
      connected: true;
      selected: { name: string; scope: 'project' | 'install' };
      inconclusive?: InconclusiveCredentialCheck;
    }
  | { connected: false; unconsumedKind?: StoredCredentialKind };

/**
 * Selects the credential this execution spends for each vendor it needs (its project's
 * default, else the install's, see `selectRunCredential`) and refuses a refusal, a definite
 * bad credential, or an effort that credential's model listing proves unsupported
 * (`assertRunModelEfforts`). Returns what could not decide, which the run's owner records.
 * Each call selects again, so a start and every resume spend what is chosen at that moment.
 */
export async function assertRunCredentials(
  deps: CredentialCheckDeps,
  prepared: PreparedRunAiConfiguration,
  // Where the provider runs, which decides the native login it sees. A host checkout and
  // the worktree cut from it share the host login, so a host run is checked before
  // isolation. A container sees only what Archon forwards, so before the container exists
  // check stored credentials only; executeWorkflow checks it in the container context.
  context: { cwd: string; execContext?: ExecutionContext } | 'pending-container'
): Promise<RunPreflightNotes> {
  const reads: StoredCredentialReads = { selections: new Map(), statuses: new Map() };
  const sources = new Map<string, RunCredentialSource>();
  const inconclusive = new Map<string, InconclusiveCredentialCheck>();
  for (const requirement of prepared.requirements) {
    const stored = await checkStoredCredential(deps, prepared, requirement, reads);
    const { provider, vendor } = requirement;
    sources.set(
      JSON.stringify([provider, vendor]),
      stored.connected && vendor
        ? { provider, vendor, source: 'archon', ...stored.selected }
        : { provider, ...(vendor !== undefined ? { vendor } : {}), source: 'native' }
    );
    let check = stored.connected ? stored.inconclusive : undefined;
    if (!stored.connected && context !== 'pending-container') {
      check = await assertNativeCredential(
        deps,
        prepared,
        requirement,
        context,
        stored.unconsumedKind
      );
    }
    // Requirements that differ only by model often share one result; record it once.
    if (check) inconclusive.set(JSON.stringify(check), check);
  }
  for (const check of inconclusive.values()) {
    log.warn(check, 'workflow.credential_check_inconclusive');
  }
  prepared.credentialSources = [...sources.values()];
  return {
    credentials: [...inconclusive.values()],
    modelListings: await assertRunModelEfforts(deps, prepared, context),
  };
}

/**
 * The stored-credential half of preflight, which doctor's credentials row asks too, so both
 * give one answer. Throws where a run is refused.
 */
export async function checkStoredCredential(
  deps: Pick<CredentialCheckDeps, 'providers' | 'selectRunCredential' | 'credentialStore'>,
  prepared: Pick<PreparedRunAiConfiguration, 'codebaseId'>,
  requirement: RunCredentialRequirement,
  reads: StoredCredentialReads = { selections: new Map(), statuses: new Map() }
): Promise<StoredCredentialOutcome> {
  const { provider, vendor } = requirement;
  const select = deps.selectRunCredential;
  // A file store, or a host without the stored-credential port, holds no stored
  // credentials: the provider authenticates natively.
  if (deps.credentialStore === 'files' || !select || !vendor) return { connected: false };
  const selection = await readOnce(reads.selections, vendor, requirement, NO_SELECTION, () =>
    select(prepared.codebaseId, vendor)
  );
  if (selection.state === 'refused') {
    throw new WorkflowCredentialPreflightError(requirement, selection.message);
  }
  if (selection.state === 'native') return { connected: false };
  // A stored credential this provider cannot consume is never delivered to it, so the
  // provider must authenticate natively; the stored kind only explains a missing login.
  if (
    !consumesStoredCredential(
      requireProvider(deps.providers, provider).credentials,
      vendor,
      selection.kind
    )
  ) {
    return { connected: false, unconsumedKind: selection.kind };
  }
  // A selected credential removed since it was selected is `not_connected`, which refuses.
  const status = await readOnce(reads.statuses, vendor, requirement, NO_STATUS, () =>
    selection.getStatus()
  );
  const inconclusive = assertCredentialStatus(requirement, status);
  const selected = { name: selection.name, scope: selection.scope };
  return inconclusive ? { connected: true, selected, inconclusive } : { connected: true, selected };
}

/** `read` once per preflight under `key`; a read that throws refuses the requirement. */
async function readOnce<T>(
  cache: Map<string, T>,
  key: string,
  requirement: RunCredentialRequirement,
  failure: string,
  read: () => Promise<T>
): Promise<T> {
  const cached = cache.get(key);
  if (cached !== undefined) return cached;
  let value: T;
  try {
    value = await read();
  } catch {
    throw new WorkflowCredentialPreflightError(requirement, failure);
  }
  cache.set(key, value);
  return value;
}

async function assertNativeCredential(
  deps: CredentialCheckDeps,
  prepared: PreparedRunAiConfiguration,
  requirement: RunCredentialRequirement,
  context: { cwd: string; execContext?: ExecutionContext },
  unconsumedKind: StoredCredentialKind | undefined
): Promise<InconclusiveCredentialCheck | undefined> {
  const { provider, vendor } = requirement;
  const status = await checkNativeCredential(deps, prepared, requirement, context);
  if (unconsumedKind && vendor && status.state === 'not_connected') {
    throw new WorkflowCredentialPreflightError(
      requirement,
      unconsumedStoredCredentialReason(deps.providers, provider, vendor, unconsumedKind)
    );
  }
  return assertCredentialStatus(requirement, status);
}

export class StoredCredentialDeliveryError extends Error {
  constructor(
    readonly vendor: string,
    readonly status: CredentialStatus
  ) {
    super(`Stored credential delivery failed for '${vendor}'`);
    this.name = 'StoredCredentialDeliveryError';
  }
}
