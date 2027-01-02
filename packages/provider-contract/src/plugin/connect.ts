import { z } from 'zod';
import { nativeToolInputParser } from '../native-tools';
import {
  listModelsRequestSchema,
  providerDiagnosticsSchema,
  providerModelCatalogSchema,
  type ProviderDiagnostics,
  type ProviderModelCatalog,
} from '../information';
import type { IAgentProvider, SendQueryOptions } from '../agent-provider';
import { credentialStatusSchema, type CredentialStatus } from '../credential-status';
import type { ProviderChunk } from '../events';
import type { ProviderSettled } from '../settled';
import type { TurnMessage } from '../turn-messages';
import { PluginProtocolError, PluginRpc, type PluginIO } from './rpc';
import {
  PROVIDER_PLUGIN_PROTOCOL,
  diagnoseRequestSchema,
  chunkNotificationSchema,
  currentCredentialRequestSchema,
  toolCallRequestSchema,
  logNotificationSchema,
  type ProviderLog,
  checkCredentialParamsSchema,
  resolveCredentialModelRequestSchema,
  HOST_ONLY_REQUEST_KEYS,
  initializeResponseSchema,
  newSessionResponseSchema,
  promptResponseSchema,
  providerSessionRequestSchema,
  resolveCredentialModelResponseSchema,
  turnMessageOutcomeNotificationSchema,
  type ProviderPluginDescriptor,
} from './wire';

export interface ConnectedProvider extends IAgentProvider {
  readonly descriptor: ProviderPluginDescriptor;
  resolveCredentialModel(
    request: Parameters<NonNullable<IAgentProvider['resolveCredentialModel']>>[0]
  ): Promise<string | undefined>;
  diagnose: NonNullable<IAgentProvider['diagnose']>;
  close(): Promise<void>;
}

interface Turn {
  controller: ReadableStreamDefaultController<ProviderChunk>;
  tools: NonNullable<SendQueryOptions['nativeTools']>;
  currentCredential: SendQueryOptions['currentUserCredential'];
  settled: ProviderSettled | undefined;
  ended: boolean;
  cancelled: boolean;
  /** The turn messages sent to the plugin that it has reported no outcome for, by message id. */
  turnMessages: Map<string, TurnMessage>;
}
function finish(turn: Turn, error?: unknown): void {
  if (turn.ended) return;
  turn.ended = true;
  if (error !== undefined) turn.controller.error(error);
  else turn.controller.close();
}

function omitUndefinedFields(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(omitUndefinedFields);
  if (
    value !== null &&
    typeof value === 'object' &&
    (Object.getPrototypeOf(value) === Object.prototype || Object.getPrototypeOf(value) === null)
  ) {
    return Object.fromEntries(
      Object.entries(value)
        .filter(([, field]) => field !== undefined)
        .map(([key, field]) => [key, omitUndefinedFields(field)])
    );
  }
  return value;
}

// Reads only what a plugin on any protocol advertises, so a mismatch names both versions
// instead of failing the full descriptor parse.
const agentCapabilitiesSchema = initializeResponseSchema.shape.agentCapabilities;
const agentMetaSchema = agentCapabilitiesSchema.shape._meta;
const advertisedProtocolSchema = initializeResponseSchema.pick({ agentCapabilities: true }).extend({
  agentCapabilities: agentCapabilitiesSchema.pick({ _meta: true }).extend({
    _meta: agentMetaSchema.extend({
      archon: agentMetaSchema.shape.archon
        .pick({ id: true, protocol: true })
        .extend({ protocol: z.number().int().positive() }),
    }),
  }),
});

