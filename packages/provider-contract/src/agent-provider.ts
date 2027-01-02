import type { checkCredentialRequestSchema, diagnoseRequestSchema } from './plugin/wire';
import type { ListModelsRequest, ProviderDiagnostics, ProviderModelCatalog } from './information';
import { z } from 'zod';
import type { CredentialStatus } from './credential-status';
import type { ProviderCapabilities } from './capabilities';
import type { ProviderChunk } from './events';
import type { AssertNever, EffortRung } from './effort';
import type { StoredCredentialKind } from './registration';
import type { TurnMessage } from './turn-messages';

/**
 * Claude Agent SDK AgentDefinition — inline sub-agent available via the Task tool.
 * Mirrors the SDK's AgentDefinition type (sdk.d.ts), minus mcpServers and the
 * experimental critical-reminder field.
 */
export const agentDefinitionSchema = z.object({
  description: z.string().min(1, "'description' is required"),
  prompt: z.string().min(1, "'prompt' is required"),
  model: z.string().min(1).optional(),
  tools: z.array(z.string().min(1)).optional(),
  disallowedTools: z.array(z.string().min(1)).optional(),
  skills: z.array(z.string().min(1)).optional(),
  maxTurns: z.number().int().positive().optional(),
});

export type AgentDefinition = z.infer<typeof agentDefinitionSchema>;

export const settingSourcesSchema = z.array(z.enum(['project', 'user', 'local']));

export interface PiExtensionPosture {
  /** Load Pi's native user and project extensions. Enabled by default; extension
   * tools and MCP clients remain the user's responsibility. */
  enableExtensions?: boolean;
  /** Bind Pi's extension UI context and forward notifications into the stream.
   * Enabled by default when extensions are enabled. */
  interactive?: boolean;
  /** ExtensionRunner flags applied before session_start, equivalent to Pi CLI
   * flags. Unknown keys are ignored; requires extensions to be enabled. */
  extensionFlags?: Record<string, boolean | string>;
}

/**
 * Everything a provider's stream yields, owned by `@archon/provider-contract`: its events,
 * then `result`, then `settled`.
 */
export type MessageChunk = ProviderChunk;

/**
 * The terminal `result` chunk. Providers build it by assignment on a value of this type
 * rather than from conditional spreads, so a misspelled key fails to compile.
 */
export type ResultChunk = Extract<MessageChunk, { type: 'result' }>;

/**
 * A system prompt that replaces the provider's own. Kept SDK-free so external
 * providers need no vendor SDK dependency.
 */
export const systemPromptInputSchema = z.union([z.string(), z.array(z.string())]);
export type SystemPromptInput = z.infer<typeof systemPromptInputSchema>;

/**
 * The text of a request's system prompt: an array's parts joined by a blank line. Every
 * provider reads the prompt through this, so a multi-part prompt is the same text whichever
 * provider runs it; how the text reaches the vendor SDK stays the provider's own.
 */
export function systemPromptText(systemPrompt: SystemPromptInput): string {
  return typeof systemPrompt === 'string' ? systemPrompt : systemPrompt.join('\n\n');
}

/**
 * Where a provider turn (or a deterministic bash/script subprocess) runs.
 *  - `host`      — directly on the Archon host process, inheriting its environment.
 *    This is today's behavior and the default everywhere.
 *  - `container` — inside a prepared isolation container (the folder-project
 *    container backend). The provider spawns its CLI via `docker exec` and
 *    receives only the Archon-managed env bag; `containerId` identifies the
 *    running container and `execUser` optionally pins the in-container uid/user.
 *
 * Isolation produces this context; workflows threads it through to providers.
 * The engine checks the provider's container capability before dispatch, so
 * providers must not silently downgrade a container turn to the host.
 */
export const executionContextSchema = z.discriminatedUnion('kind', [
  z.object({ kind: z.literal('host') }),
  z.object({
    kind: z.literal('container'),
    containerId: z.string(),
    execUser: z.string().optional(),
  }),
]);
export type ExecutionContext = z.infer<typeof executionContextSchema>;

/**
 * Env keys NEVER forwarded into a container via `docker exec -e` — the runner
 * image sets these correctly and a host/project value would break in-container
 * resolution (PATH must point at the in-container binaries; HOME must be the
 * container user's home). Read only by `dockerExecPrefix`.
 */
