/**
 * A scripted stand-in for `codex app-server`, driven through the provider's injectable
 * spawner. It speaks the real JSONL framing over PassThrough streams, so the JSON-RPC
 * client under test is the production one; only the process is fake.
 *
 * Every frame it sends is typed with the protocol generated from the pinned Codex, so a
 * regeneration that renames or adds a field fails type-check here.
 */
import type { DynamicToolCallParams } from '../codex/protocol/v2/DynamicToolCallParams';
import type { DynamicToolCallResponse } from '../codex/protocol/v2/DynamicToolCallResponse';
import type { GetAccountResponse } from '../codex/protocol/v2/GetAccountResponse';
import type { AuthMode } from '../codex/protocol/AuthMode';
import type { GetAuthStatusResponse } from '../codex/protocol/GetAuthStatusResponse';
import { EventEmitter } from 'events';
import { PassThrough } from 'stream';
import type { ChildProcessWithoutNullStreams } from 'child_process';
import type { Spawner } from '../codex/app-server';
import type { ClientRequest } from '../codex/protocol/ClientRequest';
import type { InitializeParams } from '../codex/protocol/InitializeParams';
import type { InitializeResponse } from '../codex/protocol/InitializeResponse';
import type { ServerNotification } from '../codex/protocol/ServerNotification';
import type { CodexErrorInfo } from '../codex/protocol/v2/CodexErrorInfo';
import type { ConfigReadResponse } from '../codex/protocol/v2/ConfigReadResponse';
import type { ListMcpServerStatusResponse } from '../codex/protocol/v2/ListMcpServerStatusResponse';
import type { McpServerStatus } from '../codex/protocol/v2/McpServerStatus';
import type { Model } from '../codex/protocol/v2/Model';
import type { ModelListResponse } from '../codex/protocol/v2/ModelListResponse';
import type { PluginInstalledResponse } from '../codex/protocol/v2/PluginInstalledResponse';
import type { PluginReadResponse } from '../codex/protocol/v2/PluginReadResponse';
import type { PluginSummary } from '../codex/protocol/v2/PluginSummary';
import type { FileUpdateChange } from '../codex/protocol/v2/FileUpdateChange';
import type { LoginAccountParams } from '../codex/protocol/v2/LoginAccountParams';
import type { LoginAccountResponse } from '../codex/protocol/v2/LoginAccountResponse';
import type { McpToolCallStatus } from '../codex/protocol/v2/McpToolCallStatus';
import type { RateLimitWindow } from '../codex/protocol/v2/RateLimitWindow';
import type { Thread } from '../codex/protocol/v2/Thread';
import type { ThreadForkResponse } from '../codex/protocol/v2/ThreadForkResponse';
import type { ThreadItem } from '../codex/protocol/v2/ThreadItem';
import type { ThreadResumeResponse } from '../codex/protocol/v2/ThreadResumeResponse';
import type { ThreadStartResponse } from '../codex/protocol/v2/ThreadStartResponse';
import type { TokenUsageBreakdown } from '../codex/protocol/v2/TokenUsageBreakdown';
import type { Turn } from '../codex/protocol/v2/Turn';
import type { TurnError } from '../codex/protocol/v2/TurnError';
import type { TurnInterruptResponse } from '../codex/protocol/v2/TurnInterruptResponse';
import type { TurnStartResponse } from '../codex/protocol/v2/TurnStartResponse';
import type { TurnStatus } from '../codex/protocol/v2/TurnStatus';

/** A request method, from the generated protocol: a renamed method fails type-check here. */
type Method = ClientRequest['method'];

type CommandExecution = Extract<ThreadItem, { type: 'commandExecution' }>;
type McpToolCall = Extract<ThreadItem, { type: 'mcpToolCall' }>;

