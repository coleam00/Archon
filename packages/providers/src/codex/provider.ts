/**
 * Codex provider: one Codex turn per `sendQuery` (two on a model listed in
 * `toolFreeStructuredOutputModels`), driven over the `codex app-server`
 * JSON-RPC protocol so a failed turn reports a typed `codexErrorInfo`.
 */
import { createHash, randomUUID } from 'node:crypto';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { accountResponseSchema, nativeAccountStatus } from './native-account-status';
import { z } from 'zod';
import type { JsonValue } from './protocol/serde_json/JsonValue';
import type { Model } from './protocol/v2/Model';
import type { ModelListResponse } from './protocol/v2/ModelListResponse';
import type { ReasoningEffortOption } from './protocol/v2/ReasoningEffortOption';
import type {
  CredentialStatus,
  ProviderDiagnostics,
  ProviderLifecycleEvent,
  ProviderModelCatalog,
} from '@archon/provider-contract';
import {
  collectCredentialValues,
  redactCredentialValues,
} from '@archon/paths/credential-redaction';
import {
  mergeTokenUsage,
  type IAgentProvider,
  type SendQueryOptions,
  type MessageChunk,
  type ResultChunk,
  type ProviderCapabilities,
  type TokenUsage,
} from '../types';
import { sessionPreview } from '@archon/provider-contract';
import { failureResult } from '../shared/failure';
import { diagnoseBinary } from '../shared/binary-diagnostics';
import { parseCodexConfig, type CodexProviderDefaults } from './config';
import { buildCodexNativeTools } from './native-tools';
import { CODEX_CAPABILITIES } from './capabilities';
import { CODEX_CREDENTIAL_ENV } from './credential-env';
import { type CodexBinary, resolveCodexBinaryWithSource } from './binary-resolver';
import { BUNDLED_VERSION, createLogger } from '@archon/paths';
import { closeOpenToolCalls } from '../shared/tool-calls';
import { settlesWithin } from '../shared/settles-within';
import {
  AppServerConnection,
  ConnectionClosedError,
  JsonRpcError,
  type Spawner,
  type ProcessGroupOwner,
} from './app-server';
import { failureClassOfStop, withModelAccessAdvice } from './turn-error';
import { codexLaunch, codexLogin, type CodexLogin } from './login';
import {
  buildEffectivePrompt,
  buildOutputSchema,
  buildThreadConfig,
  isWorkflowNode,
  loadNodeMcpServers,
  resolveModelReasoningEffort,
  splitsStructuredOutput,
  toolFreeModelCatalog,
  TOOL_FREE_THREAD_CONFIG,
  type CodexConfig,
} from './turn-params';
import { streamTurn, type TurnRequest } from './stream';

/**
 * The `model/list` fields a listing reads. A model's other fields are left unvalidated,
 * so a Codex that adds one still lists.
 */
const modelListPageSchema = z.object({
  data: z.array(
    z.object({
      model: z.string().min(1),
      displayName: z.string(),
      supportedReasoningEfforts: z.array(z.object({ reasoningEffort: z.string().min(1) })),
    })
  ),
  nextCursor: z.string().nullable(),
}) satisfies z.ZodType<{
  data: (Pick<Model, 'model' | 'displayName'> & {
    supportedReasoningEfforts: Record<
      keyof Pick<ReasoningEffortOption, 'reasoningEffort'>,
      string
    >[];
  })[];
  nextCursor: ModelListResponse['nextCursor'];
}>;
type ModelListPage = z.infer<typeof modelListPageSchema>;

/** Lazy-initialized logger (deferred so test mocks can intercept createLogger) */
let cachedLog: ReturnType<typeof createLogger> | undefined;
function getLog(): ReturnType<typeof createLogger> {
  if (!cachedLog) cachedLog = createLogger('provider.codex');
  return cachedLog;
}

