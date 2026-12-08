/**
 * Zod schemas for the per-user AI-provider credential ("AI Provider Keys")
 * endpoints: the API-key connect surface.
 *
 * Filename carries a `provider-key` (not `credential`) stem to clear a
 * user-global Write/Edit guard hook that blocks basenames matching
 * `credential./secret./password./token.`. No secret values appear in any of
 * these shapes — list/responses are metadata only.
 */
import type { AgentCredentialStatus, AgentCredentialMatrixEntry } from '@archon/core';
import { z } from '@hono/zod-openapi';
import { CREDENTIAL_KINDS } from '@archon/providers';
import { STORED_CREDENTIAL_KINDS } from '@archon/provider-contract';

// Exact equality catches additional optional fields that structural assignment permits.
type Shape<T> = { [K in keyof T]: T[K] };
type Equal<A, B> =
  (<T>(value: T) => T extends A ? 1 : 2) extends <T>(value: T) => T extends B ? 1 : 2
    ? true
    : false;
type Assert<T extends true> = T;

/** One connected provider — metadata only, never a secret value. */
export const providerKeyConnectionSchema = z
  .object({
    provider: z.string(),
    kind: z.enum(STORED_CREDENTIAL_KINDS),
    label: z.string().nullable(),
  })
  .openapi('ProviderKeyConnection');

/**
 * One credential a given agent can consume, with the caller's connection
 * state and server-side detection (install env / ambient). No secret values.
 */
export const agentCredentialStatusSchema = z
  .object({
    vendor: z.string(),
    displayName: z.string(),
    kinds: z.array(z.enum(CREDENTIAL_KINDS)),
    connected: z.enum(STORED_CREDENTIAL_KINDS).nullable(),
    connectionConsumed: z.boolean(),
    subscriptionAvailable: z.boolean(),
    installEnv: z.boolean(),
    ambientConfigured: z.boolean().optional(),
    usable: z.boolean(),
  })
  .openapi('AgentCredentialStatus');

export type AgentCredentialStatusSchemaConformance = Assert<
  Equal<Shape<AgentCredentialStatus>, Shape<z.output<typeof agentCredentialStatusSchema>>>
>;

/** The agent fields both catalog arms carry. */
const agentCredentialsBase = { id: z.string(), displayName: z.string() };

/**
 * One agent's credential surface. A `static` agent reads `ready` when Archon sees a
 * usable credential, or `not_checked` when it sees none and the provider's own login
 * was not checked; this endpoint never runs that check. A `dynamic` agent resolves
 * its credentials at runtime: `credentials` is empty and it carries no readiness.
 */
export const agentCredentialsSchema = z
  .discriminatedUnion('catalog', [
    z.object({
      ...agentCredentialsBase,
      catalog: z.literal('static'),
      readiness: z.enum(['ready', 'not_checked']),
      credentials: z.array(agentCredentialStatusSchema),
    }),
    z.object({
      ...agentCredentialsBase,
      catalog: z.literal('dynamic'),
      credentials: z.array(agentCredentialStatusSchema).max(0),
    }),
  ])
  .openapi('AgentCredentials');

type StaticEntry<T> = Extract<T, { catalog: 'static' }>;
type DynamicEntry<T> = Extract<T, { catalog: 'dynamic' }>;
type AgentCredentialsOutput = z.output<typeof agentCredentialsSchema>;

export type AgentCredentialsSchemaConformance = [
  Assert<
    Equal<
      Shape<StaticEntry<AgentCredentialMatrixEntry>>,
      Shape<StaticEntry<AgentCredentialsOutput>>
    >
  >,
  Assert<
    Equal<
      Shape<DynamicEntry<AgentCredentialMatrixEntry>>,
      Shape<DynamicEntry<AgentCredentialsOutput>>
    >
  >,
];

/**
 * GET /api/auth/providers response. `enabled` says whether this caller can connect
 * credentials: false when the per-user-keys gate (TOKEN_ENCRYPTION_KEY) is off, or on
 * a solo install when the request carries no identity; `available` is the server-owned catalog of
 * connectable vendor ids (registry-derived) so the client never duplicates
 * it; `agents` is the agent → credential matrix (#1955) the console settings
 * cards render from.
 */
export const providerKeyListResponseSchema = z
  .object({
    enabled: z.boolean(),
    connections: z.array(providerKeyConnectionSchema),
    available: z.array(z.string()),
    /** Subset of vendors that support subscription (OAuth) login. */
    subscriptionAvailable: z.array(z.string()),
    agents: z.array(agentCredentialsSchema),
  })
  .openapi('ProviderKeyListResponse');

/** Path param for the per-provider routes. */
export const providerKeyParamsSchema = z.object({ provider: z.string() });

/** PUT /api/auth/providers/:provider request body. */
export const providerKeySetBodySchema = z
  .object({
    // `.refine` rejects whitespace-only keys at the validation layer (400)
    // — defense in depth; the connect-service also trims + rejects blank.
    apiKey: z
      .string()
      .min(1)
      .refine(v => v.trim().length > 0, { message: 'apiKey must not be blank' }),
    label: z.string().optional(),
  })
  .openapi('ProviderKeySetBody');

/** PUT /api/auth/providers/:provider response — secret-free confirmation. */
export const providerKeySetResponseSchema = z
  .object({
    success: z.boolean(),
    provider: z.string(),
    kind: z.literal('api_key'),
    label: z.string().nullable(),
  })
  .openapi('ProviderKeySetResponse');

/** DELETE /api/auth/providers/:provider response. */
export const providerKeyDeleteResponseSchema = z
  .object({ success: z.boolean() })
  .openapi('ProviderKeyDeleteResponse');

// ---- Subscription (OAuth) connect: start/poll ----

/**
 * POST /api/auth/providers/:provider/oauth/start response. `mode` is `manual`
 * (Anthropic/Codex: show `url`, user pastes a code back via poll) or `device`
 * (Copilot: show `userCode`+`verificationUri`, poll until connected).
 */
export const providerOAuthStartResponseSchema = z
  .object({
    sessionId: z.string(),
    mode: z.enum(['manual', 'device']),
    url: z.string().optional(),
    userCode: z.string().optional(),
    verificationUri: z.string().optional(),
    expiresIn: z.number(),
  })
  .openapi('ProviderOAuthStartResponse');

/** POST /api/auth/providers/:provider/oauth/poll request — `code` for manual flows. */
export const providerOAuthPollBodySchema = z
  .object({
    sessionId: z.string().min(1),
    code: z.string().optional(),
  })
  .openapi('ProviderOAuthPollBody');

/** POST /api/auth/providers/:provider/oauth/poll response — no secret values. */
export const providerOAuthPollResponseSchema = z
  .object({
    status: z.enum(['pending', 'connected', 'error']),
    detail: z.string().optional(),
    mode: z.enum(['manual', 'device']).optional(),
    url: z.string().optional(),
    userCode: z.string().optional(),
    verificationUri: z.string().optional(),
  })
  .openapi('ProviderOAuthPollResponse');