export interface FakeTurnScript {
  toolCalls?: DynamicToolCallParams[];
  account?: GetAccountResponse['account'];
  /** `requiresOpenaiAuth` in the default `account/read` answer (default true). */
  requiresOpenaiAuth?: boolean;
  accountResponse?: unknown;
  /** The stored login `getAuthStatus` reports; `null` is none. The default `'chatgpt'` lets
   * an `account: null` script drive the refresh path. */
  authMethod?: AuthMode | null;
  /** Replaces the whole `getAuthStatus` answer. */
  authStatusResponse?: unknown;
  /** Never answer `initialize`, as a Codex that hangs on startup would not. */
  ignoreInitialize?: boolean;
  /** Answer `account/read` only when the test calls `answer`; never calling it ignores the read. */
  deferAccountRead?: (answer: () => void) => void;
  /** Notifications sent after `turn/start` answers, in order. */
  notifications?: ServerNotification[];
  /** End the turn with this `turn/completed` status (default `completed`); `null` sends none. */
  completion?: { status: TurnStatus; error?: TurnError | null } | null;
  /** Exit the process with this code after the notifications instead of completing. */
  exitCode?: number;
  /**
   * End the process as soon as it starts, before any response: exit with `code`, or be
   * killed by `signal`.
   */
  startupFailure?: { code: number; stderr: string } | { signal: NodeJS.Signals; stderr: string };
  /** JSON-RPC errors by method. */
  errors?: Partial<Record<Method, { code: number; message: string }>>;
  /** Fail the spawn itself with this errno code. */
  spawnError?: string;
  /** Never answer `turn/interrupt`, as a wedged Codex would not. */
  ignoreInterrupt?: boolean;
  /** Keep running when stdin closes; only a signal ends the process. */
  ignoreStdinClose?: boolean;
  /** Exit with this code when stdin closes (default 0). */
  stdinCloseExitCode?: number;
  /**
   * Exit this long after stdin closes, and let no signal end the process sooner, as a
   * Codex still shutting down on a loaded machine does. The exit is clean unless a
   * SIGTERM arrived in that window, which makes a real Codex exit 1.
   */
  exitsAfterStdinCloseMs?: number;
  /** MCP server names the user's config defines, as `config/read` reports them. */
  configuredServers?: string[];
  /** Installed plugins in one local marketplace: id (`name@fixture`) to its MCP server names. */
  installedPlugins?: Record<string, string[]>;
  /** `mcpServerStatus/list` pages for the thread, in order (default: one empty page). */
  mcpStatusPages?: ServerStatus[][];
  /** `model/list` pages, in order (default: one empty page). */
  modelPages?: FakeModel[][];
}

/** The `model/list` fields a test sets; the rest are filled in. */
export type FakeModel = Pick<Model, 'model' | 'displayName'> & { efforts?: string[] };

/** The `mcpServerStatus/list` fields a test sets; the rest are filled in. */
export type ServerStatus = Pick<McpServerStatus, 'name' | 'pluginId' | 'runtimeStatus'> &
  Partial<Pick<McpServerStatus, 'toolsError'>>;

export interface FakeRequest {
  method: string;
  params: Record<string, unknown>;
}

export interface FakeProcess {
  args: string[];
  env: Record<string, string>;
  binary: string;
  requests: FakeRequest[];
  toolResponses: { id: string; result: DynamicToolCallResponse }[];
  /** Notification methods the client sent. */
  notifications: string[];
  signals: string[];
  stdinEnded: boolean;
  send: (notification: ServerNotification) => void;
  callTool: (params: DynamicToolCallParams) => void;
  exit: (code: number) => void;
  /** Request methods in the order the client sent them. */
  readonly methods: string[];
}

export const THREAD_ID = 'thread-1';
export const TURN_ID = 'turn-1';

/** What the fake sends: a response, an error response, or a notification. */
type OutgoingFrame =
  | { id: number | string; result: unknown }
  | { id: number | string; error: { code: number; message: string } }
  | { id: number | string; method: 'item/tool/call'; params: DynamicToolCallParams }
  | ServerNotification;

