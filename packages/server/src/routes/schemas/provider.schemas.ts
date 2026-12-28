/**
 * Zod schemas for provider API endpoints.
 */
import { z } from '@hono/zod-openapi';
import { EFFORT_LADDER } from '@archon/provider-contract';
import {
  credentialStatusSchema,
  modelCatalogScopeSchema,
  providerCapabilitiesSchema,
  providerModelCatalogSchema,
  providerModelSchema,
} from '@archon/provider-contract';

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

/** Query for GET /api/providers/{id}/models: the Settings scope whose connection lists. */
export const providerModelsQuerySchema = z.object({
  scope: z.enum(modelCatalogScopeSchema.options).openapi('ModelCatalogScope'),
  /** Ask the provider again instead of answering from the shared listing cache. */
  fresh: z.enum(['true', 'false']).optional(),
});

/**
 * `effortLevels` is API-only, not part of the contract's plugin wire shape: the server fills
 * it from the contract's `offeredEffortLevels`, so the web never restates the rule.
 */
const providerModelResponseSchema = z
  .object({ ...providerModelSchema.shape, effortLevels: z.array(z.enum(EFFORT_LADDER)).optional() })
  .openapi('ProviderModel');

/**
 * Response for GET /api/providers/{id}/models: the provider's answer for the scope.
 * Rebuilt from the contract's shapes for the same `.openapi` reason as `capabilities`.
 */
export const providerModelCatalogResponseSchema = z
  .discriminatedUnion(
    'state',
    providerModelCatalogSchema.options.map(option =>
      option.shape.state.value === 'models'
        ? z.object({ ...option.shape, models: z.array(providerModelResponseSchema) })
        : z.object(option.shape)
    ) as [...typeof providerModelCatalogSchema.options]
  )
  .openapi('ProviderModelCatalog');