const TOOL_SESSION_MARKER = 'archon-codex-tools';
const codexSessionId = {
  encode(threadId: string, catalogId: string | undefined): string {
    return catalogId ? `${threadId}:${TOOL_SESSION_MARKER}:${catalogId}` : threadId;
  },
  decode(sessionId: string, catalogId: string | undefined): string {
    const [threadId, marker, savedCatalog, ...rest] = sessionId.split(':');
    const marked = marker === TOOL_SESSION_MARKER;
    if (
      (catalogId || marked) &&
      (!marked || savedCatalog !== catalogId || !threadId || rest.length)
    ) {
      throw new Error(
        'This Codex chat has an older or different tool catalog. Start a new chat to use the current Archon tools.'
      );
    }
    return marked ? threadId : sessionId;
  },
};

/**
 * How long the app-server gets to answer a cancel's interrupt, then to exit after stdin
 * closes before it is sent SIGTERM. Only a cancel and the credential check send one.
 */
const SHUTDOWN_GRACE_MS = 3000;

/** The input of the tool-free turn that gives a split node its structured answer. */
const FINAL_ANSWER_INSTRUCTION =
  'Give your final answer now, based on the work above. ' +
  'If you could not complete the task, say so and why in the answer.';

/** The live app-server of one `sendQuery`, and the ids a cancel interrupts. */
interface CodexRun {
  connection: AppServerConnection | undefined;
  threadId: string | undefined;
  turnId: string | undefined;
  /** The context window Codex last reported for the thread's model. */
  contextWindow: number | undefined;
}

type NativeTools = ReturnType<typeof buildCodexNativeTools>;

/**
 * Codex persists the catalog only at thread/start and cannot report or replace it on
 * resume. Carry its fingerprint in Archon's opaque session id, across host restarts.
 */
function toolCatalogId(tools: NativeTools): string | undefined {
  if (!tools.specs.length) return undefined;
  return createHash('sha256')
    .update(JSON.stringify([...tools.specs].sort((a, b) => a.name.localeCompare(b.name))))
    .digest('hex');
}

/**
 * Declared workflow plugins, or an empty list for titles. Undefined for direct chat,
 * which keeps the user's setup.
 */
function nodePluginsOf(
  requestOptions: SendQueryOptions | undefined,
  titleRequest: boolean
): readonly string[] | undefined {
  if (titleRequest) return [];
  return isWorkflowNode(requestOptions) ? (requestOptions?.nodeConfig?.plugins ?? []) : undefined;
}

/** The node's MCP servers for the thread config; yields their load warnings. */
async function* nodeMcpServers(
  requestOptions: SendQueryOptions | undefined,
  cwd: string,
  titleRequest: boolean
): AsyncGenerator<MessageChunk, CodexConfig | undefined> {
  const mcpPath = requestOptions?.nodeConfig?.mcp;
  if (titleRequest || !mcpPath) return undefined;
  const { mcpServers, warnings } = await loadNodeMcpServers(mcpPath, cwd, requestOptions.env);
  for (const warning of warnings) {
    yield { type: 'warning', ...warning };
  }
  return mcpServers;
}

function appServerArgs(
  login: CodexLogin | undefined,
  nodePlugins: readonly string[] | undefined,
  modelCatalogPath?: string
) {
  // Codex 0.175 deprecated `-c`, but `codex app-server` skips its legacy-key check
  // (openai/codex#65357), and two of these three keys have no dedicated flag.
  return [
    // An Archon-supplied login stays out of the user's CODEX_HOME; without one Codex
    // uses the user's own login there.
    ...(login ? ['-c', 'cli_auth_credentials_store="ephemeral"'] : []),
    // A user who turned plugins off globally gets an empty `plugin/installed`, so a
    // node that names plugins could not find them. This process serves only this
    // node's thread, and the thread config switches off every plugin it does not name.
    ...(nodePlugins?.length ? ['-c', 'features.plugins=true'] : []),
    // TOML basic strings take JSON string escapes, so a Windows path survives.
    ...(modelCatalogPath ? ['-c', `model_catalog_json=${JSON.stringify(modelCatalogPath)}`] : []),
  ];
}

/** A turn's result as `sendQuery` reports it, with the thread id as Archon's session id. */
function reportResult(
  result: ResultChunk,
  abortSignal: AbortSignal | undefined,
  catalogId: string | undefined
): void {
  // An interrupted turn completes before its process ends; a cancel is not a result.
  if (abortSignal?.aborted) throw new Error('Query aborted');
  if (result.sessionId) result.sessionId = codexSessionId.encode(result.sessionId, catalogId);
}

