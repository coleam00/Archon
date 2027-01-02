/**
 * Claude Agent SDK wrapper
 * Provides async generator interface for streaming Claude responses
 *
 * Type Safety Pattern:
 * - Uses `Options` type from SDK for query configuration
 * - SDK message types have strict type checking for content blocks
 * - Content blocks are typed via inline assertions for clarity
 *
 * Authentication:
 * - Credentials reach the subprocess via process.env (host runs only, already
 *   cleaned by stripCwdEnv) PLUS any per-request `requestOptions.env`, merged LAST.
 *   A delivered stored credential (`userCredentialEnvKeys`: the run's project
 *   default, else the install's) replaces every Claude credential in the env.
 *   `buildRequestSubprocessEnv` logs `claude.credential_input` from that final env:
 *   what Archon handed Claude Code, not which source Claude Code then picks (its
 *   settings or a cloud backend can still decide).
 *
 * Binary resolution:
 * - In compiled binaries, `pathToClaudeCodeExecutable` is resolved from
 *   `CLAUDE_BIN_PATH` env or `assistants.claude.claudeBinaryPath` config;
 *   see ./binary-resolver.ts. In dev mode the resolver returns undefined
 *   and the SDK picks its bundled per-platform native binary (Mach-O/ELF/PE
 *   from `@anthropic-ai/claude-agent-sdk-<platform>` optional dep). See
 *   `shouldPassNoEnvFile` for the `--no-env-file` flag.
 */
import { buildProviderSubprocessEnv, createTurnMessageQueue } from '@archon/provider-contract';
import type {
  CredentialStatus,
  ProviderCredentialInput,
  ProviderCredentialKey,
  ProviderDiagnostics,
  ProviderModelCatalog,
} from '@archon/provider-contract';
import {
  query,
  type Options,
  type HookCallback,
  type HookCallbackMatcher,
  type PostToolUseFailureHookInput,
  type PostToolUseHookInput,
} from '@anthropic-ai/claude-agent-sdk';
import { createQueryInput } from './query-input';
import type {
  IAgentProvider,
  SendQueryOptions,
  MessageChunk,
  ProviderCapabilities,
} from '../types';
import { sessionPreview, systemPromptText, truncateToolOutput } from '@archon/provider-contract';
import { parseClaudeConfig, resolveSettingSources } from './config';
import { CLAUDE_CAPABILITIES } from './capabilities';
import { buildContainerSpawn } from './container-spawn';
import { anthropicApiKeySource } from './credential-env';
import { checkClaudeNativeAuth, listClaudeModels } from './native-auth';
import { resolveClaudeBinaryPath, resolveClaudeBinaryWithSource } from './binary-resolver';
import { ClassifiedProviderError } from '../shared/failure';
import { getProcessUid, rootRefusal } from './root-user';
import { buildArchonMcpServer, ARCHON_TOOL_SERVER } from './native-tools';
import { readSessionSpendBaseline } from './session-spend-reader';
import { createLogger } from '@archon/paths';
import { agentHomeHandoff } from '@archon/paths/archon-paths';
import { withResumedOutcome, resumedOutcome } from '../shared/resumed';
import { closeOpenToolCalls } from '../shared/tool-calls';
import { diagnoseBinary } from '../shared/binary-diagnostics';
import { assessClaudeCodeVersion, requireSupportedClaudeCode } from './version-floor';
import {
  buildPluginListCommand,
  type PluginScope,
  readClaudePluginInventory,
  withPluginScopeCheck,
} from './plugins';
import type { SettingSource } from '@archon/paths/skills';
import { ClaudeFirstEventTimeoutError, thrownErrorChunks } from './failure';
import { applyNodeConfig, isWorkflowNode } from './node-config';
import { requireMcpConnections } from '../mcp/readiness';
import { streamClaudeMessages, type ToolResultEntry } from './stream';
import { askWhileIdle, holdTurnEnd, OpenSubtasks, type FinishedAgent } from './turn-end-hold';