export async function connectProvider(
  io: PluginIO,
  options: { onLog?: (record: ProviderLog) => void } = {}
): Promise<ConnectedProvider> {
  const rpc = new PluginRpc(io);
  const turns = new Map<string, Turn>();
  rpc.handle('_archon/tool_call', async raw => {
    const { sessionId, name, input, providerCallId } = rpc.parse(toolCallRequestSchema, raw);
    const turn = turns.get(sessionId);
    if (!turn || turn.ended || turn.cancelled || turn.settled)
      throw rpc.error('tool call names an inactive session');
    const tool = turn.tools.find(tool => tool.name === name);
    if (!tool) throw rpc.error('tool call names an unknown tool');
    const parsed = nativeToolInputParser(tool.inputSchema).safeParse(input);
    if (!parsed.success) throw rpc.error('invalid tool input');
    const call = providerCallId === undefined ? undefined : { providerCallId };
    return { text: await tool.handler(parsed.data, call) };
  });
  rpc.handle('_archon/current_credential', async raw => {
    const { sessionId, vendor } = rpc.parse(currentCredentialRequestSchema, raw);
    const turn = turns.get(sessionId);
    if (!turn) throw rpc.error('current credential request names an unknown session');
    if (!turn.currentCredential) throw rpc.error('the turn has no delivered credentials');
    return { credential: await turn.currentCredential(vendor) };
  });
  rpc.on('_archon/log', raw => {
    const record = rpc.parse(logNotificationSchema, raw);
    options.onLog?.(record);
  });
  rpc.on('_archon/chunk', raw => {
    const { sessionId, chunk } = rpc.parse(chunkNotificationSchema, raw);
    const turn = turns.get(sessionId);
    if (!turn) throw rpc.error('chunk names an unknown session');
    if (turn.settled) throw rpc.error('chunk arrived after settled');
    // A provider can reject while unwinding after settled. Do not expose completion
    // until session/prompt acknowledges that the provider's iterator succeeded.
    if (chunk.type === 'settled') {
      turn.settled = chunk;
      return;
    }
    if (turn.ended) return;
    turn.controller.enqueue(chunk);
  });
  // A plugin built before outcomes existed sends none, so its messages end unconfirmed. An
  // outcome for a turn that ended has nowhere to go.
  rpc.on('_archon/turn_message_outcome', raw => {
    const report = rpc.parse(turnMessageOutcomeNotificationSchema, raw);
    const open = turns.get(report.sessionId)?.turnMessages;
    const message = open?.get(report.messageId);
    if (report.outcome === 'delivered') message?.delivered();
    else message?.refused(report.error);
    open?.delete(report.messageId);
  });
  let descriptor: ProviderPluginDescriptor;
  try {
    const raw = await rpc.request('initialize', {
      protocolVersion: 1,
      clientCapabilities: {
        fs: { readTextFile: false, writeTextFile: false },
        terminal: false,
        _meta: { archon: { protocol: PROVIDER_PLUGIN_PROTOCOL } },
      },
    });
    const advertised = advertisedProtocolSchema.safeParse(raw);
    if (advertised.success) {
      const { id, protocol } = advertised.data.agentCapabilities._meta.archon;
      if (protocol !== PROVIDER_PLUGIN_PROTOCOL) {
        rpc.plugin = id;
        throw rpc.mismatch(PROVIDER_PLUGIN_PROTOCOL, protocol);
      }
    }
    const response = rpc.parse(initializeResponseSchema, raw);
    descriptor = response.agentCapabilities._meta.archon;
    rpc.plugin = descriptor.id;
  } catch (error) {
    await rpc.close();
    throw error;
  }

  return {
    descriptor,
    getType: () => descriptor.id,
    getCapabilities: () => descriptor.capabilities,
    close: () => rpc.close(),
    async diagnose(request): Promise<ProviderDiagnostics> {
      request.signal.throwIfAborted();
      return abortable(
        rpc.request(
          '_archon/diagnose',
          diagnoseRequestSchema.parse({
            model: request.model,
            assistantConfig: omitUndefinedFields(request.assistantConfig),
          }),
          providerDiagnosticsSchema
        ),
        request.signal
      );
    },
    // The env stays out of the request, as a host turn's does: the process host starts the
    // plugin with it, and `serveProvider` hands the provider its own process env.
    async listModels(request): Promise<ProviderModelCatalog> {
      request.signal.throwIfAborted();
      return abortable(
        rpc.request(
          '_archon/list_models',
          listModelsRequestSchema.parse({
            scope: request.scope,
            assistantConfig: omitUndefinedFields(request.assistantConfig),
            userCredentialEnvKeys: request.userCredentialEnvKeys,
            userCredentials: request.userCredentials,
          }),
          providerModelCatalogSchema
        ),
        request.signal
      );
    },
    async checkCredential(request): Promise<CredentialStatus> {
      request.signal.throwIfAborted();
      const { env, signal, ...params } = request;
      const response = rpc.request(
        '_archon/check_credential',
        checkCredentialParamsSchema.parse({
          ...params,
          ...(request.execContext?.kind === 'container' ? { env } : {}),
        }),
        credentialStatusSchema
      );
      return abortable(response, signal);
    },
    async resolveCredentialModel(request): Promise<string | undefined> {
      const { model } = await rpc.request(
        '_archon/resolve_credential_model',
        resolveCredentialModelRequestSchema.parse(request),
        resolveCredentialModelResponseSchema
      );
      return model;
    },
    async *sendQuery(
      prompt: string,
      cwd: string,
      resumeSessionId?: string,
      options: SendQueryOptions = {}
    ): AsyncGenerator<ProviderChunk> {
      if (options.abortSignal?.aborted) return;
      const serializable = Object.fromEntries(
        Object.entries(options)
          .filter(
            ([key]) =>
              key !== 'nativeTools' &&
              key !== 'env' &&
              !HOST_ONLY_REQUEST_KEYS.some(hostKey => hostKey === key)
          )
          .map(([key, value]) => [
            key,
            key === 'nodeConfig' || key === 'assistantConfig' ? omitUndefinedFields(value) : value,
          ])
      );
      const request = providerSessionRequestSchema.parse({
        ...serializable,
        ...(options.nativeTools
          ? { nativeTools: options.nativeTools.map(({ handler: _handler, ...spec }) => spec) }
          : {}),
        ...(options.execContext?.kind === 'container' && options.env ? { env: options.env } : {}),
        prompt,
        cwd,
        resumeSessionId,
      });
      const { sessionId } = await rpc.request(
        'session/new',
        { cwd, mcpServers: [], _meta: { archon: { request } } },
        newSessionResponseSchema
      );
      if (options.abortSignal?.aborted) {
        await rpc.notify('session/cancel', { sessionId });
        return;
      }
      let turn!: Turn;
      const chunks = new ReadableStream<ProviderChunk>({
        start(controller): void {
          turn = {
            controller,
            tools: options.nativeTools ?? [],
            currentCredential: options.currentUserCredential,
            settled: undefined,
            ended: false,
            cancelled: false,
            turnMessages: new Map(),
          };
          turns.set(sessionId, turn);
        },
      });
      const reader = chunks.getReader();
      const cancel = (): void => {
        if (turn.cancelled || turn.settled) return;
        turn.cancelled = true;
        void rpc.notify('session/cancel', { sessionId }).catch(error => {
          finish(turn, error);
        });
      };
      options.abortSignal?.addEventListener('abort', cancel, { once: true });
      // Sent after session/prompt on the same ordered stream, for as long as the turn runs.
      const forwardTurnMessages = async (messages: AsyncIterable<TurnMessage>): Promise<void> => {
        let sent = 0;
        try {
          for await (const message of messages) {
            if (turn.ended || turn.cancelled || turn.settled) return;
            const messageId = String(sent++);
            turn.turnMessages.set(messageId, message);
            await rpc.notify('_archon/turn_message', { sessionId, text: message.text, messageId });
          }
        } catch (error) {
          finish(turn, error);
        }
      };
      const prompted = rpc.request(
        'session/prompt',
        { sessionId, prompt: [{ type: 'text', text: prompt }] },
        promptResponseSchema
      );
      void prompted
        .then(() => {
          if (!turn.settled && !turn.cancelled)
            throw rpc.error('provider stream ended before settled');
          if (turn.settled && !turn.ended) turn.controller.enqueue(turn.settled);
          finish(turn);
        })
        .catch(error => {
          if (turn.cancelled && error instanceof PluginProtocolError && error.reason === 'closed')
            finish(turn);
          else finish(turn, error);
        })
        .finally(() => {
          turns.delete(sessionId);
        });
      if (options.turnMessages) void forwardTurnMessages(options.turnMessages);
      if (options.abortSignal?.aborted) cancel();
      try {
        while (true) {
          const { done, value } = await reader.read();
          if (done) return;
          yield value;
          if (value.type === 'settled') return;
        }
      } finally {
        options.abortSignal?.removeEventListener('abort', cancel);
        cancel();
        turn.ended = true;
        await reader.cancel();
        reader.releaseLock();
      }
    },
  };
}

async function abortable<T>(pending: Promise<T>, signal: AbortSignal): Promise<T> {
  signal.throwIfAborted();
  let abort: (() => void) | undefined;
  const cancelled = new Promise<never>((_, reject) => {
    abort = (): void => {
      const reason: unknown = signal.reason;
      reject(reason instanceof Error ? reason : new Error(String(reason)));
    };
    signal.addEventListener('abort', abort, { once: true });
  });
  try {
    return await Promise.race([pending, cancelled]);
  } finally {
    if (abort) signal.removeEventListener('abort', abort);
  }
}