/** The failure result for an error that ended the turn before it reported one. */
function stopFailureResult(
  error: unknown,
  model: string | undefined,
  hasNativeTools: boolean,
  session: { threadId: string | undefined; catalogId: string | undefined }
): ResultChunk {
  const failureClass = failureClassOfStop(error);
  const subtype = error instanceof JsonRpcError ? 'codex_request_failed' : 'codex_query_failed';
  const actionAdvice =
    error instanceof ConnectionClosedError && hasNativeTools
      ? ' An accepted Archon action may have completed. Inspect run and project state before retrying.'
      : '';
  const result = failureResult(
    failureClass,
    subtype,
    withModelAccessAdvice(
      error instanceof ConnectionClosedError ? error.evidence : (error as Error).message,
      model,
      (error as Error).message
    ) + actionAdvice
  );
  if (session.threadId) {
    result.sessionId = codexSessionId.encode(session.threadId, session.catalogId);
  }
  return result;
}

/**
 * Ends a call whose turn threw. A cancel rethrows; any other error is logged and, when no
 * turn reported a result, becomes the call's failure result.
 */
async function* stoppedCallChunks(
  error: unknown,
  run: CodexRun,
  call: CallState,
  stop: {
    abortSignal: AbortSignal | undefined;
    model: string | undefined;
    hasNativeTools: boolean;
    catalogId: string | undefined;
  }
): AsyncGenerator<MessageChunk> {
  await run.connection?.finishToolCalls();
  if (stop.abortSignal?.aborted === true) throw new Error('Query aborted');
  call.observationLost ||= error instanceof ConnectionClosedError || call.resultReported;
  getLog().error({ err: error, resultReported: call.resultReported }, 'query_error');
  if (call.resultReported) return;
  const result = stopFailureResult(error, stop.model, stop.hasNativeTools, {
    threadId: run.threadId,
    catalogId: stop.catalogId,
  });
  yield withToolTurnOf(result, call.toolTurnResult);
}

// ─── Codex Provider ──────────────────────────────────────────────────────

export class CodexProvider implements IAgentProvider {
  async diagnose(
    request: Parameters<NonNullable<IAgentProvider['diagnose']>>[0]
  ): Promise<ProviderDiagnostics> {
    const config = parseCodexConfig(request.assistantConfig ?? {});
    return diagnoseBinary(
      'codex-binary',
      'Codex binary',
      () => resolveCodexBinaryWithSource(config.codexBinaryPath),
      request.signal
    );
  }

  /**
   * @param spawner starts the app-server process; tests pass a fake.
   * @param shutdownGraceMs a cancel's interrupt wait and its wait before SIGTERM, and the
   *   credential check's wait before SIGTERM; tests shorten it.
   */
  constructor(
    private readonly spawner?: Spawner,
    private readonly shutdownGraceMs = SHUTDOWN_GRACE_MS,
    private readonly processGroupOwner: ProcessGroupOwner = 'connection'
  ) {}

  async checkCredential(
    request: Parameters<IAgentProvider['checkCredential']>[0]
  ): Promise<CredentialStatus> {
    const { signal } = request;
    const { env, resolveBinary } = codexLaunch(request.assistantConfig, request.env);
    let onAbort: (() => void) | undefined;
    try {
      signal.throwIfAborted();
      if (codexLogin(env)) return { state: 'usable', source: 'native' };
      // Created only once a process is due: every await below races it, so its rejection
      // is always observed.
      const aborted = new Promise<never>((_resolve, reject) => {
        onAbort = (): void => {
          const reason: unknown = signal.reason;
          reject(reason instanceof Error ? reason : new Error(String(reason)));
        };
        signal.addEventListener('abort', onAbort, { once: true });
      });
      const binary = await Promise.race([aborted, resolveBinary()]);
      const status = await this.readNativeAccount(binary, env, false, signal, aborted);
      if (status.state !== 'unusable') return status;
      const refreshed = await this.readNativeAccount(binary, env, true, signal, aborted);
      if (refreshed.state !== 'unusable') return refreshed;
      const rechecked = await this.readNativeAccount(binary, env, false, signal, aborted);
      getLog().info({ state: rechecked.state }, 'codex.native_login_rechecked');
      return rechecked;
    } catch (error) {
      const reason: unknown = signal.aborted ? signal.reason : error;
      return {
        state: 'check_failed',
        source: 'native',
        evidence: redactCredentialValues(
          reason instanceof ConnectionClosedError
            ? reason.evidence
            : reason instanceof Error
              ? reason.message
              : String(reason),
          collectCredentialValues(env)
        ),
      };
    } finally {
      if (onAbort) signal.removeEventListener('abort', onAbort);
    }
  }