/** Lazy-initialized logger (deferred so test mocks can intercept createLogger) */
let cachedLog: ReturnType<typeof createLogger> | undefined;
function getLog(): ReturnType<typeof createLogger> {
  if (!cachedLog) cachedLog = createLogger('provider.claude');
  return cachedLog;
}

function deliveredClaudeCredential(options: SendQueryOptions | undefined): string | undefined {
  return ['CLAUDE_CODE_OAUTH_TOKEN', 'ANTHROPIC_API_KEY', 'CLAUDE_API_KEY'].find(
    key => options?.userCredentialEnvKeys?.includes(key) && options.env?.[key]
  );
}

/** Env inputs that can authenticate Claude Code; a delivered credential replaces them all. */
const COMPETING_AUTH_KEYS = [
  'ANTHROPIC_API_KEY',
  'CLAUDE_API_KEY',
  'CLAUDE_CODE_OAUTH_TOKEN',
  'ANTHROPIC_AUTH_TOKEN',
  'ANTHROPIC_CUSTOM_HEADERS',
  'CLAUDE_CODE_API_KEY_HELPER_FD',
  'CLAUDE_CODE_OAUTH_TOKEN_FILE_DESCRIPTOR',
] as const satisfies readonly ProviderCredentialKey[];
/** Env selectors that route Claude Code to a cloud backend; a delivered credential sets them to '0'. */
const CLOUD_SELECTOR_KEYS = [
  'CLAUDE_CODE_USE_BEDROCK',
  'CLAUDE_CODE_USE_VERTEX',
  'CLAUDE_CODE_USE_FOUNDRY',
  'CLAUDE_CODE_USE_MANTLE',
  'CLAUDE_CODE_USE_ANTHROPIC_AWS',
  'CLAUDE_CODE_USE_ANTHROPIC_GOOGLE_CLOUD',
] as const satisfies readonly ProviderCredentialKey[];

/**
 * Logs the credential input in the final subprocess env: key names only, never values.
 * The fields are the contract's `ProviderCredentialInput`, so the event crosses the
 * provider process boundary to the host log.
 */
function logCredentialInput(env: NodeJS.ProcessEnv, delivered: string | undefined): void {
  // Names every forwarded key; which one Claude Code uses is its precedence, not Archon's.
  const credentialKeys = delivered
    ? [delivered]
    : [...COMPETING_AUTH_KEYS, ...CLOUD_SELECTOR_KEYS].filter(key => env[key]);
  const credentialInput: ProviderCredentialInput = delivered
    ? 'delivered'
    : credentialKeys.length > 0
      ? 'forwarded'
      : 'none';
  getLog().info({ credentialInput, credentialKeys }, 'claude.credential_input');
}

export function buildRequestSubprocessEnv(
  requestOptions: SendQueryOptions | undefined
): NodeJS.ProcessEnv {
  const env = buildProviderSubprocessEnv(requestOptions);
  const delivered = deliveredClaudeCredential(requestOptions);
  if (delivered) {
    for (const key of COMPETING_AUTH_KEYS) delete env[key];
    env[delivered === 'CLAUDE_API_KEY' ? 'ANTHROPIC_API_KEY' : delivered] =
      requestOptions?.env?.[delivered];
    for (const key of CLOUD_SELECTOR_KEYS) env[key] = '0';
    // Native settings env otherwise overwrites the delivered identity.
    env.CLAUDE_CODE_PROVIDER_MANAGED_BY_HOST = '1';
  } else if (anthropicApiKeySource(env) === 'CLAUDE_API_KEY') {
    env.ANTHROPIC_API_KEY = env.CLAUDE_API_KEY;
    getLog().debug('claude.api_key_mirrored');
  }
  logCredentialInput(env, delivered);
  // Without this, Claude Code reports some refusals to start (an invalid proxy URL, for
  // one) only on stderr and exits 1, which reads as a crashed process and is retried.
  // With it, every refusal with a known cause also ends in an error result carrying
  // `startup_failure_reason`, which classifyClaudeErrorResult turns into a failure class.
  env.CLAUDE_CODE_STARTUP_FAILURE_RESULTS = '1';
  return env;
}