export function createFakeAppServer(script: () => FakeTurnScript = () => ({})): Spawner & {
  processes: FakeProcess[];
} {
  const processes: FakeProcess[] = [];
  // Across processes, as Codex's thread ids are: every fork gets a thread id of its own.
  let forks = 0;
  const spawner: Spawner = (command, args, options) => {
    const turn = script();
    const child = new EventEmitter() as ChildProcessWithoutNullStreams;
    const stdin = new PassThrough();
    const stdout = new PassThrough();
    const stderr = new PassThrough();
    let activeThreadId = THREAD_ID;
    const record: FakeProcess = {
      args,
      env: options.env,
      binary: command,
      requests: [],
      toolResponses: [],
      notifications: [],
      signals: [],
      stdinEnded: false,
      send: notification => send(notification),
      callTool: params => send({ id: params.callId, method: 'item/tool/call', params }),
      exit: code => close(code, null),
      get methods() {
        return this.requests.map(request => request.method);
      },
    };
    processes.push(record);
    let closed = false;
    let terminatedWhileExiting = false;
    const close = (code: number | null, signal: string | null): void => {
      if (closed) return;
      closed = true;
      stdout.end();
      stderr.end();
      setImmediate(() => {
        child.emit('exit', code, signal);
        child.emit('close', code, signal);
      });
    };
    Object.assign(child, {
      stdin,
      stdout,
      stderr,
      kill: (signal: string = 'SIGTERM') => {
        record.signals.push(signal);
        if (turn.exitsAfterStdinCloseMs === undefined) close(null, signal);
        else terminatedWhileExiting = true;
        return true;
      },
    });

    if (turn.spawnError) {
      const code = turn.spawnError;
      setImmediate(() => {
        child.emit('error', Object.assign(new Error(`spawn ${command} ${code}`), { code }));
        closed = true;
        child.emit('close', -2, null);
      });
      return child;
    }
    if (turn.startupFailure) {
      const failure = turn.startupFailure;
      setImmediate(() => {
        stderr.write(failure.stderr);
        if ('signal' in failure) close(null, failure.signal);
        else close(failure.code, null);
      });
      return child;
    }

    const send = (frame: OutgoingFrame): void => {
      if (closed) return;
      const outgoing =
        'method' in frame && 'threadId' in frame.params && frame.params.threadId === THREAD_ID
          ? { ...frame, params: { ...frame.params, threadId: activeThreadId } }
          : frame;
      stdout.write(`${JSON.stringify(outgoing)}\n`);
    };

    // Like the real server, nothing but `initialize` is served before the client
    // acknowledges with the `initialized` notification.
    const finishTurn = (): void => {
      for (const frame of turn.notifications ?? []) send(frame);
      if (turn.exitCode !== undefined) close(turn.exitCode, null);
      else if (turn.completion !== null) {
        const completion = turn.completion ?? { status: 'completed' };
        send(turnCompleted(completion.status, completion.error ?? null));
      }
    };
    let callIndex = 0;
    const nextToolCall = (): void => {
      const params = turn.toolCalls?.[callIndex];
      if (!params) {
        finishTurn();
        return;
      }
      send({ id: `host-tool-${String(callIndex++)}`, method: 'item/tool/call', params });
    };
    let initialized = false;
    let experimentalApi = false;
    let buffered = '';
    const readAccount = (id: number): void => {
      const result =
        'accountResponse' in turn
          ? turn.accountResponse
          : ({
              workspaceRouting: null,
              userId: null,
              account: turn.account ?? null,
              requiresOpenaiAuth: turn.requiresOpenaiAuth ?? true,
            } satisfies GetAccountResponse);
      const answer = (): void => send({ id, result });
      if (turn.deferAccountRead) turn.deferAccountRead(answer);
      else answer();
    };
    const readAuthStatus = (id: number): void => {
      const authMethod = turn.authMethod === undefined ? 'chatgpt' : turn.authMethod;
      const requiresOpenaiAuth = turn.requiresOpenaiAuth ?? true;
      const answer: GetAuthStatusResponse = { authMethod, authToken: null, requiresOpenaiAuth };
      send({ id, result: 'authStatusResponse' in turn ? turn.authStatusResponse : answer });
    };
    const loginAccount = (id: number, params: unknown): void => {
      const login = params as LoginAccountParams;
      // The real binary's answer (codex-cli 0.162) to external tokens without the capability.
      if (login.type === 'chatgptAuthTokens' && !experimentalApi) {
        send({
          id,
          error: {
            code: -32600,
            message: 'account/login/start.chatgptAuthTokens requires experimentalApi capability',
          },
        });
        return;
      }
      send({
        id,
        result: {
          type: login.type === 'chatgptAuthTokens' ? 'chatgptAuthTokens' : 'apiKey',
        } satisfies LoginAccountResponse,
      });
    };
    const serveRequest = (id: number, method: Method, params: unknown): void => {
      switch (method) {
        case 'initialize':
          experimentalApi = (params as InitializeParams).capabilities?.experimentalApi === true;
          if (!turn.ignoreInitialize) send({ id, result: initializeResponse() });
          break;
        case 'thread/start':
          send({ id, result: threadStartResponse(THREAD_ID) });
          break;
        case 'thread/resume': {
          const { threadId } = params as { threadId: string };
          send({ id, result: threadResumeResponse(threadId) });
          break;
        }
        case 'thread/fork': {
          forks += 1;
          const source = (params as { threadId: string }).threadId;
          send({ id, result: threadForkResponse(`${source}-fork-${String(forks)}`, source) });
          break;
        }
        case 'turn/start':
          activeThreadId = (params as { threadId: string }).threadId;
          send({ id, result: { turn: turnOf('inProgress', null) } satisfies TurnStartResponse });
          nextToolCall();
          break;
        case 'turn/steer':
          send({ id, result: { turnId: TURN_ID } });
          break;
        case 'turn/interrupt':
          if (turn.ignoreInterrupt) break;
          send({ id, result: {} satisfies TurnInterruptResponse });
          send(turnCompleted('interrupted'));
          break;
        case 'account/read':
          readAccount(id);
          break;
        case 'getAuthStatus':
          readAuthStatus(id);
          break;
        case 'account/login/start':
          loginAccount(id, params);
          break;
        case 'config/read':
          send({ id, result: configReadResponse(turn.configuredServers ?? []) });
          break;
        case 'plugin/installed':
          send({ id, result: pluginInstalledResponse(turn.installedPlugins ?? {}) });
          break;
        case 'plugin/read': {
          const { pluginName } = params as { pluginName: string };
          const servers = turn.installedPlugins?.[`${pluginName}@fixture`] ?? [];
          send({ id, result: pluginReadResponse(pluginName, servers) });
          break;
        }
        case 'mcpServerStatus/list': {
          const pages = turn.mcpStatusPages ?? [[]];
          const { cursor } = params as { cursor?: string | null };
          const index = cursor ? Number(cursor) : 0;
          send({ id, result: mcpStatusResponse(pages, index) });
          break;
        }
        case 'model/list': {
          const pages = turn.modelPages ?? [[]];
          const { cursor } = params as { cursor?: string | null };
          send({ id, result: modelListResponse(pages, cursor ? Number(cursor) : 0) });
          break;
        }
        default:
          // What Codex answers for a method it does not serve. The fake serves only what
          // the provider sends, so a new request fails the test until it is scripted here.
          send({
            id,
            error: { code: -32600, message: `Invalid request: unknown variant \`${method}\`` },
          });
      }
    };
    const handleLine = (line: string): void => {
      const message = JSON.parse(line) as { id?: number; method?: string; params?: unknown };
      if (typeof message.method !== 'string') {
        const response = JSON.parse(line) as { id: string; result: DynamicToolCallResponse };
        record.toolResponses.push(response);
        nextToolCall();
        return;
      }
      if (message.id === undefined) {
        record.notifications.push(message.method);
        if (message.method === 'initialized') initialized = true;
        return;
      }
      const id = message.id;
      const method = message.method as Method;
      record.requests.push({ method, params: message.params as Record<string, unknown> });
      if (method !== 'initialize' && !initialized) {
        send({ id, error: { code: -32600, message: 'Not initialized' } });
        return;
      }
      const error = turn.errors?.[method];
      if (error) {
        send({ id, error });
        return;
      }
      serveRequest(id, method, message.params);
    };
    stdin.on('data', (chunk: Buffer) => {
      buffered += chunk.toString();
      let newline = buffered.indexOf('\n');
      while (newline >= 0) {
        const line = buffered.slice(0, newline);
        buffered = buffered.slice(newline + 1);
        newline = buffered.indexOf('\n');
        handleLine(line);
      }
    });
    stdin.on('finish', () => {
      record.stdinEnded = true;
      if (turn.exitsAfterStdinCloseMs !== undefined)
        setTimeout(() => close(terminatedWhileExiting ? 1 : 0, null), turn.exitsAfterStdinCloseMs);
      else if (!turn.ignoreStdinClose) close(turn.stdinCloseExitCode ?? 0, null);
    });
    return child;
  };
  return Object.assign(spawner, { processes });
}