  /** Reads the native account through one app-server process; a failure throws. */
  private async readNativeAccount(
    binary: CodexBinary,
    env: Record<string, string>,
    refreshToken: boolean,
    signal: AbortSignal,
    aborted: Promise<never>
  ): Promise<CredentialStatus> {
    return this.withAppServer(binary, env, undefined, signal, aborted, async connection => {
      const account = accountResponseSchema.safeParse(
        await Promise.race([aborted, connection.request('account/read', { refreshToken })])
      ).data;
      // account/read answers null both for no login and for a stored login that cannot be
      // refreshed. Codex's auth manager tells them apart from whichever store
      // `cli_auth_credentials_store` selects. Asked only here, so a Codex that fails it
      // cannot turn a usable login into a failed check.
      const authStatus =
        account?.account === null && account.requiresOpenaiAuth
          ? await Promise.race([
              aborted,
              connection.request('getAuthStatus', { includeToken: false, refreshToken: false }),
            ])
          : undefined;
      return nativeAccountStatus(account, authStatus);
    });
  }

  /**
   * Runs `use` on one app-server process, opened as a turn opens it: initialized, and
   * logged in with `login` when Archon supplies one. The process must then exit cleanly;
   * a failure of either throws.
   */
  private async withAppServer<T>(
    binary: CodexBinary,
    env: Record<string, string>,
    login: CodexLogin | undefined,
    signal: AbortSignal,
    aborted: Promise<never>,
    use: (connection: AppServerConnection) => Promise<T>
  ): Promise<T> {
    signal.throwIfAborted();
    const connection = AppServerConnection.start(
      binary,
      appServerArgs(login, undefined),
      env,
      this.spawner,
      { processGroupOwner: this.processGroupOwner }
    );
    let result: { value: T } | undefined;
    const errors: string[] = [];
    try {
      await Promise.race([
        aborted,
        connection.request('initialize', {
          clientInfo: { name: 'archon', title: 'Archon', version: BUNDLED_VERSION },
          // External ChatGPT tokens require Codex's experimental API.
          capabilities:
            login?.type === 'chatgptAuthTokens'
              ? { experimentalApi: true, requestAttestation: false }
              : null,
        }),
      ]);
      connection.notify('initialized');
      // The app-server was started with the ephemeral credential store, so the login stays
      // in this process's memory and never reaches the user's CODEX_HOME.
      if (login) await Promise.race([aborted, connection.request('account/login/start', login)]);
      result = { value: await use(connection) };
    } catch (error) {
      errors.push(
        error instanceof ConnectionClosedError
          ? error.evidence
          : error instanceof Error
            ? error.message
            : String(error)
      );
    }
    // Cleanup keeps observing the process after cancellation; the answer must still end at
    // the caller's deadline.
    const end = await Promise.race([aborted, connection.shutdown(this.shutdownGraceMs)]);
    signal.throwIfAborted();
    if (end.kind !== 'exited' || end.code !== 0 || end.signal !== null) {
      throw connection.closedError(end, errors);
    }
    if (!result) throw new Error(errors.join('\n'));
    return result.value;
  }