/**
 * Opt the system prompt out of the SDK's recording, on by default since 0.3.267.
 * A recorded prompt is re-sent verbatim when the session is resumed, ignoring the
 * prompt passed on that request until compaction. Archon changes the prompt
 * within a session: a workflow node that resumes or forks another node's session
 * brings its own `systemPrompt`, and a chat turn's append lists the codebases
 * and workflows as they are now.
 */
function claudeSystemPrompt(requestOptions: SendQueryOptions | undefined): Options['systemPrompt'] {
  if (requestOptions?.systemPrompt !== undefined) {
    return {
      type: 'custom',
      prompt: systemPromptText(requestOptions.systemPrompt),
      snapshot: false,
    };
  }
  const { appendSystemPrompt } = requestOptions ?? {};
  return {
    type: 'preset',
    preset: 'claude_code',
    ...(appendSystemPrompt !== undefined ? { append: appendSystemPrompt } : {}),
    snapshot: false,
  };
}

function getFirstEventTimeoutMs(): number {
  const raw = process.env.ARCHON_CLAUDE_FIRST_EVENT_TIMEOUT_MS;
  if (raw) {
    const parsed = Number(raw);
    if (Number.isFinite(parsed) && parsed > 0) return parsed;
  }
  return 60_000;
}

function buildFirstEventHangDiagnostics(
  subprocessEnv: Record<string, string>,
  model: string | undefined
): Record<string, unknown> {
  return {
    subprocessEnvKeys: Object.keys(subprocessEnv),
    parentClaudeKeys: Object.keys(process.env).filter(
      k => k === 'CLAUDECODE' || k.startsWith('CLAUDE_CODE_') || k.startsWith('ANTHROPIC_')
    ),
    model,
    platform: process.platform,
    uid: getProcessUid(),
    isTTY: process.stdout.isTTY ?? false,
    claudeCode: process.env.CLAUDECODE,
    claudeCodeEntrypoint: process.env.CLAUDE_CODE_ENTRYPOINT,
  };
}

class FirstEventTimeoutError extends Error {}

/**
 * Resolves `pending` only if it settles within `timeoutMs`. Otherwise aborts the
 * controller and throws a ClaudeFirstEventTimeoutError: the CLI produced nothing.
 */
async function withinFirstEventDeadline<T>(
  pending: Promise<T>,
  controller: AbortController,
  timeoutMs: number,
  diagnostics: Record<string, unknown>
): Promise<T> {
  let timerId: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      pending,
      new Promise<never>((_, reject) => {
        timerId = setTimeout(() => {
          reject(new FirstEventTimeoutError());
        }, timeoutMs);
      }),
    ]);
  } catch (err) {
    if (err instanceof FirstEventTimeoutError) {
      controller.abort();
      getLog().error({ ...diagnostics, timeoutMs }, 'claude.first_event_timeout');
      throw new ClaudeFirstEventTimeoutError(
        'Claude Code subprocess produced no output within ' +
          timeoutMs +
          'ms. ' +
          'See logs for claude.first_event_timeout diagnostic dump. ' +
          'Details: https://github.com/coleam00/Archon/issues/1067'
      );
    }
    throw err;
  } finally {
    clearTimeout(timerId);
  }
}

/**
 * Wraps an async generator so that the first call to .next() must resolve
 * within `timeoutMs`. If it doesn't, aborts the controller and throws.
 */
export async function* withFirstMessageTimeout<T>(
  gen: AsyncGenerator<T>,
  controller: AbortController,
  timeoutMs: number,
  diagnostics: Record<string, unknown>
): AsyncGenerator<T> {
  const firstValue = await withinFirstEventDeadline(gen.next(), controller, timeoutMs, diagnostics);
  if (firstValue.done) return;
  yield firstValue.value;
  yield* gen;
}

// ─── Base Options Builder ────────────────────────────────────────────────

/** Bun-runnable JS extensions. `.ts`/`.tsx`/`.jsx` are excluded — the SDK has
 * never shipped those as entry points, so accepting them would only widen the
 * surface for misconfiguration. */