function initializeResponse(): InitializeResponse {
  return {
    userAgent: 'codex-fake/0.0.0',
    codexHome: '/home/user/.codex',
    platformFamily: 'unix',
    platformOs: 'linux',
  };
}

function threadOf(id: string): Thread {
  return {
    id,
    sessionId: id,
    environments: null,
    extra: null,
    canAcceptDirectInput: null,
    daybreakEnabled: null,
    daybreakProgramPropagationEnrolled: null,
    forkedFromId: null,
    parentThreadId: null,
    attachedToThreadId: null,
    preview: '',
    ephemeral: false,
    section: null,
    sectionEnteredAt: null,
    projectId: null,
    historyMode: 'paginated',
    modelProvider: 'openai',
    model: null,
    reasoningEffort: null,
    createdAt: 0,
    updatedAt: 0,
    recencyAt: null,
    status: { type: 'idle' },
    path: null,
    cwd: '/workspace',
    cliVersion: '0.0.0',
    originator: null,
    source: 'appServer',
    threadSource: null,
    agentNickname: null,
    agentRole: null,
    gitInfo: null,
    name: null,
    turns: [],
  };
}

function threadStartResponse(id: string): ThreadStartResponse {
  return {
    thread: threadOf(id),
    model: 'gpt-fake',
    runtimeWorkspaceRoots: [],
    activePermissionProfile: null,
    multiAgentMode: 'explicitRequestOnly',
    modelProvider: 'openai',
    serviceTier: null,
    disabledPluginIds: [],
    cwd: '/workspace',
    instructionSources: [],
    approvalPolicy: 'never',
    approvalsReviewer: 'user',
    sandbox: { type: 'dangerFullAccess' },
    reasoningEffort: null,
  };
}