  /**
   * The models the app-server offers the login a turn would use: the delivered user
   * credential or install key, logged in as a turn logs in, else the user's own Codex login.
   */
  async listModels(
    request: Parameters<IAgentProvider['listModels']>[0]
  ): Promise<ProviderModelCatalog> {
    const { signal } = request;
    const { env, resolveBinary } = codexLaunch(
      request.assistantConfig,
      request.env,
      request.userCredentialEnvKeys
    );
    let onAbort: (() => void) | undefined;
    try {
      signal.throwIfAborted();
      const login = codexLogin(env);
      const aborted = new Promise<never>((_resolve, reject) => {
        onAbort = (): void => {
          const reason: unknown = signal.reason;
          reject(reason instanceof Error ? reason : new Error(String(reason)));
        };
        signal.addEventListener('abort', onAbort, { once: true });
      });
      const binary = await Promise.race([aborted, resolveBinary()]);
      const models = await this.withAppServer(
        binary,
        env,
        login,
        signal,
        aborted,
        async connection => {
          if (!login) {
            const account = accountResponseSchema.parse(
              await Promise.race([
                aborted,
                connection.request('account/read', { refreshToken: false }),
              ])
            );
            // A provider that needs no OpenAI login authenticates on its own terms.
            if (account.account === null && account.requiresOpenaiAuth) return undefined;
          }
          const listed: ModelListPage['data'] = [];
          let cursor: string | null = null;
          do {
            const page: ModelListPage = modelListPageSchema.parse(
              await Promise.race([
                aborted,
                connection.request('model/list', { cursor, includeHidden: false }),
              ])
            );
            listed.push(...page.data);
            cursor = page.nextCursor;
          } while (cursor !== null);
          return listed;
        }
      );
      if (!models) return { state: 'not_connected' };
      return {
        state: 'models',
        models: models.map(model => ({
          id: model.model,
          label: model.displayName,
          ...(model.supportedReasoningEfforts.length
            ? {
                reasoningLevels: model.supportedReasoningEfforts.map(
                  option => option.reasoningEffort
                ),
              }
            : {}),
        })),
      };
    } catch (error) {
      const reason: unknown = signal.aborted ? signal.reason : error;
      return {
        state: 'failed',
        reason:
          redactCredentialValues(
            reason instanceof ConnectionClosedError
              ? reason.evidence
              : reason instanceof Error
                ? reason.message
                : String(reason),
            collectCredentialValues(env)
          ) || 'Codex model lookup failed',
      };
    } finally {
      if (onAbort) signal.removeEventListener('abort', onAbort);
    }
  }

  getCapabilities(): ProviderCapabilities {
    return CODEX_CAPABILITIES;
  }