const CONTAINER_ENV_DENYLIST: ReadonlySet<string> = new Set([
  'PATH',
  'HOME',
  'PWD',
  'OLDPWD',
  'SHLVL',
]);

/**
 * `exec [-i] [-u user] [-w cwd] -e K=V... <container>`: the `docker exec` argv
 * every container command runs after. BOTH container exec paths (the Claude
 * spawn hook and the bash/script deterministic exec) build it here, so which
 * host env reaches a container can't drift between them. Env is delivered only
 * as `-e` flags, in insertion order; undefined values and denylisted keys are
 * left out.
 */
export function dockerExecPrefix(
  execContext: Extract<ExecutionContext, { kind: 'container' }>,
  options: {
    /** Keep stdin open (`-i`) for a command that reads it. */
    interactive: boolean;
    cwd?: string;
    env: Readonly<Record<string, string | undefined>>;
  }
): string[] {
  const args = ['exec'];
  if (options.interactive) args.push('-i');
  if (execContext.execUser) args.push('-u', execContext.execUser);
  if (options.cwd !== undefined) args.push('-w', options.cwd);
  for (const [key, value] of Object.entries(options.env)) {
    if (value === undefined || CONTAINER_ENV_DENYLIST.has(key)) continue;
    args.push('-e', `${key}=${value}`);
  }
  args.push(execContext.containerId);
  return args;
}

/**
 * A stored credential the run spends, as request data: a pasted key, or
 * a subscription's raw OAuth grant. `vendor` is the credential vendor id (`openai`,
 * `github-copilot`, ...), not a provider id.
 */
export const userCredentialSchema = z.discriminatedUnion('kind', [
  z.strictObject({ vendor: z.string().min(1), kind: z.literal('api_key'), key: z.string().min(1) }),
  z.strictObject({
    vendor: z.string().min(1),
    kind: z.literal('oauth'),
    grant: z.record(z.string(), z.json()),
  }),
]);
export type UserCredential = z.infer<typeof userCredentialSchema>;
export type UserCredentialKinds = AssertNever<
  | Exclude<StoredCredentialKind, UserCredential['kind']>
  | Exclude<UserCredential['kind'], StoredCredentialKind>
>;

// An OAuth grant's secrets: its access and refresh tokens, and OpenAI's OIDC token.
// Its other fields are public provider metadata.
const OAUTH_SECRET_FIELDS = ['access', 'refresh', 'id_token'] as const;

/** The secret values in one OAuth grant: its access and refresh tokens and OIDC token. */
export function oauthGrantSecretValues(grant: Readonly<Record<string, unknown>>): string[] {
  return OAUTH_SECRET_FIELDS.flatMap(field => {
    const value = grant[field];
    return typeof value === 'string' && value.length > 0 ? [value] : [];
  });
}

/** The exact secret values in `credentials`, for scrubbing output that echoes one. */
export function userCredentialSecretValues(credentials: readonly UserCredential[]): string[] {
  return [
    ...new Set(
      credentials.flatMap(credential =>
        credential.kind === 'api_key' ? [credential.key] : oauthGrantSecretValues(credential.grant)
      )
    ),
  ];
}

/**
 * Universal request options accepted by all providers.
 * Provider-specific fields go through `nodeConfig` and `assistantConfig` in SendQueryOptions.
 */