function threadResumeResponse(id: string): ThreadResumeResponse {
  return {
    ...threadStartResponse(id),
    collaborationMode: null,
    initialTurnsPage: null,
    turnsBackwardsCursor: null,
    itemsBackwardsCursor: null,
  };
}

function threadForkResponse(id: string, source: string): ThreadForkResponse {
  const response = threadStartResponse(id);
  return { ...response, thread: { ...response.thread, forkedFromId: source } };
}

function configReadResponse(servers: string[]): ConfigReadResponse {
  return {
    config: {
      model: null,
      review_model: null,
      model_context_window: null,
      model_auto_compact_token_limit: null,
      model_auto_compact_token_limit_scope: null,
      model_provider: null,
      approval_policy: null,
      approvals_reviewer: null,
      sandbox_mode: null,
      sandbox_workspace_write: null,
      forced_chatgpt_workspace_id: null,
      forced_login_method: null,
      web_search: null,
      client_search_provider: null,
      tools: null,
      instructions: null,
      developer_instructions: null,
      compact_prompt: null,
      model_reasoning_effort: null,
      model_reasoning_summary: null,
      model_verbosity: null,
      service_tier: null,
      analytics: null,
      apps: null,
      browser_use: null,
      computer_use: null,
      desktop: null,
      mcp_servers: Object.fromEntries(servers.map(name => [name, { command: name }])),
    },
    origins: {},
    layers: null,
  };
}

const FAKE_MARKETPLACE_PATH = '/home/user/.codex/marketplaces/fixture/marketplace.json';

function pluginSummary(id: string): PluginSummary {
  return {
    id,
    remotePluginId: null,
    version: null,
    localVersion: null,
    name: id.split('@')[0],
    shareContext: null,
    source: { type: 'local', path: '/home/user/.codex/plugins/fixture' },
    installed: true,
    installedAt: null,
    enabled: true,
    installPolicy: 'AVAILABLE',
    installPolicySource: null,
    mustShowInstallationInterstitial: null,
    authPolicy: 'ON_INSTALL',
    availability: 'AVAILABLE',
    disabledReason: null,
    eligiblePlanTypes: null,
    interface: null,
    keywords: [],
  };
}