  /**
   * One call is one Codex turn on its own app-server process. A failure ends in a
   * `result` carrying a typed `failure`, and the engine decides whether to try again.
   * Observed work must drain before `settled`; lost observation never settles.
   *
   * On a model listed in `toolFreeStructuredOutputModels`, a call with an output schema is
   * two turns on one thread: the tool turn without the schema, then, on a second process
   * that resumes the thread with Archon's and the model catalog's tools off, a turn with the
   * schema. The tool turn's success result is held back and its usage goes on the final turn's
   * first result. A later result, from subagents still running at that turn's end, carries only
   * the usage they reported since.
   */
  async *sendQuery(
    prompt: string,
    cwd: string,
    resumeSessionId?: string,
    requestOptions?: SendQueryOptions
  ): AsyncGenerator<MessageChunk> {
    const runId = randomUUID();
    const abortSignal = requestOptions?.abortSignal;
    const run: CodexRun = {
      connection: undefined,
      threadId: undefined,
      turnId: undefined,
      contextWindow: undefined,
    };
    const call: CallState = {
      resultReported: false,
      observationLost: false,
      toolTurnResult: undefined,
    };
    const onAbort = (): void => {
      this.cancel(run);
    };

    const launch = codexLaunch(
      requestOptions?.assistantConfig,
      requestOptions?.env,
      requestOptions?.userCredentialEnvKeys
    );
    const config = {
      ...launch.config,
      modelReasoningEffort: resolveModelReasoningEffort(
        requestOptions?.nodeConfig,
        launch.config.modelReasoningEffort
      ),
    };
    const model = requestOptions?.model ?? launch.config.model;
    const titleRequest = requestOptions?.purpose === 'title-generation';
    const nativeTools = titleRequest ? undefined : requestOptions?.nativeTools;
    let catalogId: string | undefined;
    abortSignal?.addEventListener('abort', onAbort, { once: true });

    try {
      if (abortSignal?.aborted) {
        throw new Error('Query aborted');
      }
      const tools = buildCodexNativeTools(nativeTools ?? []);
      catalogId = toolCatalogId(tools);
      const resumeThreadId = resumeSessionId
        ? codexSessionId.decode(resumeSessionId, catalogId)
        : resumeSessionId;
      const mcpServers = yield* nodeMcpServers(requestOptions, cwd, titleRequest);

      const login = codexLogin(launch.env);
      const binary = await launch.resolveBinary();
      const nodePlugins = nodePluginsOf(requestOptions, titleRequest);
      const { request, finalTurn } = turnRequestOf(prompt, cwd, requestOptions, {
        tools,
        login,
        resumeThreadId,
        model,
        titleRequest,
        nodePlugins,
        threadConfig: buildThreadConfig(config, mcpServers, nodePlugins !== undefined),
        modelReasoningEffort: config.modelReasoningEffort,
        splitsStructuredOutput: !titleRequest && splitsStructuredOutput(launch.config, model),
        run,
      });
      const startAppServer = (
        plugins: readonly string[] | undefined,
        modelCatalogPath?: string
      ): AppServerConnection =>
        AppServerConnection.start(
          binary,
          appServerArgs(login, plugins, modelCatalogPath),
          launch.env,
          this.spawner,
          {
            protectedEnvKeys: requestOptions?.protectedEnvKeys,
            runId,
            processGroupOwner: this.processGroupOwner,
          }
        );
      run.connection = startAppServer(nodePlugins);
      // An abort while the setup above awaited found no process to stop.
      if (abortSignal?.aborted) throw new Error('Query aborted');

      // Engine texts go to the tool turn only: a split call's tool-free final turn is short.
      const toolTurn = {
        ...request,
        connection: run.connection,
        turnMessages: requestOptions?.turnMessages,
      };
      yield* reportedTurn(streamTurn(toolTurn), call, {
        holdsSuccess: finalTurn !== undefined,
        catalogId,
        abortSignal,
      });
      if (call.toolTurnResult && finalTurn) {
        const finalRequest = finalTurnRequestOf(request, finalTurn.turnParams, config);
        yield* this.finalTurn(
          run,
          finalRequest,
          toolFreeModelCatalog(finalTurn.model, run.contextWindow),
          catalogPath => startAppServer([], catalogPath),
          call,
          catalogId
        );
      }
    } catch (error) {
      yield* stoppedCallChunks(error, run, call, {
        abortSignal,
        model,
        hasNativeTools: Boolean(nativeTools?.length),
        catalogId,
      });
    } finally {
      abortSignal?.removeEventListener('abort', onAbort);
      if (run.connection && !(await this.shutDown(run.connection))) call.observationLost = true;
    }
    if (!call.observationLost) {
      getLog().debug({ runId }, 'codex.settle');
      yield { type: 'settled' };
    }
  }

  /**
   * The tool-free turn of a split call, on a second process that resumes the tool turn's
   * thread with the tool-free model catalog. The tool turn's process ends first.
   */
  private async *finalTurn(
    run: CodexRun,
    request: Omit<TurnRequest, 'connection' | 'resumeSessionId'>,
    modelCatalog: JsonValue,
    startAppServer: (modelCatalogPath: string) => AppServerConnection,
    call: CallState,
    catalogId: string | undefined
  ): AsyncGenerator<MessageChunk> {
    if (run.connection && !(await this.shutDown(run.connection))) call.observationLost = true;
    const catalogDir = await mkdtemp(join(tmpdir(), 'archon-codex-catalog-'));
    // The process serves only this turn, so the catalog file goes when the turn ends.
    try {
      const catalogPath = join(catalogDir, 'catalog.json');
      await writeFile(catalogPath, JSON.stringify(modelCatalog));
      run.connection = startAppServer(catalogPath);
      if (request.abortSignal?.aborted) throw new Error('Query aborted');
      const stream = streamTurn({
        ...request,
        connection: run.connection,
        resumeSessionId: run.threadId,
      });
      yield* reportedTurn(stream, call, {
        holdsSuccess: false,
        catalogId,
        abortSignal: request.abortSignal,
      });
    } finally {
      await rm(catalogDir, { recursive: true, force: true });
    }
  }

