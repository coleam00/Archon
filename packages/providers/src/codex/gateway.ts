import { createHash } from 'node:crypto';
import type { CodexConfig } from './turn-params';
import type { JsonValue } from './protocol/serde_json/JsonValue';
import { GATEWAY_CREDENTIAL_ENV, parseGatewayConfig } from '../shared/gateway';
import { CODEX_CREDENTIAL_ENV } from './credential-env';

export function codexGatewayConfig(
  config: Record<string, unknown>,
  env: Record<string, string>
): CodexConfig {
  const gateway = parseGatewayConfig(config, 'openai-gateway');
  if (!gateway) return {};
  delete env[CODEX_CREDENTIAL_ENV.apiKey];
  delete env[CODEX_CREDENTIAL_ENV.chatgptAccessToken];
  delete env[CODEX_CREDENTIAL_ENV.chatgptAccountId];
  delete env.OPENAI_API_KEY;
  // Codex persists the provider id with the thread and requires it again before resume/fork.
  const headers = Object.fromEntries(
    Object.entries(gateway.headers ?? {}).sort(([left], [right]) =>
      left < right ? -1 : left > right ? 1 : 0
    )
  );
  const id = `archon_gateway_${createHash('sha256')
    .update(JSON.stringify([gateway.baseUrl, gateway.credential, headers]))
    .digest('hex')}`;
  return {
    model_provider: id,
    [`model_providers.${id}`]: {
      name: 'Archon gateway',
      base_url: gateway.baseUrl,
      wire_api: 'responses',
      requires_openai_auth: false,
      env_key: GATEWAY_CREDENTIAL_ENV[gateway.credential],
      http_headers: headers,
    },
  };
}

function tomlValue(value: JsonValue): string {
  if (value !== null && typeof value === 'object' && !Array.isArray(value)) {
    return `{${Object.entries(value)
      .flatMap(([name, nested]) =>
        nested === undefined ? [] : [`${JSON.stringify(name)}=${tomlValue(nested)}`]
      )
      .join(',')}}`;
  }
  return JSON.stringify(value);
}

export function codexGatewayArgs(config: CodexConfig): string[] {
  return Object.entries(config).flatMap(([name, value]) => ['-c', `${name}=${tomlValue(value)}`]);
}