export interface AgentRequestOptions {
  model?: string;
  abortSignal?: AbortSignal;
  systemPrompt?: SystemPromptInput;
  /**
   * Instructions added to the provider's own system prompt. A provider that
   * cannot extend its prompt uses them as its system prompt. A `systemPrompt`
   * takes precedence, using the provider's native behavior.
   */
  appendSystemPrompt?: string;
  outputFormat?: { type: 'json_schema'; schema: Record<string, unknown> };
  env?: Record<string, string>;
  /**
   * Names in `env` protected from node overrides and custom-provider credential
   * selection. Protection alone does not identify a stored-credential delivery.
   */
  protectedEnvKeys?: readonly string[];
  /** Names in `env` delivered from the stored credential the run spends. */
  userCredentialEnvKeys?: readonly string[];
  /**
   * The stored credentials the run spends that this provider consumes, as data. A provider
   * authenticates from them in memory and never puts them in a process or tool env.
   * Core sends them only to a provider that reads them.
   */
  userCredentials?: readonly UserCredential[];
  /**
   * The user's current credential for `vendor`, from the host that owns it. A provider that
   * would refresh a delivered OAuth grant asks here instead of refreshing it: the host
   * refreshes when needed and saves a rotation once, so no copy of the grant holds a spent
   * refresh token. Host-only: a plugin reaches it as an `_archon/current_credential` request.
   */
  currentUserCredential?: (vendor: string) => Promise<UserCredential>;
  maxBudgetUsd?: number;
  fallbackModel?: string;
  /**
   * Request an immutable fork of `resumeSessionId`. Exact-fork callers such as
   * named workflow resume must first verify `sessionFork === true`. Legacy session
   * reuse may still send this flag to resume-only providers, where behavior is
   * provider-specific and immutability is not guaranteed.
   */
  forkSession?: boolean;
  /**
   * With `forkSession: true`, fork `resumeSessionId` through this turn, inclusive: turns
   * after it are not in the fork. A turn id comes from an earlier result's `turnId`. A
   * provider that cannot find the turn fails; it never forks the whole session instead.
   */
  forkAtTurnId?: string;
  /**
   * In-process tools the model may call this turn. Defined once by the caller
   * (e.g. core's chat operation tools) and adapted per provider — Claude wraps each via
   * `createSdkMcpServer`/`tool()`, Codex via dynamic tools, Pi via `customTools`.
   * Providers without an in-process tool path ignore them. Gated on the
   * `nativeTools` capability.
   */
  nativeTools?: NativeTool[];
}

/**
 * What one provider's requests carry of the stored credentials a run spends: env its CLI reads, or
 * request data it authenticates from in memory. Credentials delivered as data come with
 * `current`, the owner to ask for their current values, so a provider never has to
 * refresh a copy itself.
 */
export type UserCredentialDelivery =
  | { env: Readonly<Record<string, string>>; userCredentials: readonly never[] }
  | {
      env: Readonly<Record<string, string>>;
      userCredentials: readonly UserCredential[];
      /** The vendor's current credential from its owner; see `currentUserCredential`. */
      current: (vendor: string) => Promise<UserCredential>;
    };

/**
 * `options` for a request of the provider `delivery` was made for. Its env lies over the
 * request's, named as the delivered credential env (`userCredentialEnvKeys`) and protected
 * from node overrides; its credentials travel as request data. This is the only way a
 * delivery joins a request: it never enters an env that another provider or process
 * inherits.
 */
export function withUserCredentials<T extends AgentRequestOptions>(
  options: T,
  delivery: UserCredentialDelivery | undefined
): T {
  if (delivery === undefined) return options;
  const keys = Object.keys(delivery.env);
  return {
    ...options,
    ...(keys.length > 0
      ? {
          env: { ...options.env, ...delivery.env },
          protectedEnvKeys: [...new Set([...(options.protectedEnvKeys ?? []), ...keys])],
        }
      : {}),
    userCredentialEnvKeys: keys,
    ...('current' in delivery && delivery.userCredentials.length > 0
      ? { userCredentials: delivery.userCredentials, currentUserCredential: delivery.current }
      : {}),
  };
}

/**
 * One property on a native tool's input object. `kind` is the discriminant the
 * provider converters switch on; each variant maps to exactly one SDK schema
 * form. `values` is a non-empty tuple, so an enum with no options is a compile
 * error rather than a provider-side runtime throw.
 */
export const nativeToolPropertySchema = z.discriminatedUnion('kind', [
  z.object({ kind: z.literal('string'), description: z.string().optional() }),
  z.object({
    kind: z.literal('enum'),
    values: z.tuple([z.string()], z.string()).check(z.minLength(1)).readonly(),
    description: z.string().optional(),
  }),
  z.object({ kind: z.literal('boolean'), description: z.string().optional() }),
]);
export type NativeToolProperty = z.infer<typeof nativeToolPropertySchema>;

/**
 * The input shape a native tool may declare. The flat form is a closed object of
 * string / string-enum / boolean properties plus the names of the required ones, which
 * every provider maps to its SDK's schema form. The `jsonSchema` form is an authored
 * JSON Schema: a provider advertises it to the model as written and passes the call's
 * arguments through, and the tool's handler is the one place they are validated.
 */