  /**
   * Cancel: interrupt the turn so Codex stops its command, then end the process. The
   * stream sees the process end and `sendQuery` throws `Query aborted`. A Codex that does
   * not answer the interrupt within the grace period is shut down anyway.
   */
  private cancel(run: CodexRun): void {
    const open = run.connection;
    if (!open) return;
    const { threadId, turnId } = run;
    const interrupt =
      threadId && turnId
        ? open.request('turn/interrupt', { threadId, turnId }).catch((error: unknown) => {
            getLog().debug({ err: error }, 'codex.interrupt_failed');
          })
        : Promise.resolve();
    void settlesWithin(interrupt, this.shutdownGraceMs).then(answered => {
      if (!answered) {
        getLog().warn(
          { sessionIdPreview: threadId && sessionPreview(threadId), turnId },
          'codex.interrupt_unanswered'
        );
      }
      return open.shutdown(this.shutdownGraceMs);
    });
  }

  /**
   * Finish tool calls and stop the process after its turn; false on abnormal process
   * exit. It waits for the exit after stdin closes without a SIGTERM, which would turn
   * a slow clean exit into exit code 1.
   */
  private async shutDown(connection: AppServerConnection): Promise<boolean> {
    await connection.finishToolCalls();
    getLog().debug({ runId: connection.runId }, 'codex.host_tool_calls_finished');
    const end = await connection.shutdown();
    if (end.kind === 'exited' && end.code === 0 && end.signal === null) return true;
    const error = connection.closedError(end);
    getLog().error(
      {
        err: error,
        ...(end.kind === 'exited' && {
          lifecycle: 'process_abnormal_exit' satisfies ProviderLifecycleEvent,
        }),
      },
      'codex.app_server_abnormal_exit'
    );
    if (end.kind === 'cleanup_failed') throw error;
    return false;
  }

  getType(): string {
    return 'codex';
  }
}

/** What `turnRequestOf` reads beyond the request options. */
interface TurnInputs {
  tools: NativeTools;
  login: CodexLogin | undefined;
  resumeThreadId: string | undefined;
  model: string | undefined;
  titleRequest: boolean;
  nodePlugins: readonly string[] | undefined;
  threadConfig: CodexConfig;
  modelReasoningEffort: Parameters<typeof resolveModelReasoningEffort>[1];
  /** The model's route cannot take tools and an output schema in one request. */
  splitsStructuredOutput: boolean;
  run: CodexRun;
}

/** What one `sendQuery` has observed so far, shared by its turns and its error path. */
interface CallState {
  resultReported: boolean;
  /** A process ended abnormally, so its work may still be running unobserved. */
  observationLost: boolean;
  /** The held-back success of a split call's tool turn. */
  toolTurnResult: ResultChunk | undefined;
}

/**
 * Pass one turn's chunks through and report its result. A turn that `holdsSuccess` keeps a
 * successful result back as the tool turn's; a later result carries that turn's usage.
 */
async function* reportedTurn(
  stream: AsyncIterable<MessageChunk>,
  call: CallState,
  turn: { holdsSuccess: boolean; catalogId: string | undefined; abortSignal?: AbortSignal }
): AsyncGenerator<MessageChunk> {
  for await (const chunk of closeOpenToolCalls(stream, { resultEndsTurn: true })) {
    if (chunk.type === 'result') {
      if (turn.holdsSuccess && !chunk.failure) {
        // A turn's later result adds the usage its subagents reported after its first.
        call.toolTurnResult = withToolTurnOf(chunk, call.toolTurnResult);
        continue;
      }
      withToolTurnOf(chunk, call.toolTurnResult);
      // The first result carries the tool turn's tokens; a later one, which a final turn whose
      // subagents outlive its first result reports, carries only the usage reported since.
      if (call.toolTurnResult) call.toolTurnResult = { ...call.toolTurnResult, tokens: undefined };
      reportResult(chunk, turn.abortSignal, turn.catalogId);
      call.resultReported = true;
    }
    yield chunk;
  }
}

