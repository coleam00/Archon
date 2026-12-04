import { z } from 'zod';
import type { ProviderModelList, ProviderModelListRequest } from '@archon/provider-contract';
import {
  collectCredentialValues,
  redactCredentialValues,
} from '@archon/paths/credential-redaction';
import { CODEX_EFFORTS } from './config';
import {
  AppServerConnection,
  ConnectionClosedError,
  JsonRpcError,
  type Spawner,
  type ProcessGroupOwner,
} from './app-server';
import {
  accountResponseSchema,
  codexInitializeParams,
  codexLaunch,
  codexLogin,
  codexLoginArgs,
  type CodexLogin,
} from './login';
import { CODEX_CREDENTIAL_ENV } from './credential-env';
import type { ModelListResponse } from './protocol/v2/ModelListResponse';
import type { Model } from './protocol/v2/Model';

const modelPageSchema = z.object({
  data: z.array(
    z.object({
      model: z.string().min(1),
      displayName: z.string(),
      hidden: z.boolean(),
      supportedReasoningEfforts: z.array(z.object({ reasoningEffort: z.string() })),
    }) satisfies z.ZodType<
      Pick<Model, 'model' | 'displayName' | 'hidden'> & {
        supportedReasoningEfforts: Pick<
          Model['supportedReasoningEfforts'][number],
          'reasoningEffort'
        >[];
      }
    >
  ),
  nextCursor: z.string().nullable(),
}) satisfies z.ZodType<Pick<ModelListResponse, 'nextCursor'>>;

async function listCodexModels(
  connection: AppServerConnection,
  aborted: Promise<never>
): Promise<ProviderModelList> {
  const models = new Map<string, ProviderModelList['models'][number]>();
  const seen = new Set<string>();
  let cursor: string | null = null;
  do {
    const page = modelPageSchema.parse(
      await Promise.race([
        aborted,
        connection.request('model/list', { cursor, includeHidden: false }),
      ])
    );
    for (const model of page.data) {
      if (model.hidden || models.has(model.model)) continue;
      const reportedEfforts = new Set(
        model.supportedReasoningEfforts.map(option => option.reasoningEffort)
      );
      models.set(model.model, {
        id: model.model,
        label: model.displayName,
        effortLevels: CODEX_EFFORTS.filter(effort => reportedEfforts.has(effort)),
      });
    }
    cursor = page.nextCursor;
    if (cursor && seen.has(cursor)) throw new Error('Codex model/list returned a repeated cursor.');
    if (cursor) seen.add(cursor);
  } while (cursor);
  return { source: 'runtime', models: [...models.values()] };
}

async function readCodexModelCatalog(
  connection: AppServerConnection,
  aborted: Promise<never>,
  login: CodexLogin | undefined,
  delivered: boolean,
  cwd: string | undefined
): Promise<ProviderModelList> {
  await Promise.race([
    aborted,
    connection.request('initialize', codexInitializeParams(login?.type === 'chatgptAuthTokens')),
  ]);
  connection.notify('initialized');
  if (delivered) {
    // Unlike thread/start, model/list cannot replace a configured provider's auth fields.
    // A personal lookup must never use the shared credential of a native custom provider.
    const { config } = z
      .object({
        config: z.object({
          model_provider: z.string().nullish(),
          model_providers: z.record(z.string(), z.unknown()).nullish(),
        }),
      })
      .parse(await Promise.race([aborted, connection.request('config/read', { cwd })]));
    const provider = config.model_provider ?? 'openai';
    if (provider !== 'openai' || config.model_providers?.[provider]) {
      throw new Error('Personal Codex model discovery requires the native OpenAI provider.');
    }
  }
  if (login) {
    const response = z
      .object({ type: z.string() })
      .parse(await Promise.race([aborted, connection.request('account/login/start', login)]));
    if (response.type !== login.type) throw new Error('Codex did not accept the supplied login.');
  } else {
    const account = accountResponseSchema.parse(
      await Promise.race([aborted, connection.request('account/read', { refreshToken: false })])
    );
    if (account.account === null && account.requiresOpenaiAuth) {
      return { status: 'not_connected', source: 'runtime', models: [] };
    }
  }
  return listCodexModels(connection, aborted);
}

export async function discoverCodexModels(
  request: ProviderModelListRequest,
  spawner: Spawner | undefined,
  shutdownGraceMs: number,
  processGroupOwner: ProcessGroupOwner
): Promise<ProviderModelList> {
  const { signal } = request;
  signal.throwIfAborted();
  const { env, resolveBinary } = codexLaunch(
    request.assistantConfig,
    request.env,
    request.userCredentialEnvKeys
  );
  const login = codexLogin(env);
  const delivered = Object.values(CODEX_CREDENTIAL_ENV).some(
    key => request.userCredentialEnvKeys?.includes(key) && request.env?.[key]
  );
  const { promise: aborted, reject } = Promise.withResolvers<never>();
  const onAbort = (): void => reject(signal.reason);
  signal.addEventListener('abort', onAbort, { once: true });
  try {
    const binary = await Promise.race([aborted, resolveBinary()]);
    const connection = AppServerConnection.start(binary, codexLoginArgs(login), env, spawner, {
      cwd: request.cwd,
      protectedEnvKeys: request.protectedEnvKeys,
      processGroupOwner,
    });
    try {
      const catalog = await readCodexModelCatalog(
        connection,
        aborted,
        login,
        delivered,
        request.cwd
      );
      const end = await Promise.race([aborted, connection.shutdown()]);
      if (end.kind !== 'exited' || end.code !== 0 || end.signal !== null) {
        throw connection.closedError(end);
      }
      return catalog;
    } catch (error) {
      // A deadline can also arrive while waiting for a successful read's graceful exit.
      await Promise.race([aborted, connection.shutdown(shutdownGraceMs)]);
      throw error;
    }
  } catch (error) {
    signal.throwIfAborted();
    // A normal process exit has a structured message and already keeps redacted stderr separately.
    if (error instanceof ConnectionClosedError && error.end.kind === 'exited') throw error;
    const secrets = collectCredentialValues(env, request.protectedEnvKeys);
    if (error instanceof JsonRpcError) {
      throw new JsonRpcError(
        error.method,
        error.code,
        'Codex model discovery request failed.',
        redactCredentialValues(error.message, secrets)
      );
    }
    throw new Error(
      redactCredentialValues(error instanceof Error ? error.message : String(error), secrets)
    );
  } finally {
    signal.removeEventListener('abort', onAbort);
  }
}