export const nativeToolInputSchema = z.union([
  z
    .object({
      properties: z.record(z.string(), nativeToolPropertySchema),
      required: z.array(z.string()).readonly(),
    })
    .refine(input => input.required.every(key => Object.hasOwn(input.properties, key)), {
      message: 'Required tool keys must be declared in properties',
      path: ['required'],
    }),
  z.object({ jsonSchema: z.record(z.string(), z.json()) }),
]);
export type NativeToolInputSchema = z.infer<typeof nativeToolInputSchema>;

/**
 * Build a NativeToolInputSchema while tying `required` to the property keys: a
 * name that is not a declared property is a compile error, where the erased
 * interface alone would accept any string. Preserve the property keys for typed
 * consumers while keeping `NativeTool` itself non-generic.
 */
export function defineNativeToolInputSchema<P extends Record<string, NativeToolProperty>>(input: {
  properties: P;
  required: readonly (keyof P & string)[];
}): typeof input {
  return input;
}

/**
 * A provider-neutral in-process tool. The handler runs in the host process and
 * closes over whatever live context it needs (DB, operations, conversation), so
 * `@archon/providers` never imports `@archon/core` — the tool crosses the
 * boundary as data + a function on the request options.
 *
 * `inputSchema` is the shape each provider maps to its SDK's schema form. A handler
 * that throws returns its message to the model as a failed tool call; the turn goes on.
 * `call.providerCallId` is the provider's own id for the call, for the handler's records.
 */
export interface NativeTool {
  name: string;
  description: string;
  inputSchema: NativeToolInputSchema;
  handler: (input: Record<string, unknown>, call?: { providerCallId: string }) => Promise<string>;
}

/**
 * Raw node configuration from workflow YAML.
 * Providers translate fields they understand; unknown fields are ignored.
 */
export interface NodeConfig {
  /** Node ID from the workflow DAG — used by providers for per-node isolation (e.g., session dirs). */
  nodeId?: string;
  mcp?: string;
  hooks?: unknown;
  skills?: string[];
  /** Exact provider plugin ids the node loads; every other user-installed plugin stays off. */
  plugins?: string[];
  /** Inline sub-agent definitions (keyed by kebab-case agent ID). */
  agents?: Record<string, AgentDefinition>;
  allowed_tools?: string[];
  denied_tools?: string[];
  /**
   * Per-node Pi extension posture, overriding provider defaults.
   */
  pi?: PiExtensionPosture;
  effort?: EffortRung;
  sandbox?: unknown;
  betas?: string[];
  /**
   * Per-node override for Claude Code settingSources — which filesystem
   * setting sources the SDK loads (CLAUDE.md, skills, commands, agents).
   * Overrides the assistant-level default; every source loads
   * when neither is set. Claude-only; other providers ignore it (the
   * dag-executor warns via the settingSources capability axis).
   */
  settingSources?: z.infer<typeof settingSourcesSchema>;
  idle_timeout?: number;
  /**
   * Per-node override for Claude's `agentProgressSummaries` flag (Phase 4 of #975).
   * When unset, workflow nodes default to `true` (so the Web UI gets AI-generated
   * `summary` fields on running `subtask` events every ~30s). Authors can explicitly set
   * `false` to opt out for a specific node.
   */
  agentProgressSummaries?: boolean;
  [key: string]: unknown;
}

/**
 * Typed admission transitions for one capped provider attempt. `admitted` reports that the
 * attempt proceeds; one that proceeds because its cap was removed mid-wait holds no slot, and
 * no `released` follows. A wait that is cancelled or fails ends without `admitted`.
 */
export interface ProviderAdmissionEvent {
  state: 'waiting' | 'admitted' | 'released';
  /** Provider registration ID. */
  provider: string;
  /** Slot holder ID; stable from `waiting` through `released` for one attempt. */
  attemptId: string;
  capacity: number;
}

/** The processes one `sendQuery` call started, for a caller that must know when they are gone. */
export interface TurnProcesses {
  /**
   * The pids that still run once the provider has stopped what it can. Waits for that stop, and
   * a few seconds for what it left to end. Rejects when it cannot be told.
   */
  running(): Promise<readonly number[]>;
  /** The caller asks no more. It must call this; the processes are not ended by it. */
  release(): void;
}

/**
 * Extended options for sendQuery, adding workflow-specific context.
 * The orchestrator path uses base AgentRequestOptions fields only.
 * The workflow path additionally passes nodeConfig and assistantConfig.
 */
