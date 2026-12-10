/**
 * Zod schemas for provider API endpoints.
 */
import { z } from '@hono/zod-openapi';
import { EFFORT_LADDER } from '@archon/provider-contract';
import { credentialStatusSchema, providerCapabilitiesSchema } from '@archon/provider-contract';

/** A single provider info entry (API-safe projection of ProviderRegistration). */
export const providerInfoSchema = z
  .object({
    id: z.string(),
    displayName: z.string(),
    // Rebuilt from its shape: zod copies `.openapi` onto a schema only when it is created
    // after `@hono/zod-openapi` loads, and the providers load the contract package first.
    capabilities: z.object(providerCapabilitiesSchema.shape).openapi('ProviderCapabilities'),
    builtIn: z.boolean(),
    effortLevels: z.array(z.enum(EFFORT_LADDER)).optional(),
  })
  .openapi('ProviderInfo');

/** Response for GET /api/providers. */
export const providerListResponseSchema = z
  .object({
    providers: z.array(providerInfoSchema),
  })
  .openapi('ProviderListResponse');

/** One Pi catalog model — metadata only (no credentials). */
export const piModelInfoSchema = z
  .object({
    ref: z.string(),
    provider: z.string(),
    id: z.string(),
    name: z.string(),
    reasoning: z.boolean(),
    cost: z.object({ input: z.number(), output: z.number() }),
    contextWindow: z.number(),
  })
  .openapi('PiModelInfo');

/** Response for GET /api/providers/pi/models — `[]` when the catalog can't load. */
export const piModelListResponseSchema = z
  .object({
    models: z.array(piModelInfoSchema),
  })
  .openapi('PiModelListResponse');

/** Path param for the agent-keyed provider routes. */
export const providerIdParamsSchema = z.object({ id: z.string() });

/**
 * Response for POST /api/providers/{id}/credential-check: the provider's own answer.
 * Rebuilt from the contract's shapes for the same `.openapi` reason as `capabilities`.
 */
export const credentialCheckResponseSchema = z
  .discriminatedUnion(
    'state',
    credentialStatusSchema.options.map(option => z.object(option.shape)) as [
      ...typeof credentialStatusSchema.options,
    ]
  )
  .openapi('CredentialStatus');
