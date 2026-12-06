import { exec, execFile, spawn, type ExecFileException } from 'node:child_process';
import { z } from 'zod';
import { query, type ModelInfo } from '@anthropic-ai/claude-agent-sdk';
import {
  collectCredentialValues,
  redactCredentialValues,
} from '@archon/paths/credential-redaction';
import type {
  CredentialStatus,
  ProviderModelList,
  ProviderModelListRequest,
} from '@archon/provider-contract';
import {
  buildProviderSubprocessEnv,
  type ProviderCredentialInput,
  type ProviderCredentialKey,
} from '@archon/provider-contract';
import { createLogger } from '@archon/paths';
import type { IAgentProvider, SendQueryOptions } from '../types';
import { resolveClaudeBinaryPath } from './binary-resolver';
import { hostBinaryPath } from '../shared/binary-resolution';
import { parseClaudeConfig, resolveSettingSources } from './config';
import { buildContainerSpawn, buildDockerExecPrefix } from './container-spawn';

let cachedLog: ReturnType<typeof createLogger> | undefined;
function getLog(): ReturnType<typeof createLogger> {
  return (cachedLog ??= createLogger('provider.claude'));
}

export function deliveredClaudeCredential(
  options: SendQueryOptions | undefined
): string | undefined {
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
  } else if (env.CLAUDE_API_KEY && !env.ANTHROPIC_API_KEY && !env.CLAUDE_CODE_OAUTH_TOKEN) {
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

type CredentialRequest = Parameters<IAgentProvider['checkCredential']>[0];
type ControlRequest = Pick<
  ProviderModelListRequest,
  'signal' | 'cwd' | 'assistantConfig' | 'env' | 'userCredentialEnvKeys'
> &
  Pick<CredentialRequest, 'execContext' | 'settingSources'>;
type ControlSession = ReturnType<typeof query>;
type NativeCredentialRead = Exclude<CredentialStatus, { state: 'check_failed' }>;

const nativeHelperSettingsSchema = z.object({
  response: z.object({
    effective: z.object({
      apiKeyHelper: z.string().min(1),
      env: z.record(z.string(), z.string()).optional(),
    }),
  }),
});

async function checkNativeKeyHelper(
  session: ControlSession,
  request: Pick<ControlRequest, 'signal' | 'cwd' | 'execContext'>,
  subprocessEnv: NodeJS.ProcessEnv
): Promise<NativeCredentialRead> {
  // accountInfo reports a configured helper even when it fails. Read the native
  // get_settings control response so policy and subprocess env use the same cascade;
  // the host-side resolveSettings API cannot accept the subprocess environment.
  if (!('request' in session) || typeof session.request !== 'function')
    throw new Error('Claude SDK cannot inspect the native apiKeyHelper settings');
  const settings = nativeHelperSettingsSchema.parse(
    await session.request({ subtype: 'get_settings' })
  ).response.effective;
  request.signal.throwIfAborted();
  const env = { ...subprocessEnv, ...settings.env };
  if (env.ANTHROPIC_API_KEY || env.CLAUDE_API_KEY || env.ANTHROPIC_AUTH_TOKEN)
    return { state: 'usable', source: 'native' };
  return await new Promise<NativeCredentialRead>((resolve, reject) => {
    const onResult = (error: ExecFileException | null, stdout: string): void => {
      if (request.signal.aborted) {
        reject(request.signal.reason);
      } else if (error) {
        resolve({
          state: 'unusable',
          source: 'native',
          evidence: `apiKeyHelper failed (${error.code ?? error.name})`,
        });
      } else if (!stdout.trim()) {
        resolve({
          state: 'unusable',
          source: 'native',
          evidence: 'apiKeyHelper returned no credential',
        });
      } else {
        resolve({ state: 'usable', source: 'native' });
      }
    };
    if (request.execContext?.kind === 'container') {
      // The runner image can supply a key the forwarded env never saw; Claude in the
      // runner uses it, so the helper matters only when the runner has none.
      execFile(
        'docker',
        [
          ...buildDockerExecPrefix(request.execContext, request.cwd, env),
          'sh',
          '-c',
          'if [ -n "$ANTHROPIC_API_KEY$ANTHROPIC_AUTH_TOKEN" ]; then echo runner-env; else exec sh -c "$1"; fi',
          'check-credential',
          settings.apiKeyHelper,
        ],
        { signal: request.signal, windowsHide: true },
        onResult
      );
    } else {
      exec(
        settings.apiKeyHelper,
        { cwd: request.cwd, env, signal: request.signal, windowsHide: true },
        onResult
      );
    }
  });
}

async function withClaudeControlSession<T>(
  request: ControlRequest,
  requestEnv: NodeJS.ProcessEnv,
  read: (session: ControlSession, subprocessEnv: () => NodeJS.ProcessEnv | undefined) => Promise<T>,
  discovery = false
): Promise<T> {
  request.signal.throwIfAborted();
  const config = parseClaudeConfig(request.assistantConfig ?? {});
  const controller = new AbortController();
  const { promise: aborted, reject } = Promise.withResolvers<never>();
  const abort = (): void => {
    reject(request.signal.reason);
    controller.abort();
  };
  request.signal.addEventListener('abort', abort, { once: true });
  const input = Promise.withResolvers<void>();
  let session: ControlSession | undefined;
  let subprocessEnv: NodeJS.ProcessEnv | undefined;
  try {
    const inContainer = request.execContext?.kind === 'container';
    const cliPath = inContainer
      ? 'claude'
      : await Promise.race([aborted, resolveClaudeBinaryPath(config.claudeBinaryPath)]);
    // Keep input open for control requests without sending a model prompt.
    session = query({
      prompt: (async function* () {
        await input.promise;
      })(),
      options: {
        env: requestEnv,
        pathToClaudeCodeExecutable: !inContainer && cliPath ? hostBinaryPath(cliPath) : cliPath,
        spawnClaudeCodeProcess: options => {
          // Capture the SDK's final environment rather than duplicating its transforms.
          subprocessEnv = options.env;
          if (request.execContext?.kind === 'container')
            return buildContainerSpawn(request.execContext)(options);
          const child = spawn(options.command, options.args, {
            cwd: options.cwd,
            env: options.env,
            signal: options.signal,
            windowsHide: true,
            stdio: ['pipe', 'pipe', 'pipe'],
          });
          child.stderr.resume();
          return child;
        },
        cwd: request.cwd,
        settingSources: [...resolveSettingSources(request.settingSources, config)],
        abortController: controller,
        tools: [],
        mcpServers: {},
        strictMcpConfig: true,
        plugins: [],
        ...(discovery
          ? {
              persistSession: false,
              settings: {
                disableAllHooks: true,
                ...(deliveredClaudeCredential(request) ? { apiKeyHelper: '' } : {}),
              },
            }
          : {}),
      },
    });
    return await Promise.race([aborted, read(session, () => subprocessEnv)]);
  } finally {
    input.resolve();
    session?.close();
    controller.abort();
    request.signal.removeEventListener('abort', abort);
  }
}

async function readClaudeCredential(
  session: ControlSession,
  request: ControlRequest,
  getEnv: () => NodeJS.ProcessEnv | undefined
): Promise<NativeCredentialRead> {
  const account = await session.accountInfo();
  request.signal.throwIfAborted();
  // Cloud backends resolve credentials outside Claude's first-party account store.
  if (account.apiProvider && account.apiProvider !== 'firstParty')
    return { state: 'not_checked', source: 'native' };
  if (account.apiKeySource === 'apiKeyHelper' || account.tokenSource === 'apiKeyHelper') {
    const env = getEnv();
    if (!env) throw new Error('Claude SDK did not expose its subprocess environment');
    return checkNativeKeyHelper(session, request, env);
  }
  const sources = [account.tokenSource, account.apiKeySource].filter(Boolean);
  // A claude.ai subscription login reports the account but no credential source. A
  // reported source decides; without one, the account identity does.
  const hasCredential =
    sources.length > 0
      ? sources.some(source => source !== 'none')
      : Boolean(account.email || account.subscriptionType);
  return { state: hasCredential ? 'usable' : 'not_connected', source: 'native' };
}

/** Check Claude's native login through its SDK account info without a model request. */
export async function checkClaudeNativeAuth(
  request: CredentialRequest,
  requestEnv: NodeJS.ProcessEnv
): Promise<CredentialStatus> {
  try {
    return await withClaudeControlSession(request, requestEnv, (session, getEnv) =>
      readClaudeCredential(session, request, getEnv)
    );
  } catch (error) {
    request.signal.throwIfAborted();
    return {
      state: 'check_failed',
      source: 'native',
      evidence:
        redactCredentialValues(
          error instanceof Error ? error.message : String(error),
          collectCredentialValues({ ...process.env, ...request.env })
        ) || 'Claude account check failed',
    };
  }
}

function claudeModelInfo(model: ModelInfo): ProviderModelList['models'][number] {
  const effortLevels =
    model.supportedEffortLevels ?? (model.supportsEffort === false ? [] : undefined);
  return {
    id: model.value,
    label: model.displayName,
    ...(effortLevels === undefined ? {} : { effortLevels }),
  };
}

export async function listClaudeModels(
  request: ProviderModelListRequest,
  requestEnv: NodeJS.ProcessEnv
): Promise<ProviderModelList> {
  try {
    return await withClaudeControlSession(
      request,
      requestEnv,
      async (session, getEnv) => {
        const credential = await readClaudeCredential(session, request, getEnv);
        request.signal.throwIfAborted();
        if (credential.state === 'unusable') throw new Error(credential.evidence);
        if (credential.state === 'not_connected') {
          return { status: 'not_connected', source: 'runtime', models: [] };
        }
        return {
          source: 'runtime',
          models: (await session.supportedModels()).map(claudeModelInfo),
        };
      },
      true
    );
  } catch (error) {
    request.signal.throwIfAborted();
    throw new Error(
      redactCredentialValues(
        error instanceof Error ? error.message : String(error),
        collectCredentialValues(requestEnv, request.protectedEnvKeys)
      )
    );
  }
}