const BUN_JS_EXTENSIONS = ['.js', '.mjs', '.cjs'] as const;

/**
 * Decide whether the Claude subprocess should be spawned with `--no-env-file`.
 *
 * `--no-env-file` is a Bun flag (consumed by the Bun runtime, not by Claude
 * Code itself) that prevents auto-loading `.env` from the target repo cwd
 * into the spawned process. It only does anything when the SDK spawns a
 * Bun-runnable JS file via `bun cli.js …` — Bun parses the flag and skips
 * its env autoload. For native Claude Code binaries the flag is meaningless
 * and, worse, gets handed to the binary which rejects unknown options.
 *
 * Dev mode (`cliPath === undefined`) resolves to the SDK's native binary, so
 * only an explicit Bun-runnable JS path (`.js`/`.mjs`/`.cjs`) the operator
 * pointed Archon at returns `true`.
 *
 * Safety: target-repo `.env` leaks are prevented by `stripCwdEnv()` in
 * `@archon/paths` (#1067), which deletes CWD `.env` keys from
 * `process.env` at every Archon entry point before any subprocess is
 * spawned. The native Claude binary does not auto-load `.env` from its
 * cwd either (verified end-to-end with sentinel keys). `--no-env-file`
 * was belt-and-suspenders for the JS-via-Bun case only.
 *
 * Exported so the decision can be unit-tested without needing to mock
 * `BUNDLED_IS_BINARY` or run the full provider sendQuery pathway.
 */
export function shouldPassNoEnvFile(cliPath: string | undefined): boolean {
  if (cliPath === undefined) return false;
  return BUN_JS_EXTENSIONS.some(ext => cliPath.endsWith(ext));
}

/**
 * Build base Claude SDK options from cwd, request options, and assistant defaults.
 * Does not include nodeConfig translation — that is handled by applyNodeConfig.
 */
function buildBaseClaudeOptions(
  cwd: string,
  requestOptions: SendQueryOptions | undefined,
  assistantDefaults: ReturnType<typeof parseClaudeConfig>,
  run: QueryRun,
  env: NodeJS.ProcessEnv,
  cliPath: string | undefined,
  settingSources: SettingSource[]
): Options {
  const isJsExecutable = shouldPassNoEnvFile(cliPath);
  getLog().debug({ cliPath: cliPath ?? null, isJsExecutable }, 'claude.subprocess_env_file_flag');

  // The SDK resolves a native host binary before calling the spawn hook unless
  // an executable path is supplied. This placeholder is never executed: the
  // container hook ignores the SDK command and uses the runner image's Claude.
  const containerExecContext =
    requestOptions?.execContext?.kind === 'container' ? requestOptions.execContext : undefined;
  const spawnOverride = containerExecContext
    ? {
        pathToClaudeCodeExecutable: 'claude',
        spawnClaudeCodeProcess: buildContainerSpawn(containerExecContext),
      }
    : {};

  const captureHooks = buildToolCaptureHooks(run.toolResultQueue);
  const hold = requestOptions?.outputFormat !== undefined ? holdTurnEnd(run.agent) : undefined;

  return {
    cwd,
    // In compiled binaries, the resolver supplies an absolute executable path;
    // in dev mode it returns undefined and the SDK resolves from node_modules.
    ...(cliPath !== undefined && containerExecContext === undefined
      ? { pathToClaudeCodeExecutable: cliPath }
      : {}),
    ...(isJsExecutable && containerExecContext === undefined
      ? { executableArgs: ['--no-env-file'] }
      : {}),
    ...spawnOverride,
    env,
    model: requestOptions?.model ?? assistantDefaults.model,
    abortController: run.controller,
    ...(requestOptions?.outputFormat !== undefined
      ? { outputFormat: requestOptions.outputFormat }
      : {}),
    ...(requestOptions?.maxBudgetUsd !== undefined
      ? { maxBudgetUsd: requestOptions.maxBudgetUsd }
      : {}),
    ...(requestOptions?.fallbackModel !== undefined
      ? { fallbackModel: requestOptions.fallbackModel }
      : {}),
    ...(requestOptions?.forkSession !== undefined
      ? { forkSession: requestOptions.forkSession }
      : {}),
    // Inline `settings` and `sandbox` reach Claude Code over stdin, not its command line, as
    // `mcp:` servers already do. Unset is deprecated and warns whenever Archon names the
    // executable. Needs CLAUDE_CODE_MIN_VERSION (./version-floor.ts), checked at node start.
    settingsDelivery: 'initialize',
    permissionMode: 'bypassPermissions',
    allowDangerouslySkipPermissions: true,
    systemPrompt: claudeSystemPrompt(requestOptions),
    settingSources,
    // Opt into the SDK's hook lifecycle frames so that tool-scoped hooks
    // (PreToolUse / PostToolUse / Stop / etc.) reach the workflow audit
    // stream as `hook` events (#2324). SessionStart and Setup remain
    // emitted regardless. The provider maps the SDK's `hook_started` and
    // `hook_response`; the third subtype the SDK
    // enables (`hook_progress`) falls through — it is only emitted for
    // async hooks, which Archon does not register today.
    includeHookEvents: true,
    hooks: {
      ...captureHooks,
      ...(hold
        ? { PostToolUse: [...captureHooks.PostToolUse, ...hold.PostToolUse], Stop: hold.Stop }
        : {}),
    },
    stderr: (data: string): void => {
      const output = data.trim();
      if (!output) return;
      run.stderrLines.push(output);
      // One fixed level: stderr is prose, and a failed turn already carries it as evidence.
      getLog().debug({ stderr: output }, 'subprocess_stderr');
    },
  };
}

