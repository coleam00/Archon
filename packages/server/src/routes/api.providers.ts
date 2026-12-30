import { type OpenAPIHono, createRoute } from '@hono/zod-openapi';
import { loadConfig } from '@archon/core';
import { getAgentProvider } from '@archon/core/services/provider-admission';
import { installEnv, listProviderModels } from '@archon/core/services/provider-models';
import {
  EFFORT_LADDER,
  offeredEffortLevels,
  type CredentialStatus,
} from '@archon/provider-contract';
import {
  getProviderCapabilities,
  getProviderInfoList,
  getRegisteredProviders,
} from '@archon/providers';
import {
  apiError,
  getLog,
  getValidatedQuery,
  jsonError,
  openApiRouteRegistrar,
} from './api-route-kit';
import { whoMayUse } from './route-access';
import { errorSchema } from './schemas/common.schemas';
import {
  providerListResponseSchema,
  providerIdParamsSchema,
  credentialCheckResponseSchema,
  providerModelCatalogResponseSchema,
  providerModelsQuerySchema,
} from './schemas/provider.schemas';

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
  // No rule of its own: it writes nothing, but can start the provider process.
  ...whoMayUse('anyone'),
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

const listModelsRoute = createRoute({
  method: 'get',
  path: '/api/providers/{id}/models',
  tags: ['System'],
  summary: 'List the models a provider connection offers',
  description:
    "Asks the provider which models the selected scope's connection offers: `install` uses " +
    "the provider's own login and the server env, `user` uses only the install's chosen " +
    'stored credentials. It can start the provider process. The answer is kept for a few ' +
    'minutes and shared with run start; `fresh=true` asks the provider again. A lookup that ' +
    'fails answers `failed` with a reason, never an empty list. For a provider with reasoning ' +
    'control, each model carries `effortLevels`: the levels it may be saved with.',
  request: { params: providerIdParamsSchema, query: providerModelsQuerySchema },
  responses: {
    200: {
      content: { 'application/json': { schema: providerModelCatalogResponseSchema } },
      description: "The provider's answer for the scope; never a credential value",
    },
    404: jsonError('No registered provider has this id'),
  },
});

export function registerProviderRoutes(app: OpenAPIHono): void {
  const registerOpenApiRoute = openApiRouteRegistrar(app);

  // GET /api/providers - List registered AI providers
  registerOpenApiRoute(getProvidersRoute, c => {
    return c.json({ providers: getProviderInfoList() });
  });

  // GET /api/providers/:id/models - the models the scope's connection offers
  registerOpenApiRoute(listModelsRoute, async c => {
    const id = c.req.param('id') ?? '';
    if (!getRegisteredProviders().some(reg => reg.id === id)) {
      return apiError(c, 404, `Unknown provider: ${id}`);
    }
    const { scope, fresh } = getValidatedQuery(c, providerModelsQuerySchema);
    const catalog = await listProviderModels({ providerId: id, scope, fresh: fresh === 'true' });
    if (catalog.state !== 'models' || !getProviderCapabilities(id).effortControl) {
      return c.json(catalog, 200);
    }
    // The levels each model may be saved with, by the contract's rule; the web reads them.
    const models = catalog.models.map(model => ({
      ...model,
      effortLevels: offeredEffortLevels(EFFORT_LADDER, model),
    }));
    return c.json({ ...catalog, models }, 200);
  });

  // POST /api/providers/:id/credential-check - the provider's own login check
  registerOpenApiRoute(checkCredentialRoute, async c => {
    const id = c.req.param('id') ?? '';
    if (!getRegisteredProviders().some(reg => reg.id === id)) {
      return apiError(c, 404, `Unknown provider: ${id}`);
    }
    const signal = AbortSignal.any([c.req.raw.signal, AbortSignal.timeout(20_000)]);
    try {
      const assistantConfig = (await loadConfig()).assistants[id];
      const model = assistantConfig?.model;
      const status: CredentialStatus = await getAgentProvider(id).checkCredential({
        assistantConfig,
        ...(typeof model === 'string' ? { model } : {}),
        env: installEnv(),
        signal,
      });
      return c.json(status, 200);
    } catch {
      // The provider owns everything on the thrown value (message, name, fields), and any
      // of it can carry a credential from the env the check received. Nothing from it is
      // logged or returned: only the registered id and the abort flag, which Archon owns.
      getLog().warn({ provider: id, aborted: signal.aborted }, 'providers.credential_check_failed');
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
