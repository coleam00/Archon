import { z } from 'zod';
import {
  listModelsRequestSchema,
  providerDiagnosticsSchema,
  providerModelCatalogSchema,
} from '../information';
import { Readable, Writable } from 'node:stream';
import type { IAgentProvider, UserCredential } from '../agent-provider';
import { createTurnMessageQueue, type TurnMessageQueue } from '../turn-messages';
import type { ProviderStopReason } from '../result';
import { PluginRemoteError, PluginRpc, type PluginIO } from './rpc';
import {
  diagnoseRequestSchema,
  acpStopReason,
  toolCallResponseSchema,
  currentCredentialResponseSchema,
  logNotificationSchema,
  type ProviderLogSink,
  cancelNotificationSchema,
  turnMessageNotificationSchema,
  checkCredentialParamsSchema,
  initializeRequestSchema,
  newSessionRequestSchema,
  promptRequestSchema,
  providerPluginDescriptorSchema,
  resolveCredentialModelRequestSchema,
  type ProviderPluginDescriptor,
  type ProviderSessionRequest,
} from './wire';

const hostCapabilitiesSchema = initializeRequestSchema.shape.clientCapabilities;
const hostMetaSchema = hostCapabilitiesSchema.shape._meta;
const hostProtocolSchema = initializeRequestSchema.pick({ clientCapabilities: true }).extend({
  clientCapabilities: hostCapabilitiesSchema.pick({ _meta: true }).extend({
    _meta: hostMetaSchema.extend({
      archon: hostMetaSchema.shape.archon
        .pick({ protocol: true })
        .extend({ protocol: z.number().int().positive() }),
    }),
  }),
});