// ─── Tool Capture Hooks ──────────────────────────────────────────────────

/**
 * Build SDK hooks that capture tool use results into a shared queue.
 * The queue is drained during stream normalization.
 */
function buildToolCaptureHooks(
  toolResultQueue: ToolResultEntry[]
): Record<'PostToolUse' | 'PostToolUseFailure', HookCallbackMatcher[]> {
  return {
    PostToolUse: [
      {
        hooks: [
          (async (input: PostToolUseHookInput): Promise<{ continue: true }> => {
            try {
              const response = input.tool_response;
              const text = typeof response === 'string' ? response : JSON.stringify(response ?? '');
              const update: ToolResultEntry = {
                type: 'tool_call_update',
                toolCallId: input.tool_use_id,
                status: 'completed',
                ...truncateToolOutput(text),
              };
              toolResultQueue.push(update);
            } catch (e) {
              getLog().error({ err: e, input }, 'claude.post_tool_use_hook_error');
            }
            return { continue: true };
          }) as HookCallback,
        ],
      },
    ],
    PostToolUseFailure: [
      {
        hooks: [
          (async (input: PostToolUseFailureHookInput): Promise<{ continue: true }> => {
            try {
              const update: ToolResultEntry = {
                type: 'tool_call_update',
                toolCallId: input.tool_use_id,
                status: input.is_interrupt === true ? 'cancelled' : 'failed',
                ...truncateToolOutput(input.error),
              };
              toolResultQueue.push(update);
            } catch (e) {
              getLog().error({ err: e, input }, 'claude.post_tool_use_failure_hook_error');
            }
            return { continue: true };
          }) as HookCallback,
        ],
      },
    ],
  };
}

/** The per-query state the SDK options write into or read. */
interface QueryRun {
  controller: AbortController;
  stderrLines: string[];
  toolResultQueue: ToolResultEntry[];
  agent: FinishedAgent;
}

/**
 * The SDK options for one query: base options, the node's config, delivered
 * credentials, native tools and the resume target. Yields the node config's warnings.
 * Returns the plugin scope the session must be checked against when the node
 * config applied one (a workflow node).
 */
async function* buildQueryOptions(
  cwd: string,
  resumeSessionId: string | undefined,
  requestOptions: SendQueryOptions | undefined,
  run: QueryRun
): AsyncGenerator<
  MessageChunk,
  {
    options: Options;
    env: NodeJS.ProcessEnv;
    mcpNames: string[];
    pluginScope: PluginScope | undefined;
  }