/**
 * The final turn reports the whole call: both turns' tokens, and whether the node's own
 * session was resumed. Its internal resume of the tool turn's thread is not one.
 */
function withToolTurnOf(final: ResultChunk, toolTurn: ResultChunk | undefined): ResultChunk {
  if (!toolTurn) return final;
  const tokens = mergeTokenUsage(
    [toolTurn.tokens, final.tokens].filter((usage): usage is TokenUsage => usage !== undefined)
  );
  if (tokens) final.tokens = tokens;
  if (toolTurn.resumed) final.resumed = true;
  else delete final.resumed;
  return final;
}

/** The tool-free turn: every tool off, the empty plugin scope, and the schema. */
function finalTurnRequestOf(
  request: Omit<TurnRequest, 'connection'>,
  turnParams: TurnRequest['turnParams'],
  launchConfig: CodexProviderDefaults
): Omit<TurnRequest, 'connection' | 'resumeSessionId'> {
  return {
    ...request,
    tools: buildCodexNativeTools([]),
    forkSession: false,
    // The empty title scope: no plugin, app or MCP server, which the thread check enforces.
    nodePlugins: [],
    threadParams: {
      ...request.threadParams,
      config: { ...buildThreadConfig(launchConfig, undefined, true), ...TOOL_FREE_THREAD_CONFIG },
    },
    turnParams,
    hasOutputFormat: true,
  };
}

/**
 * The turn `streamTurn` runs, less the connection, which starts after it is built. When the
 * output schema must not ride with the tools, the turn goes without it and `finalTurn` is the
 * tool-free turn that carries it.
 */
function turnRequestOf(
  prompt: string,
  cwd: string,
  requestOptions: SendQueryOptions | undefined,
  inputs: TurnInputs
): {
  request: Omit<TurnRequest, 'connection'>;
  finalTurn: { model: string; turnParams: TurnRequest['turnParams'] } | undefined;
} {
  const { outputSchema, hasOutputFormat } = buildOutputSchema(requestOptions);
  const effort = inputs.modelReasoningEffort;
  const { model, run } = inputs;
  // `splitsStructuredOutput` implies a model; the check narrows it for the final turn.
  const split = inputs.splitsStructuredOutput && outputSchema !== undefined && model !== undefined;
  const finalTurn = split
    ? {
        model,
        turnParams: {
          input: [{ type: 'text' as const, text: FINAL_ANSWER_INSTRUCTION, text_elements: [] }],
          ...(effort ? { effort } : {}),
          outputSchema,
        },
      }
    : undefined;
  // Multi-agent is fixed when the thread starts, so a split thread starts without it. A
  // catalog entry with `multi_agent_version: v2` adds its collaboration tools regardless.
  const threadConfig = split
    ? { ...inputs.threadConfig, features: { multi_agent: false } }
    : inputs.threadConfig;
  const request: Omit<TurnRequest, 'connection'> = {
    abortSignal: requestOptions?.abortSignal,
    tools: inputs.tools,
    login: inputs.login,
    cwd,
    resumeSessionId: inputs.resumeThreadId,
    forkSession: requestOptions?.forkSession === true,
    authoritativeCredential: Object.values(CODEX_CREDENTIAL_ENV).some(
      key => requestOptions?.userCredentialEnvKeys?.includes(key) && requestOptions.env?.[key]
    ),
    threadParams: {
      sandbox: inputs.titleRequest ? 'read-only' : 'danger-full-access',
      approvalPolicy: 'never',
      ...(model ? { model } : {}),
      config: threadConfig,
    },
    turnParams: {
      input: [
        { type: 'text', text: buildEffectivePrompt(prompt, requestOptions), text_elements: [] },
      ],
      ...(effort ? { effort } : {}),
      ...(outputSchema !== undefined && !split ? { outputSchema } : {}),
    },
    nodePlugins: inputs.nodePlugins,
    hasOutputFormat: hasOutputFormat && !split,
    model,
    onThread: id => {
      run.threadId = id;
    },
    onTurn: id => {
      run.turnId = id;
    },
    onContextWindow: tokens => {
      run.contextWindow = tokens;
    },
  };
  return { request, finalTurn };
}