export interface SendQueryOptions extends AgentRequestOptions {
  /**
   * Codex titles use empty capability declarations and a read-only sandbox.
   * Pi titles without a resume id use in-memory sessions. Other providers may ignore it.
   */
  purpose?: 'title-generation';
  /** Observer for capped-provider admission transitions (queue visibility, #2817). */
  onAdmission?: (event: ProviderAdmissionEvent) => void;
  /** Called once per call, when the provider's processes start. Host-only. */
  onProcesses?: (processes: TurnProcesses) => void;
  /**
   * Texts from the engine or from an operator, to deliver in order as user messages into
   * this call's live session while its turn runs, without interrupting it. The engine
   * passes it only to a provider that declares `turnMessages`. The provider calls each
   * message's `delivered` once its runtime has the text, or `refused` with the runtime's
   * error, and stops reading when its turn ends. A message it reports neither for is
   * recorded as not delivered.
   */
  turnMessages?: AsyncIterable<TurnMessage>;
  /** Raw YAML node config — provider translates internally to SDK-specific options. */
  nodeConfig?: NodeConfig;
  /** Per-provider defaults from .archon/config.yaml assistants section. */
  assistantConfig?: Record<string, unknown>;
  /**
   * Execution target for this turn. Absent or `host` runs on the host;
   * `container` requires the provider capability checked by the engine before dispatch.
   */
  execContext?: ExecutionContext;
}

/**
 * Generic agent provider interface.
 * Allows supporting multiple agent providers (Claude, Codex, etc.)
 */
export interface IAgentProvider {
  diagnose?(
    request: Omit<z.infer<typeof diagnoseRequestSchema>, 'assistantConfig'> & {
      assistantConfig?: SendQueryOptions['assistantConfig'];
      signal: AbortSignal;
    }
  ): Promise<ProviderDiagnostics>;

  /**
   * List the models the connection for `request.scope` offers.
   *
   * - `install` lists what the provider's native login or the install env offers, and
   *   answers `not_connected` when there is none.
   * - `user` authenticates only from the delivered credentials (the `env` keys named in
   *   `userCredentialEnvKeys`, and `userCredentials`) and never falls back to the
   *   install login. The host answers `not_connected` itself when the user has none.
   *
   * A provider that cannot discover models answers `unsupported`. A lookup that does not
   * finish answers `failed` with a reason that carries no secret. Throwing is for
   * unexpected bugs only.
   */
  listModels(
    request: Omit<ListModelsRequest, 'assistantConfig'> & {
      assistantConfig?: SendQueryOptions['assistantConfig'];
      env: Record<string, string>;
      protectedEnvKeys?: readonly string[];
      signal: AbortSignal;
    }
  ): Promise<ProviderModelCatalog>;

  resolveCredentialModel?(request: {
    model?: string;
    assistantConfig?: SendQueryOptions['assistantConfig'];
    cwd: string;
  }): Promise<string | undefined>;

  /** Check the credential this provider uses when Archon delivers none. */
  checkCredential(
    request: Omit<z.infer<typeof checkCredentialRequestSchema>, 'assistantConfig'> & {
      assistantConfig?: SendQueryOptions['assistantConfig'];
      env: Record<string, string>;
      signal: AbortSignal;
    }
  ): Promise<CredentialStatus>;

  /**
   * Send a message and get streaming response.
   * @param prompt - User message or prompt
   * @param cwd - Working directory for the provider
   * @param resumeSessionId - Optional session ID to resume
   * @param options - Optional request options (universal + nodeConfig + assistantConfig)
   */
  sendQuery(
    prompt: string,
    cwd: string,
    resumeSessionId?: string,
    options?: SendQueryOptions
  ): AsyncGenerator<MessageChunk>;

  /**
   * Get the provider type identifier (e.g. 'claude', 'codex').
   */
  getType(): string;

  /**
   * Get the provider's capability flags.
   * Registered factories bind this view to the registry descriptor's declaration.
   */
  getCapabilities(): ProviderCapabilities;
}

/** Host providers inherit native configuration; container children receive only the request bag. */
export function buildProviderSubprocessEnv(
  requestOptions?: Pick<SendQueryOptions, 'env' | 'execContext'>
): NodeJS.ProcessEnv {
  return {
    ...(requestOptions?.execContext?.kind === 'container' ? { TERM: 'dumb' } : process.env),
    ...requestOptions?.env,
  };
}
