import { z } from 'zod';
import {
  snapshotConfigSchema,
  type CredentialSpec,
  type CredentialStatus,
} from '@archon/provider-contract';
import { ClassifiedProviderError } from './failure';
import { parseConfigLenient, parseConfigSchema } from './run-config';

export const GATEWAY_CREDENTIAL_ENV = {
  'anthropic-gateway': 'ARCHON_ANTHROPIC_GATEWAY_API_KEY',
  'openai-gateway': 'ARCHON_OPENAI_GATEWAY_API_KEY',
} as const;

export type GatewayCredential = keyof typeof GATEWAY_CREDENTIAL_ENV;

const baseUrlSchema = z
  .string()
  .regex(
    /^(?:https:\/\/[^/?#@\s\\]+(?:\/[^?#\s\\]*)?|http:\/\/(?:localhost|127(?:\.\d{1,3}){3}|\[::1\])(?::\d+)?(?:\/[^?#\s\\]*)?)$/,
    {
      error:
        'expected an HTTPS base URL without userinfo, query, fragment, or whitespace; plain HTTP is allowed only for loopback hosts',
    }
  )
  .url();
const authHeaderNames = [
  'authorization',
  'proxy-authorization',
  'cookie',
  'set-cookie',
  'api-key',
  'x-api-key',
  'chatgpt-account-id',
];
const authHeaderPattern = authHeaderNames
  .join('|')
  .replace(/[a-z]/g, letter => `[${letter}${letter.toUpperCase()}]`);
const secretHeaderPattern = '(?:auth|token|key|secret|password|credential)s?'.replace(
  /[a-z]/g,
  letter => `[${letter}${letter.toUpperCase()}]`
);
const headerNameSchema = z
  .string()
  .regex(
    new RegExp(
      `^(?!(?:${authHeaderPattern})$)(?!.*(?:^|[-_])${secretHeaderPattern}(?:[-_]|$))[!#$%&'*+.^_\x60|~0-9A-Za-z-]+$`
    ),
    { error: 'expected a non-secret HTTP header name; authentication belongs in the credential' }
  );
const headersSchema = z.record(
  headerNameSchema,
  z.string().regex(/^[\t\x20-\x7e\x80-\xff]*$/, {
    error: 'expected an HTTP header value without CRLF or control characters',
  })
);

function routeSchema<Credential extends GatewayCredential>(credential: Credential) {
  return z.strictObject({
    baseUrl: baseUrlSchema,
    headers: headersSchema.optional(),
    credential: z.literal(credential),
  });
}

export function parseGatewayConfig<Credential extends GatewayCredential>(
  raw: Record<string, unknown>,
  credential: Credential
) {
  const schema = routeSchema(credential);
  const route = Object.fromEntries(
    Object.entries(raw).filter(([key]) => Object.hasOwn(schema.shape, key))
  );
  return Object.keys(route).length === 0 ? undefined : parseConfigSchema(schema, route);
}

export function gatewayConfigSchemas<
  Portable extends Record<string, z.ZodType>,
  Local extends Record<string, z.ZodType>,
  Credential extends GatewayCredential,
>(portable: Portable, local: Local, credential: Credential) {
  const route = routeSchema(credential);
  const nativeFields = {
    ...portable,
    baseUrl: z.never().optional(),
    headers: z.never().optional(),
    credential: z.never().optional(),
  };
  const gatewayFields = { ...portable, ...route.shape };
  const install = z.union([
    z.strictObject({ ...nativeFields, ...local }),
    z.strictObject({ ...gatewayFields, ...local }),
  ]);
  const native = z.strictObject({ ...portable, ...local });
  return {
    install,
    run: install,
    snapshot: z.union([
      snapshotConfigSchema(nativeFields, local),
      snapshotConfigSchema(gatewayFields, local),
    ]),
    runtime(raw: Record<string, unknown>, provider: string) {
      const gateway = parseGatewayConfig(raw, credential);
      const defaults = Object.fromEntries(
        Object.entries(raw).filter(([key]) => !Object.hasOwn(route.shape, key))
      );
      return parseConfigSchema(install, {
        ...parseConfigLenient(native, defaults, provider),
        ...gateway,
      });
    },
  };
}

export function gatewayCredentialCatalog(native: CredentialSpec, credential: GatewayCredential) {
  return {
    kind: 'static' as const,
    defaultVendor: native.vendor,
    specs: [
      native,
      {
        vendor: credential,
        displayName: `${native.displayName} gateway`,
        kinds: ['api_key'],
      } satisfies CredentialSpec,
    ],
    vendorFor(_model: string | undefined, config?: Record<string, unknown>): string {
      return parseGatewayConfig(config ?? {}, credential)?.credential ?? native.vendor;
    },
  };
}

export function isGatewayCredential(vendor: string | undefined): vendor is GatewayCredential {
  return vendor !== undefined && Object.hasOwn(GATEWAY_CREDENTIAL_ENV, vendor);
}

const apiKeySchema = z.string().regex(/^[\x21-\x7e]+$/);

export function gatewayCredentialStatus(
  credential: GatewayCredential,
  env: Readonly<Record<string, string | undefined>>
): CredentialStatus {
  const key = env[GATEWAY_CREDENTIAL_ENV[credential]];
  if (!key) return { state: 'not_connected', source: 'native' };
  return apiKeySchema.safeParse(key).success
    ? { state: 'usable', source: 'native' }
    : {
        state: 'unusable',
        source: 'native',
        evidence: `The selected ${credential} API key is invalid.`,
      };
}

export function requireGatewayApiKey(
  credential: GatewayCredential,
  env: Readonly<Record<string, string | undefined>>
): string {
  const status = gatewayCredentialStatus(credential, env);
  if (status.state !== 'usable') {
    throw new ClassifiedProviderError(
      'auth',
      `The selected ${credential} requires a valid API key; connect it with archon ai key set ${credential}, or set ${GATEWAY_CREDENTIAL_ENV[credential]}. Native subscription credentials are not used.`
    );
  }
  return apiKeySchema.parse(env[GATEWAY_CREDENTIAL_ENV[credential]]);
}
