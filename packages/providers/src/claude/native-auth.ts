import { exec, execFile, spawn, type ExecFileException } from 'node:child_process';
import { z } from 'zod';
import { query } from '@anthropic-ai/claude-agent-sdk';
import {
  collectCredentialValues,
  redactCredentialValues,
} from '@archon/paths/credential-redaction';
import {
  type CredentialStatus,
  dockerExecPrefix,
  type ProviderModelCatalog,
} from '@archon/provider-contract';
import type { IAgentProvider } from '../types';
import { resolveClaudeBinaryPath } from './binary-resolver';
import { parseClaudeConfig, resolveSettingSources } from './config';
import { buildContainerSpawn } from './container-spawn';

const nativeHelperSettingsSchema = z.object({
  response: z.object({
    effective: z.object({
      apiKeyHelper: z.string().min(1),
      env: z.record(z.string(), z.string()).optional(),
    }),
  }),
});

/**
 * A claude.ai login, or a token Claude Code was given. It reports an expired or revoked one as
 * it reports a working one: only a model request asks Anthropic.
 */
const UNVERIFIED_LOGIN: CredentialStatus = {
  state: 'not_checked',
  source: 'native',
  evidence:
    'A login is present, but only a model request shows whether Anthropic still accepts it.',
};

async function checkNativeKeyHelper(
  session: ReturnType<typeof query>,
  request: Parameters<IAgentProvider['checkCredential']>[0],
  subprocessEnv: NodeJS.ProcessEnv
): Promise<CredentialStatus> {
  // accountInfo reports a configured helper even when it fails. Read the native
  // get_settings control response so policy and subprocess env use the same cascade;
  // the host-side resolveSettings API cannot accept the subprocess environment.
  if (!('request' in session) || typeof session.request !== 'function')
    throw new Error('Claude SDK cannot inspect the native apiKeyHelper settings');
  const settings = nativeHelperSettingsSchema.parse(
    await session.request({ subtype: 'get_settings' })
  ).response.effective;
  const env = { ...subprocessEnv, ...settings.env };
  // Either wins over the helper. Claude Code may name the token itself as its source instead of
  // the helper; a token gets the same answer both ways.
  if (env.ANTHROPIC_AUTH_TOKEN) return UNVERIFIED_LOGIN;
  if (env.ANTHROPIC_API_KEY || env.CLAUDE_API_KEY) return { state: 'usable', source: 'native' };
  return await new Promise<CredentialStatus>((resolve, reject) => {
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
          ...dockerExecPrefix(request.execContext, { interactive: true, cwd: request.cwd, env }),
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

type ClaudeSession = ReturnType<typeof query>;

/**
 * Run `use` on a Claude Code session that answers control requests and never sends a
 * model prompt. It loads no tools, MCP servers or plugins, so it reads the account and
 * the model list the way a turn's session would see them without any ambient capability.
 * `subprocessEnv` is the env the SDK started Claude Code with, once it has started.
 */
async function withControlSession<T>(
  request: Pick<
    Parameters<IAgentProvider['checkCredential']>[0],
    'assistantConfig' | 'execContext' | 'cwd' | 'settingSources' | 'signal'
  >,
  requestEnv: NodeJS.ProcessEnv,
  use: (session: ClaudeSession, subprocessEnv: () => NodeJS.ProcessEnv | undefined) => Promise<T>
): Promise<T> {
  const config = parseClaudeConfig(request.assistantConfig ?? {});
  const controller = new AbortController();
  const abort = () => controller.abort();
  request.signal.addEventListener('abort', abort, { once: true });
  let session: ClaudeSession | undefined;
  let closeInput: (() => void) | undefined;
  let subprocessEnv: NodeJS.ProcessEnv | undefined;
  try {
    request.signal.throwIfAborted();
    // Keep input open for control requests without sending a model prompt.
    session = query({
      prompt: (async function* () {
        await new Promise<void>(resolve => {
          closeInput = resolve;
        });
      })(),
      options: {
        env: requestEnv,
        pathToClaudeCodeExecutable:
          request.execContext?.kind === 'container'
            ? 'claude'
            : await resolveClaudeBinaryPath(config.claudeBinaryPath),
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
      },
    });
    return await use(session, () => subprocessEnv);
  } finally {
    closeInput?.();
    session?.close();
    controller.abort();
    request.signal.removeEventListener('abort', abort);
  }
}

/**
 * Which credential Claude's account info reports: a cloud backend (Bedrock, Vertex and
 * the like, which resolve credentials outside Claude's first-party account store), an
 * `apiKeyHelper`, an API key, a login (a claude.ai subscription or a token), or none.
 */
function accountCredential(
  account: Awaited<ReturnType<ClaudeSession['accountInfo']>>
): 'cloud' | 'apiKeyHelper' | 'apiKey' | 'login' | 'none' {
  if (account.apiProvider && account.apiProvider !== 'firstParty') return 'cloud';
  if (account.apiKeySource === 'apiKeyHelper' || account.tokenSource === 'apiKeyHelper')
    return 'apiKeyHelper';
  const found = (source: string | undefined): boolean => Boolean(source) && source !== 'none';
  if (found(account.tokenSource)) return 'login';
  if (found(account.apiKeySource)) return 'apiKey';
  // A claude.ai subscription login reports the account but no credential source, while a
  // logged-out CLI reports tokenSource 'none' and no account. A reported source decides;
  // without one, the account identity does.
  const sourceReported = Boolean(account.tokenSource || account.apiKeySource);
  return !sourceReported && (account.email || account.subscriptionType) ? 'login' : 'none';
}

function redactedMessage(error: unknown, env: NodeJS.ProcessEnv): string {
  return redactCredentialValues(
    error instanceof Error ? error.message : String(error),
    collectCredentialValues({ ...process.env, ...env })
  );
}

/**
 * Check Claude's native login through its SDK account info, without a model request.
 */
export async function checkClaudeNativeAuth(
  request: Parameters<IAgentProvider['checkCredential']>[0],
  requestEnv: NodeJS.ProcessEnv
): Promise<CredentialStatus> {
  try {
    return await withControlSession(request, requestEnv, async (session, subprocessEnv) => {
      const account = await session.accountInfo();
      request.signal.throwIfAborted();
      switch (accountCredential(account)) {
        case 'cloud':
          return { state: 'not_checked', source: 'native' };
        case 'apiKeyHelper': {
          const env = subprocessEnv();
          if (!env) throw new Error('Claude SDK did not expose its subprocess environment');
          return await checkNativeKeyHelper(session, request, env);
        }
        case 'apiKey':
          return { state: 'usable', source: 'native' };
        case 'login':
          return UNVERIFIED_LOGIN;
        case 'none':
          return { state: 'not_connected', source: 'native' };
      }
    });
  } catch (error) {
    request.signal.throwIfAborted();
    return {
      state: 'check_failed',
      source: 'native',
      evidence: redactedMessage(error, request.env) || 'Claude account check failed',
    };
  }
}

/**
 * The models Claude Code offers the account `requestEnv` authenticates, from the same
 * control session the login check opens. A cloud backend lists the models it serves.
 */
export async function listClaudeModels(
  request: Parameters<IAgentProvider['listModels']>[0],
  requestEnv: NodeJS.ProcessEnv
): Promise<ProviderModelCatalog> {
  try {
    return await withControlSession(request, requestEnv, async session => {
      if (accountCredential(await session.accountInfo()) === 'none')
        return { state: 'not_connected' };
      const models = await session.supportedModels();
      return {
        state: 'models',
        models: models.map(model => ({
          id: model.value,
          label: model.displayName,
          ...(model.supportedEffortLevels?.length
            ? { reasoningLevels: model.supportedEffortLevels }
            : {}),
        })),
      };
    });
  } catch (error) {
    return {
      state: 'failed',
      reason: redactedMessage(error, requestEnv) || 'Claude model lookup failed',
    };
  }
}
