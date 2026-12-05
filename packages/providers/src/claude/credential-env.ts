import {
  buildProviderSubprocessEnv,
  type ProviderCredentialInput,
  type ProviderCredentialKey,
} from '@archon/provider-contract';
import { createLogger } from '@archon/paths';
import type { SendQueryOptions } from '../types';
import { parseGatewayConfig, requireGatewayApiKey } from '../shared/gateway';

let cachedLog: ReturnType<typeof createLogger> | undefined;
function getLog(): ReturnType<typeof createLogger> {
  if (!cachedLog) cachedLog = createLogger('provider.claude');
  return cachedLog;
}

export function deliveredClaudeCredential(
  options: SendQueryOptions | undefined
): string | undefined {
  return ['CLAUDE_CODE_OAUTH_TOKEN', 'ANTHROPIC_API_KEY', 'CLAUDE_API_KEY'].find(
    key => options?.userCredentialEnvKeys?.includes(key) && options.env?.[key]
  );
}

const COMPETING_AUTH_KEYS = [
  'ANTHROPIC_API_KEY',
  'CLAUDE_API_KEY',
  'CLAUDE_CODE_OAUTH_TOKEN',
  'ANTHROPIC_AUTH_TOKEN',
  'ANTHROPIC_CUSTOM_HEADERS',
  'CLAUDE_CODE_API_KEY_HELPER_FD',
  'CLAUDE_CODE_OAUTH_TOKEN_FILE_DESCRIPTOR',
] as const satisfies readonly ProviderCredentialKey[];
const CLOUD_SELECTOR_KEYS = [
  'CLAUDE_CODE_USE_BEDROCK',
  'CLAUDE_CODE_USE_VERTEX',
  'CLAUDE_CODE_USE_FOUNDRY',
  'CLAUDE_CODE_USE_MANTLE',
  'CLAUDE_CODE_USE_ANTHROPIC_AWS',
  'CLAUDE_CODE_USE_ANTHROPIC_GOOGLE_CLOUD',
] as const satisfies readonly ProviderCredentialKey[];

function logCredentialInput(env: NodeJS.ProcessEnv, delivered: string | undefined): void {
  const credentialKeys = delivered
    ? [delivered]
    : [...COMPETING_AUTH_KEYS, ...CLOUD_SELECTOR_KEYS].filter(name => env[name]);
  const credentialInput: ProviderCredentialInput = delivered
    ? 'delivered'
    : credentialKeys.length > 0
      ? 'forwarded'
      : 'none';
  getLog().info({ credentialInput, credentialKeys }, 'claude.credential_input');
}

// Native settings env otherwise overrides the request's route and credential.
export function buildRequestSubprocessEnv(
  options: SendQueryOptions | undefined
): NodeJS.ProcessEnv {
  const env = buildProviderSubprocessEnv(options);
  const gateway = parseGatewayConfig(options?.assistantConfig ?? {}, 'anthropic-gateway');
  const delivered = gateway ? 'ANTHROPIC_API_KEY' : deliveredClaudeCredential(options);
  if (delivered) {
    const key = gateway ? requireGatewayApiKey(gateway.credential, env) : options?.env?.[delivered];
    for (const name of COMPETING_AUTH_KEYS) delete env[name];
    env[delivered === 'CLAUDE_API_KEY' ? 'ANTHROPIC_API_KEY' : delivered] = key;
    for (const name of CLOUD_SELECTOR_KEYS) env[name] = '0';
    env.CLAUDE_CODE_PROVIDER_MANAGED_BY_HOST = '1';
  } else if (env.CLAUDE_API_KEY && !env.ANTHROPIC_API_KEY && !env.CLAUDE_CODE_OAUTH_TOKEN) {
    env.ANTHROPIC_API_KEY = env.CLAUDE_API_KEY;
    getLog().debug('claude.api_key_mirrored');
  }
  if (gateway) {
    env.ANTHROPIC_BASE_URL = gateway.baseUrl;
    env.ANTHROPIC_CUSTOM_HEADERS = Object.entries(gateway.headers ?? {})
      .map(([name, value]) => `${name}: ${value}`)
      .join('\n');
  }
  logCredentialInput(env, delivered);
  // Ask for typed startup refusals instead of stderr-only failures the engine cannot classify.
  env.CLAUDE_CODE_STARTUP_FAILURE_RESULTS = '1';
  return env;
}
