import { type OpenAPIHono, createRoute } from '@hono/zod-openapi';
import { loadConfig } from '@archon/core';
import { getAgentProvider } from '@archon/core/services/provider-admission';
import type { CredentialStatus } from '@archon/provider-contract';
import { getProviderInfoList, getRegisteredProviders } from '@archon/providers';
import { apiError, getLog, openApiRouteRegistrar } from './api-route-kit';
import { errorSchema } from './schemas/common.schemas';
import {
  providerListResponseSchema,
  piModelListResponseSchema,
  providerIdParamsSchema,
  credentialCheckResponseSchema,
} from './schemas/provider.schemas';

const getPiModelsRoute = createRoute({
  method: 'get',
  path: '/api/providers/pi/models',
  tags: ['System'],
  summary: "List Pi's model catalog (cost/reasoning metadata for the tier picker)",
  description:
    'Best-effort hint surface: returns `{ models: [] }` when the Pi catalog ' +
    'cannot be loaded, never an error — tier/alias saves must not depend on it.',
  responses: {
    200: {
      content: { 'application/json': { schema: piModelListResponseSchema } },
      description: 'Pi model catalog (metadata only)',
    },
  },
});

const getProvidersRoute = createRoute({
  method: 'get',
  path: '/api/providers',
  tags: ['System'],
  summary: 'List registered AI providers',
  responses: {
    200: {
      content: { 'application/json': { schema: providerListResponseSchema } },
      description: 'List of registered providers',
    },
  },
});

const checkCredentialRoute = createRoute({
  method: 'post',
  path: '/api/providers/{id}/credential-check',
  tags: ['System'],
  summary: "Check an agent's own login on this machine",
  description:
    "Runs the provider's native credential check (its CLI login, auth file or environment), " +
    'which can start the provider process. GET /api/auth/providers never runs it, and reports ' +
    'an agent with no credential Archon can see as `not_checked`.',
  request: { params: providerIdParamsSchema },
  responses: {
    200: {
      content: { 'application/json': { schema: credentialCheckResponseSchema } },
      description: "The provider's answer; never a credential value",
    },
    404: {
      content: { 'application/json': { schema: errorSchema } },
      description: 'No registered provider has this id',
    },
  },
});

export function registerProviderRoutes(app: OpenAPIHono): void {
  const registerOpenApiRoute = openApiRouteRegistrar(app);

  // GET /api/providers - List registered AI providers
  registerOpenApiRoute(getProvidersRoute, c => {
    return c.json({ providers: getProviderInfoList() });
  });

  // GET /api/providers/pi/models - Pi model catalog (best-effort hint; [] on failure)
  registerOpenApiRoute(getPiModelsRoute, async c => {
    try {
      const catalog = await getAgentProvider('pi').listModels?.({
        signal: AbortSignal.any([c.req.raw.signal, AbortSignal.timeout(10_000)]),
      });
      const models = (catalog?.models ?? []).flatMap(model =>
        model.details
          ? [
              {
                ref: model.id,
                provider: model.details.provider,
                id: model.details.modelId,
                name: model.label ?? model.id,
                reasoning: model.details.reasoning,
                cost: model.details.cost,
                contextWindow: model.details.contextWindow,
              },
            ]
          : []
      );
      return c.json({ models });
    } catch (error) {
      // Model hints are best-effort; failure must not block the settings page.
      getLog().warn({ err: error }, 'providers.pi_models_list_failed');
      return c.json({ models: [] });
    }
  });

  // POST /api/providers/:id/credential-check - the provider's own login check
  registerOpenApiRoute(checkCredentialRoute, async c => {
    const id = c.req.param('id') ?? '';
    if (!getRegisteredProviders().some(reg => reg.id === id)) {
      return apiError(c, 404, `Unknown provider: ${id}`);
    }
    const signal = AbortSignal.any([c.req.raw.signal, AbortSignal.timeout(20_000)]);
    try {
      const assistantConfig = (await loadConfig(undefined, { readOnly: true })).assistants[id];
      const model = assistantConfig?.model;
      const status: CredentialStatus = await getAgentProvider(id).checkCredential({
        assistantConfig,
        ...(typeof model === 'string' ? { model } : {}),
        env: Object.fromEntries(
          Object.entries(process.env).filter(
            (entry): entry is [string, string] => entry[1] !== undefined
          )
        ),
        signal,
      });
      return c.json(status, 200);
    } catch (err) {
      // The provider's error is not guaranteed redacted: it can carry a credential from
      // the env the check received, so neither the log nor the response repeats it.
      getLog().warn(
        {
          provider: id,
          aborted: signal.aborted,
          errorName: err instanceof Error ? err.name : typeof err,
        },
        'providers.credential_check_failed'
      );
      return c.json(
        {
          state: 'check_failed' as const,
          source: 'native' as const,
          evidence: signal.aborted
            ? 'the native credential check did not answer in time'
            : 'the native credential check failed unexpectedly',
        },
        200
      );
    }
  });
}