function pluginInstalledResponse(plugins: Record<string, string[]>): PluginInstalledResponse {
  return {
    marketplaces: [
      {
        name: 'fixture',
        path: FAKE_MARKETPLACE_PATH,
        interface: null,
        plugins: Object.keys(plugins).map(pluginSummary),
      },
    ],
    marketplaceLoadErrors: [],
  };
}

function pluginReadResponse(name: string, mcpServers: string[]): PluginReadResponse {
  return {
    plugin: {
      marketplaceName: 'fixture',
      marketplacePath: FAKE_MARKETPLACE_PATH,
      summary: pluginSummary(`${name}@fixture`),
      shareUrl: null,
      description: null,
      skills: [],
      onboardingSkill: null,
      hooks: [],
      apps: [],
      appTemplates: [],
      mcpServers,
      scheduledTasks: null,
    },
  };
}

function mcpStatusResponse(pages: ServerStatus[][], index: number): ListMcpServerStatusResponse {
  return {
    data: (pages[index] ?? []).map(server => ({
      ...server,
      httpOrigin: null,
      serverInfo: null,
      serverCapabilities: null,
      tools: {},
      toolListMeta: null,
      toolsError: server.toolsError ?? null,
      resources: [],
      resourceTemplates: [],
      authStatus: 'unsupported',
    })),
    nextCursor: index + 1 < pages.length ? String(index + 1) : null,
  };
}

function modelListResponse(pages: FakeModel[][], index: number): ModelListResponse {
  return {
    data: (pages[index] ?? []).map(({ efforts = [], ...model }) => ({
      ...model,
      id: model.model,
      upgrade: null,
      upgradeInfo: null,
      availabilityNux: null,
      description: '',
      modelSpecialty: null,
      hidden: false,
      supportedReasoningEfforts: efforts.map(reasoningEffort => ({
        reasoningEffort,
        description: '',
      })),
      defaultReasoningEffort: efforts[0] ?? 'medium',
      inputModalities: [],
      supportsPersonality: false,
      multiAgentVersion: null,
      additionalSpeedTiers: [],
      serviceTiers: [],
      defaultServiceTier: null,
      availableAccessPrograms: null,
      isDefault: false,
    })),
    nextCursor: index + 1 < pages.length ? String(index + 1) : null,
  };
}

function turnOf(status: TurnStatus, error: TurnError | null, id = TURN_ID): Turn {
  return {
    id,
    rootTurnId: null,
    items: [],
    itemsView: 'notLoaded',
    status,
    error,
    startedAt: null,
    completedAt: null,
    durationMs: null,
  };
}

// ─── Notification builders ───────────────────────────────────────────────

/** `turn/completed`; pass another `turnId` to replay an earlier turn's completion. */
export function turnCompleted(
  status: TurnStatus,
  error: TurnError | null = null,
  turnId = TURN_ID,
  threadId = THREAD_ID
): ServerNotification {
  return {
    method: 'turn/completed',
    params: { threadId, turn: turnOf(status, error, turnId) },
  };
}

export function itemStarted(
  item: ThreadItem,
  threadId = THREAD_ID,
  turnId = TURN_ID
): ServerNotification {
  return {
    method: 'item/started',
    params: { item, threadId, turnId, startedAtMs: 0 },
  };
}

export function itemCompleted(
  item: ThreadItem,
  threadId = THREAD_ID,
  turnId = TURN_ID
): ServerNotification {
  return {
    method: 'item/completed',
    params: { item, threadId, turnId, completedAtMs: 0 },
  };
}

export function agentMessage(text: string, id = 'msg-1'): ServerNotification {
  return itemCompleted({
    type: 'agentMessage',
    moderation: null,
    id,
    text,
    phase: null,
    memoryCitation: null,
    delivery: null,
    questions: null,
  });
}

