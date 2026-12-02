import { type OpenAPIHono, createRoute } from '@hono/zod-openapi';
import { ProviderDiagnosticError } from '@archon/provider-contract';
import { PluginRemoteError } from '@archon/provider-contract/plugin';
import { getAgentProvider } from '@archon/core/services/provider-admission';
import { discoverProviderModelCatalog } from '@archon/core/services/provider-model-catalog';
import { getProviderInfoList, isRegisteredProvider } from '@archon/providers';
import { requireWebUser } from './api-request-auth';
import {
  apiError,
  getLog,
  getValidatedQuery,
  jsonError,
  openApiRouteRegistrar,
} from './api-route-kit';
import {
  providerListResponseSchema,
  piModelListResponseSchema,
  providerCatalogParamsSchema,
  providerCatalogQuerySchema,
  providerModelCatalogResponseSchema,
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

const getProviderModelCatalogRoute = createRoute({
  method: 'get',
  path: '/api/providers/{providerId}/model-catalog',
  tags: ['System'],
  summary: 'Discover models in the selected settings credential scope',
  request: { params: providerCatalogParamsSchema, query: providerCatalogQuerySchema },
  responses: {
    200: {
      content: { 'application/json': { schema: providerModelCatalogResponseSchema } },
      description: 'Catalog metadata or a discovery status',
    },
    400: jsonError('Invalid request'),
    401: jsonError('Web identity required for personal discovery'),
    404: jsonError('Provider not registered'),
    503: jsonError('Identity could not be verified'),
  },
});

function modelCatalogFailureEvidence(
  error: unknown
): { diagnosticCode: ProviderDiagnosticError['diagnosticCode'] } | { rpcCode: number } | undefined {
  // Vendor error messages, stacks and RPC data can carry credentials.
  if (error instanceof ProviderDiagnosticError) return { diagnosticCode: error.diagnosticCode };
  if (error instanceof PluginRemoteError) return { rpcCode: error.code };
  return undefined;
}

export function registerProviderRoutes(app: OpenAPIHono): void {
  const registerOpenApiRoute = openApiRouteRegistrar(app);

  // GET /api/providers - List registered AI providers
  registerOpenApiRoute(getProvidersRoute, c => {
    return c.json({ providers: getProviderInfoList() });
  });

  registerOpenApiRoute(getProviderModelCatalogRoute, async c => {
    c.header('Cache-Control', 'private, no-store');
    const providerId = c.req.param('providerId');
    if (!providerId || !isRegisteredProvider(providerId))
      return apiError(c, 404, 'Provider not registered');
    const { scope } = getValidatedQuery(c, providerCatalogQuerySchema);
    const identity = scope === 'user' ? await requireWebUser(c) : undefined;
    if (identity && 'error' in identity) return identity.error;

    const deadline = AbortSignal.timeout(30_000);
    const signal = AbortSignal.any([c.req.raw.signal, deadline]);
    // A shared credential refresh or plugin shutdown may outlive this request.
    const { promise: cancelled, reject } = Promise.withResolvers<never>();
    const abort = (): void => reject(signal.reason);
    signal.addEventListener('abort', abort, { once: true });
    try {
      signal.throwIfAborted();
      const result = await Promise.race([
        discoverProviderModelCatalog(
          providerId,
          identity ? { scope: 'user', userId: identity.userId } : { scope: 'install' },
          signal
        ),
        cancelled,
      ]);
      return c.json(result, 200);
    } catch (error) {
      const reason = deadline.aborted ? 'timeout' : 'query_failed';
      if (!c.req.raw.signal.aborted) {
        getLog().warn(
          { providerId, scope, reason, ...modelCatalogFailureEvidence(error) },
          'providers.model_catalog_failed'
        );
      }
      return c.json({ status: 'unavailable' as const, reason }, 200);
    } finally {
      signal.removeEventListener('abort', abort);
    }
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
}