export async function serveProvider(
  options: {
    descriptor: ProviderPluginDescriptor;
    create: (log: ProviderLogSink) => IAgentProvider;
  },
  io: PluginIO = {
    readable: Readable.toWeb(process.stdin),
    writable: Writable.toWeb(process.stdout),
  }
): Promise<void> {
  const env = Object.fromEntries(
    Object.entries(process.env).filter((entry): entry is [string, string] => entry[1] !== undefined)
  );
  const descriptor = providerPluginDescriptorSchema.parse(options.descriptor);
  const rpc = new PluginRpc(io);
  rpc.plugin = descriptor.id;
  const log: ProviderLogSink = record =>
    rpc.notify('_archon/log', logNotificationSchema.parse(record));
  const connectionAbort = new AbortController();
  const sessions = new Map<
    string,
    {
      request: ProviderSessionRequest;
      abort: AbortController;
      active: boolean;
      turnMessages: TurnMessageQueue;
    }
  >();
  let initialized = false;
  let nextSession = 0;
  function requireInitialized(): void {
    if (!initialized) throw new Error('initialize must complete before provider requests');
  }
  // ACP negotiation: a host on another protocol still receives this plugin's descriptor so
  // it can name both versions, but the plugin stays uninitialized and serves it nothing.
  rpc.handle('initialize', raw => {
    if (
      hostProtocolSchema.parse(raw).clientCapabilities._meta.archon.protocol === descriptor.protocol
    ) {
      initializeRequestSchema.parse(raw);
      initialized = true;
    }
    return {
      protocolVersion: 1,
      agentCapabilities: { _meta: { archon: descriptor } },
      authMethods: [],
    };
  });
  rpc.handle('session/new', raw => {
    requireInitialized();
    const params = newSessionRequestSchema.parse(raw);
    const request = params._meta.archon.request;
    if (request.cwd !== params.cwd)
      throw new Error('session/new cwd disagrees with Archon request');
    const sessionId = String(nextSession++);
    sessions.set(sessionId, {
      request,
      abort: new AbortController(),
      active: false,
      turnMessages: createTurnMessageQueue(),
    });
    return { sessionId };
  });
  rpc.handle('session/prompt', async raw => {
    requireInitialized();
    const params = promptRequestSchema.parse(raw);
    const session = sessions.get(params.sessionId);
    if (!session || session.active) throw new Error('Unknown or active provider session');
    const { prompt, cwd, resumeSessionId, nativeTools, ...requestOptions } = session.request;
    if (params.prompt[0].text !== prompt)
      throw new Error('session/prompt disagrees with Archon request');
    session.active = true;
    let reason: ProviderStopReason | undefined;
    try {
      for await (const chunk of options.create(log).sendQuery(prompt, cwd, resumeSessionId, {
        ...requestOptions,
        env: requestOptions.execContext?.kind === 'container' ? requestOptions.env : env,
        ...(nativeTools
          ? {
              nativeTools: nativeTools.map(spec => ({
                ...spec,
                handler: async (input, call): Promise<string> =>
                  rpc.parse(
                    toolCallResponseSchema,
                    await rpc.request('_archon/tool_call', {
                      sessionId: params.sessionId,
                      name: spec.name,
                      input,
                      providerCallId: call?.providerCallId,
                    })
                  ).text,
              })),
            }
          : {}),
        ...(requestOptions.userCredentials
          ? {
              currentUserCredential: async (vendor: string): Promise<UserCredential> =>
                rpc.parse(
                  currentCredentialResponseSchema,
                  await rpc.request('_archon/current_credential', {
                    sessionId: params.sessionId,
                    vendor,
                  })
                ).credential,
            }
          : {}),
        abortSignal: session.abort.signal,
        ...(descriptor.capabilities.turnMessages === true
          ? { turnMessages: session.turnMessages }
          : {}),
      })) {
        if (chunk.type === 'result') reason = chunk.stopReason;
        await rpc.notify('_archon/chunk', { sessionId: params.sessionId, chunk });
      }
      return { stopReason: acpStopReason(reason, session.abort.signal.aborted) };
    } finally {
      session.turnMessages.close();
      sessions.delete(params.sessionId);
    }
  });
  rpc.on('session/cancel', raw => {
    const { sessionId } = rpc.parse(cancelNotificationSchema, raw);
    const session = sessions.get(sessionId);
    session?.abort.abort();
    if (session && !session.active) sessions.delete(sessionId);
  });
  // A text for a session that already ended has nowhere to go, as a late cancel does.
  rpc.on('_archon/turn_message', raw => {
    const { sessionId, text, messageId } = rpc.parse(turnMessageNotificationSchema, raw);
    const settled = sessions.get(sessionId)?.turnMessages.push(text);
    if (messageId === undefined) return;
    void settled?.then(async result => {
      // The host settles what its turn leaves unconfirmed.
      if (result.outcome === 'unconfirmed') return;
      // A failed write means the connection is gone, which ends the turn by itself.
      await rpc
        .notify('_archon/turn_message_outcome', { sessionId, messageId, ...result })
        .catch(() => undefined);
    });
  });
  rpc.handle('_archon/check_credential', async raw => {
    requireInitialized();
    const request = checkCredentialParamsSchema.parse(raw);
    return options.create(log).checkCredential({
      ...request,
      env: request.execContext?.kind === 'container' ? (request.env ?? {}) : env,
      signal: connectionAbort.signal,
    });
  });
  rpc.handle('_archon/resolve_credential_model', async raw => {
    requireInitialized();
    const request = resolveCredentialModelRequestSchema.parse(raw);
    const model = await options.create(log).resolveCredentialModel?.(request);
    return model === undefined ? {} : { model };
  });
  rpc.handle('_archon/diagnose', async raw => {
    requireInitialized();
    const request = diagnoseRequestSchema.parse(raw);
    const provider = options.create(log);
    if (!provider.diagnose)
      throw new PluginRemoteError(-32601, 'Provider does not support diagnose');
    return providerDiagnosticsSchema.parse(
      await provider.diagnose({ ...request, signal: connectionAbort.signal })
    );
  });
  rpc.handle('_archon/list_models', async raw => {
    requireInitialized();
    const request = listModelsRequestSchema.parse(raw);
    // The host started this process with the scope's env, user credentials included.
    return providerModelCatalogSchema.parse(
      await options.create(log).listModels({ ...request, env, signal: connectionAbort.signal })
    );
  });
  try {
    await rpc.done;
  } finally {
    connectionAbort.abort();
    for (const session of sessions.values()) session.abort.abort();
    await rpc.drain();
    await rpc.close();
  }
}