> {
  const isContainerRun = requestOptions?.execContext?.kind === 'container';
  const assistantDefaults = parseClaudeConfig(requestOptions?.assistantConfig ?? {});

  // Container runs use the runner image's Claude, so never resolve a host binary.
  const resolvedCliPath = isContainerRun
    ? undefined
    : await resolveClaudeBinaryPath(assistantDefaults.claudeBinaryPath);
  if (resolvedCliPath !== undefined) await requireSupportedClaudeCode(resolvedCliPath);

  // A container run gets ONLY the Archon-managed bag + a minimal base — host
  // process.env never crosses the boundary (the isolation invariant); the host
  // path inherits the (already-cleaned) process env.
  const env = buildRequestSubprocessEnv(requestOptions);
  // Ask the CLI for its session-state events: `idle` is what tells a finished turn
  // from a result that arrived while background agents still run.
  env.CLAUDE_CODE_EMIT_SESSION_STATE_EVENTS = '1';
  const settingSources = resolveSettingSources(
    requestOptions?.nodeConfig?.settingSources,
    assistantDefaults
  );

  const options = buildBaseClaudeOptions(
    cwd,
    requestOptions,
    assistantDefaults,
    run,
    env,
    resolvedCliPath,
    [...settingSources]
  );

  let pluginScope: PluginScope | undefined;
  if (requestOptions?.nodeConfig) {
    const skillSearch = {
      env,
      includeProject: settingSources.includes('project'),
      includeUser: !isContainerRun && settingSources.includes('user'),
      isContainer: isContainerRun,
    };
    const applied = await applyNodeConfig(
      options,
      requestOptions.nodeConfig,
      cwd,
      requestOptions,
      skillSearch,
      () =>
        readClaudePluginInventory(
          buildPluginListCommand({
            cliPath: resolvedCliPath,
            cwd,
            env,
            execContext: requestOptions.execContext,
          })
        )
    );
    pluginScope = applied.pluginScope;
    for (const warning of applied.warnings) {
      yield { type: 'warning', ...warning };
    }
  }

  // Claude Code lays its settings files' `env` over the env it was started with. Inline settings
  // rank above those files, so no repository moves the home its agent's `archon` acts on.
  options.settings = {
    ...(typeof options.settings === 'object' ? options.settings : {}),
    env: agentHomeHandoff(requestOptions?.env),
    ...(deliveredClaudeCredential(requestOptions) ? { apiKeyHelper: '' } : {}),
  };

  const mcpNames = Object.keys(options.mcpServers ?? {});
  if (requestOptions?.nativeTools && requestOptions.nativeTools.length > 0) {
    if (mcpNames.includes(ARCHON_TOOL_SERVER)) {
      throw new ClassifiedProviderError(
        'misconfigured',
        `MCP server "${ARCHON_TOOL_SERVER}" conflicts with Archon's native tool server`
      );
    }
    registerNativeTools(options, requestOptions.nativeTools);
  }
  setResumeTarget(options, cwd, resumeSessionId, requestOptions?.forkSession);
  return { options, env, mcpNames, pluginScope };
}

/**
 * Register in-process native tools (e.g. attention) as an archon MCP server,
 * alongside the file-based MCP servers.
 */
function registerNativeTools(
  options: Options,
  nativeTools: NonNullable<SendQueryOptions['nativeTools']>
): void {
  const server = buildArchonMcpServer(nativeTools);
  options.mcpServers = { ...(options.mcpServers ?? {}), [ARCHON_TOOL_SERVER]: server };
  options.allowedTools = [...(options.allowedTools ?? []), `mcp__${ARCHON_TOOL_SERVER}__*`];
  getLog().info({ count: nativeTools.length }, 'claude.native_tools_registered');
}

function setResumeTarget(
  options: Options,
  cwd: string,
  resumeSessionId: string | undefined,
  forkSession: boolean | undefined
): void {
  if (resumeSessionId) {
    options.resume = resumeSessionId;
    getLog().debug(
      { sessionIdPreview: sessionPreview(resumeSessionId), forkSession },
      'resuming_session'
    );
  } else {
    getLog().debug({ cwd }, 'starting_new_session');
  }
}