export function command(
  id: string,
  commandLine: string,
  done?: { status?: CommandExecution['status']; exitCode?: number | null; output?: string }
): CommandExecution {
  return {
    type: 'commandExecution',
    id,
    pluginId: null,
    scriptPath: null,
    command: commandLine,
    cwd: '/workspace',
    processId: null,
    source: 'agent',
    status: done?.status ?? (done ? 'completed' : 'inProgress'),
    commandActions: [],
    aggregatedOutput: done?.output ?? null,
    exitCode: done?.exitCode ?? null,
    durationMs: null,
  };
}

export function webSearch(id: string, query: string): ThreadItem {
  return { type: 'webSearch', id, query, action: null, results: null };
}

export function mcpToolCall(
  id: string,
  server: string,
  tool: string,
  status: McpToolCallStatus,
  args: Record<string, string>,
  error: string | null = null
): McpToolCall {
  return {
    type: 'mcpToolCall',
    id,
    server,
    environmentId: null,
    tool,
    status,
    arguments: args,
    appContext: null,
    mcpAppUi: null,
    pluginId: null,
    readOnlyHint: null,
    result: null,
    error: error === null ? null : { message: error },
    durationMs: null,
  };
}

export function fileChange(id: string, changes: FileUpdateChange[]): ThreadItem {
  return { type: 'fileChange', id, changes, status: 'completed' };
}

export function reasoning(id: string, summary: string[], content: string[] = []): ThreadItem {
  return { type: 'reasoning', id, summary, content };
}

export function plan(id: string, text: string): ThreadItem {
  return { type: 'plan', id, text };
}

interface Usage {
  input: number;
  output: number;
  cached?: number;
  cacheWrite?: number;
}

function breakdownOf(usage: Usage): TokenUsageBreakdown {
  return {
    totalTokens: usage.input + usage.output,
    inputTokens: usage.input,
    cachedInputTokens: usage.cached ?? 0,
    cacheWriteInputTokens: usage.cacheWrite ?? 0,
    outputTokens: usage.output,
    reasoningOutputTokens: 0,
  };
}

/**
 * A usage snapshot: `total` is the thread's cumulative usage, `last` the most recent
 * request's. They are equal for the first request of a new thread.
 */
export function tokenUsage(
  total: Usage,
  last: Usage = total,
  turnId = TURN_ID,
  threadId = THREAD_ID
): ServerNotification {
  return {
    method: 'thread/tokenUsage/updated',
    params: {
      threadId,
      turnId,
      tokenUsage: { total: breakdownOf(total), last: breakdownOf(last), modelContextWindow: null },
    },
  };
}

type Window = Pick<RateLimitWindow, 'usedPercent' | 'resetsAt'>;

export function rateLimits(
  primary: Window | null,
  secondary: Window | null = null
): ServerNotification {
  const windowOf = (window: Window | null): RateLimitWindow | null =>
    window && { ...window, windowDurationMins: null };
  return {
    method: 'account/rateLimits/updated',
    params: {
      rateLimits: {
        limitId: 'codex',
        limitName: null,
        normalModelSlug: null,
        primary: windowOf(primary),
        secondary: windowOf(secondary),
        credits: null,
        individualLimit: null,
        spendControlReached: null,
        planType: null,
        rateLimitReachedType: null,
      },
    },
  };
}

/** A failed turn's error, as `turn/completed` carries it. */
export function turnError(codexErrorInfo: CodexErrorInfo | null, message: string): TurnError {
  return { message, codexErrorInfo, additionalDetails: null, misalignment: null };
}

export function errorNotification(
  message: string,
  willRetry: boolean,
  codexErrorInfo: CodexErrorInfo | null = null
): ServerNotification {
  return {
    method: 'error',
    params: {
      error: turnError(codexErrorInfo, message),
      willRetry,
      threadId: THREAD_ID,
      turnId: TURN_ID,
    },
  };
}

export function subAgentActivity(
  kind: Extract<ThreadItem, { type: 'subAgentActivity' }>['kind'],
  agentThreadId = 'child-thread'
): Extract<ThreadItem, { type: 'subAgentActivity' }> {
  return {
    type: 'subAgentActivity',
    model: null,
    reasoningEffort: null,
    id: `activity-${kind}`,
    kind,
    agentThreadId,
    agentPath: '/root/sleep_probe',
  };
}