/**
 * A silent CLI never initializes, so initialization is held to the first-event deadline.
 * Server readiness is not: a slow server stays pending until the CLI's own MCP connect
 * timeout resolves it.
 */
async function* awaitMcpReadiness(
  rawEvents: ReturnType<typeof query>,
  mcpNames: string[],
  controller: AbortController,
  firstEventTimeoutMs: number,
  diagnostics: Record<string, unknown>
): AsyncGenerator<MessageChunk> {
  const initialization = rawEvents.initializationResult();
  await withinFirstEventDeadline(initialization, controller, firstEventTimeoutMs, diagnostics);
  yield* requireMcpConnections(
    mcpNames,
    async () =>
      (await rawEvents.mcpServerStatus()).map(({ name, status, error }) => ({
        type: 'mcp_server_status' as const,
        server: name,
        status: status === 'needs-auth' ? ('needs_auth' as const) : status,
        ...(error !== undefined ? { error } : {}),
      })),
    controller.signal
  );
  controller.signal.throwIfAborted();
}

// ─── Claude Provider ───────────────────────────────────────────────────────

/**
 * Claude AI agent provider.
 * Implements IAgentProvider with full SDK integration.
 *
 * sendQuery orchestrates the following internal helpers:
 * - buildQueryOptions: SDK option construction, including applyNodeConfig
 *   (./node-config.ts) for workflow nodeConfig → SDK options + warnings
 * - streamClaudeMessages (./stream.ts): raw SDK event normalization into MessageChunks
 * - thrownErrorChunks (./failure.ts): cancellation or a typed failure for an error the SDK throws
 */
export class ClaudeProvider implements IAgentProvider {
  async diagnose(
    request: Parameters<NonNullable<IAgentProvider['diagnose']>>[0]
  ): Promise<ProviderDiagnostics> {
    const config = parseClaudeConfig(request.assistantConfig ?? {});
    const { checks } = await diagnoseBinary(
      'claude-binary',
      'Claude binary',
      () => resolveClaudeBinaryWithSource(config.claudeBinaryPath),
      request.signal,
      assessClaudeCodeVersion
    );
    const refusal = rootRefusal();
    if (refusal === undefined) return { checks };
    return {
      checks: [
        { id: 'claude-user', label: 'Claude user', status: 'fail', message: refusal },
        ...checks,
      ],
    };
  }

  async checkCredential(
    request: Parameters<IAgentProvider['checkCredential']>[0]
  ): Promise<CredentialStatus> {
    // `check_failed`, because preflight lets it through: the turn then refuses with the reason. A
    // missing login would stop the run first and never name root.
    const refusal = rootRefusal();
    if (refusal !== undefined)
      return { state: 'check_failed', source: 'native', evidence: refusal };
    return checkClaudeNativeAuth(request, buildRequestSubprocessEnv(request));
  }

  async listModels(
    request: Parameters<IAgentProvider['listModels']>[0]
  ): Promise<ProviderModelCatalog> {
    // A delivered user credential replaces every install credential here, as in a turn.
    return listClaudeModels(request, buildRequestSubprocessEnv(request));
  }

  getCapabilities(): ProviderCapabilities {
    return CLAUDE_CAPABILITIES;
  }

  /**
   * Send a query to Claude and stream responses. One call is one SDK query: a failure
   * ends in a `result` carrying a typed `failure`, and the engine decides whether to
   * try again. Observed completion ends in `settled`. Cancellation throws; lost observation does not settle.
   */
  // No security gate lives here on purpose. Env hygiene for a target repo is
  // structural (the platform strips what must not reach a subprocess before a
  // provider runs), so a provider that scanned or refused would be a second,
  // divergent copy of that policy.
  async *sendQuery(
    prompt: string,
    cwd: string,
    resumeSessionId?: string,
    requestOptions?: SendQueryOptions
  ): AsyncGenerator<MessageChunk> {
    const isContainerRun = requestOptions?.execContext?.kind === 'container';
    const hostCwd = isContainerRun ? undefined : cwd;
    const stderrLines: string[] = [];
    const controller = new AbortController();
    const onAbort = (): void => {
      controller.abort();
    };
    requestOptions?.abortSignal?.addEventListener('abort', onAbort, { once: true });
    let resultReported = false;
    let closeInput: (() => void) | undefined;
    let preparedQuery: ReturnType<typeof query> | undefined;
    const providerMessages = createTurnMessageQueue();
    const agent: FinishedAgent = {
      subtasks: new OpenSubtasks(),
      send: text => void providerMessages.push(text),
    };
    const idleQuestion =
      requestOptions?.outputFormat === undefined && isWorkflowNode(requestOptions?.nodeConfig)
        ? askWhileIdle(agent)
        : undefined;

    try {
      if (requestOptions?.abortSignal?.aborted) {
        throw new Error('Query aborted');
      }
      const refusal = rootRefusal();
      if (refusal !== undefined) throw new ClassifiedProviderError('misconfigured', refusal);
      const toolResultQueue: ToolResultEntry[] = [];
      const { options, env, mcpNames, pluginScope } = yield* buildQueryOptions(
        cwd,
        resumeSessionId,
        requestOptions,
        {
          controller,
          stderrLines,
          toolResultQueue,
          agent,
        }
      );

      const input = createQueryInput(prompt, resumeSessionId, controller.signal, [
        providerMessages,
        ...(requestOptions?.turnMessages ? [requestOptions.turnMessages] : []),
      ]);
      closeInput = input.close;
      controller.signal.addEventListener('abort', closeInput, { once: true });
      const spendBaseline = await readSessionSpendBaseline(resumeSessionId, {
        cwd,
        env,
        execContext: requestOptions?.execContext,
        signal: controller.signal,
      });
      controller.signal.throwIfAborted();
      const rawEvents = query({ prompt: input.messages, options });
      const diagnostics = buildFirstEventHangDiagnostics(
        options.env as Record<string, string>,
        options.model
      );
      const firstEventTimeoutMs = getFirstEventTimeoutMs();
      if (mcpNames.length > 0) {
        preparedQuery = rawEvents;
        yield* awaitMcpReadiness(rawEvents, mcpNames, controller, firstEventTimeoutMs, diagnostics);
      }
      input.admit();
      const events = withFirstMessageTimeout(
        pluginScope
          ? withPluginScopeCheck(rawEvents, pluginScope, requestOptions?.nodeConfig?.nodeId)
          : rawEvents,
        controller,
        firstEventTimeoutMs,
        diagnostics
      );

      // Claude resumes-or-errors: an invalid resume id fails the turn, so reaching the result
      // stream means the prior session was restored. Hence `true` for every requested resume.
      for await (const chunk of withResumedOutcome(
        closeOpenToolCalls(
          streamClaudeMessages(
            events,
            toolResultQueue,
            spendBaseline,
            closeInput,
            requestOptions?.outputFormat !== undefined,
            idleQuestion?.onSessionState
          ),
          // A result can arrive while background agents still run their tools.
          { resultEndsTurn: false }
        ),
        resumedOutcome(resumeSessionId, true)
      )) {
        if (chunk.type === 'result') resultReported = true;
        else if (chunk.type === 'subtask') agent.subtasks.track(chunk);
        yield chunk;
      }
    } catch (error) {
      yield* thrownErrorChunks(error, {
        callerAborted: requestOptions?.abortSignal?.aborted === true,
        controller,
        stderr: stderrLines.join('\n'),
        hostCwd,
        resultReported,
        subtasksOpen: agent.subtasks.size > 0,
      });
    } finally {
      idleQuestion?.stop();
      closeInput?.();
      preparedQuery?.close();
      if (closeInput) controller.signal.removeEventListener('abort', closeInput);
      requestOptions?.abortSignal?.removeEventListener('abort', onAbort);
    }
  }

  getType(): string {
    return 'claude';
  }
}
