import { type OpenAPIHono, createRoute } from '@hono/zod-openapi';
import type { Context } from 'hono';
import type { GlobalConfig, TiersPatch } from '@archon/core';
import { getDatabaseType, loadConfig, toSafeConfig } from '@archon/core';
import type { AliasesPatch } from '@archon/core';
import { ConfigParseError, InvalidConfigError, toSafeProjectConfig } from '@archon/core/config';
import * as codebaseDb from '@archon/core/db/codebases';
import { missingProviderMessage } from '@archon/provider-contract';
import { isRegisteredProvider, providerRegistry } from '@archon/providers';
import { TIER_NAMES, aliasNameError } from '@archon/workflows/model-validation';
import { routeWriters } from '../services/route-writers';
import { toCleanEntry, validatePresetEntry } from './api-preset-entry';
import {
  apiError,
  getLog,
  getValidatedBody,
  jsonError,
  openApiRouteRegistrar,
} from './api-route-kit';
import { createAdminRoute } from './route-access';
import {
  updateAssistantConfigBodySchema,
  configResponseSchema,
  projectConfigResponseSchema,
  updateTiersBodySchema,
  updateAliasesBodySchema,
} from './schemas/config.schemas';
import { codebaseIdParamsSchema } from './schemas/codebase.schemas';

const CHANGE_MODEL_SETTINGS = "change the install's model settings";

const getConfigRoute = createRoute({
  method: 'get',
  path: '/api/config',
  tags: ['System'],
  summary: 'Get read-only configuration (safe subset)',
  responses: {
    200: {
      content: {
        'application/json': {
          schema: configResponseSchema,
        },
      },
      description: 'Configuration',
    },
    500: jsonError('Server error'),
  },
});

const getProjectConfigRoute = createRoute({
  method: 'get',
  path: '/api/codebases/{id}/config',
  tags: ['Codebases'],
  summary: "Get a project's merged configuration (safe subset)",
  description:
    "Defaults, ~/.archon/config.yaml and the project's .archon/config.yaml, merged and " +
    'with secrets removed. `envKeys` names the keys of the `env:` block; values are never returned.',
  request: { params: codebaseIdParamsSchema },
  responses: {
    200: {
      content: { 'application/json': { schema: projectConfigResponseSchema } },
      description: "The project's merged configuration",
    },
    404: jsonError('Codebase not found'),
    422: jsonError('The global or project config file is invalid'),
    500: jsonError('Server error'),
  },
});

const patchAssistantConfigRoute = createAdminRoute(CHANGE_MODEL_SETTINGS, {
  method: 'patch',
  path: '/api/config/assistants',
  tags: ['System'],
  summary: 'Update assistant configuration',
  request: {
    body: {
      content: { 'application/json': { schema: updateAssistantConfigBodySchema } },
      required: true,
    },
  },
  responses: {
    200: {
      content: { 'application/json': { schema: configResponseSchema } },
      description: 'Updated configuration',
    },
    400: jsonError('Invalid request body, or the resulting config is invalid'),
    500: jsonError('Server error'),
  },
});

const patchTiersConfigRoute = createAdminRoute(CHANGE_MODEL_SETTINGS, {
  method: 'patch',
  path: '/api/config/tiers',
  tags: ['System'],
  summary: 'Update model-tier presets (small/medium/large)',
  description:
    'Writes the `tiers:` config to ~/.archon/config.yaml. Per-tier merge; a `null` tier ' +
    'value unsets it.',
  request: {
    body: {
      content: { 'application/json': { schema: updateTiersBodySchema } },
      required: true,
    },
  },
  responses: {
    200: {
      content: { 'application/json': { schema: configResponseSchema } },
      description: 'Updated configuration',
    },
    400: jsonError('Invalid request body, or the resulting config is invalid'),
    500: jsonError('Server error'),
  },
});

const patchAliasesConfigRoute = createAdminRoute(CHANGE_MODEL_SETTINGS, {
  method: 'patch',
  path: '/api/config/aliases',
  tags: ['System'],
  summary: 'Update @custom model aliases',
  description:
    'Writes the `aliases:` config to ~/.archon/config.yaml. Per-alias merge; a `null` alias ' +
    'value unsets it.',
  request: {
    body: {
      content: { 'application/json': { schema: updateAliasesBodySchema } },
      required: true,
    },
  },
  responses: {
    200: {
      content: { 'application/json': { schema: configResponseSchema } },
      description: 'Updated configuration',
    },
    400: jsonError(
      'Invalid alias name, unknown provider, invalid effort, or the resulting config is invalid'
    ),
    500: jsonError('Server error'),
  },
});

/**
 * A write the config validators refused is the caller's to fix: return it as a
 * 400 with the refused key. Anything else is a server fault and stays opaque.
 */
function configUpdateFailed(
  c: Context,
  error: unknown,
  logEvent: string,
  message: string
): Response {
  // A refused value, or a file on disk the save cannot be made to (invalid YAML, or YAML it
  // cannot patch in place): the operator must act, so say what is wrong without the path.
  if (error instanceof InvalidConfigError || error instanceof ConfigParseError) {
    return apiError(c, 400, error.summary);
  }
  getLog().error({ err: error }, logEvent);
  return apiError(c, 500, message);
}

export function registerConfigRoutes(app: OpenAPIHono): void {
  const registerOpenApiRoute = openApiRouteRegistrar(app);

  // GET /api/config - Read-only configuration (safe subset only — no filesystem paths)
  registerOpenApiRoute(getConfigRoute, async c => {
    try {
      const config = await loadConfig();
      return c.json({
        config: toSafeConfig(config),
        database: getDatabaseType(),
      });
    } catch (error) {
      getLog().error({ err: error }, 'get_config_failed');
      return apiError(c, 500, 'Failed to get config');
    }
  });

  // GET /api/codebases/:id/config - One project's merged config; the server reads the file
  registerOpenApiRoute(getProjectConfigRoute, async c => {
    const id = c.req.param('id') ?? '';
    try {
      const codebase = await codebaseDb.getCodebase(id);
      if (!codebase) return apiError(c, 404, 'Codebase not found');
      return c.json(toSafeProjectConfig(await loadConfig(codebase.default_cwd)));
    } catch (error) {
      // `summary` names what is wrong without the server-side file path.
      if (error instanceof InvalidConfigError || error instanceof ConfigParseError) {
        return apiError(c, 422, error.summary);
      }
      getLog().error({ err: error, codebaseId: id }, 'config.project_read_failed');
      return apiError(c, 500, 'Failed to read project config');
    }
  });

  // PATCH /api/config/assistants - Update assistant configuration
  registerOpenApiRoute(patchAssistantConfigRoute, async c => {
    try {
      const body = getValidatedBody(c, updateAssistantConfigBodySchema);

      const updates: Partial<GlobalConfig> = {};
      if (body.assistant !== undefined) {
        if (!isRegisteredProvider(body.assistant)) {
          return apiError(c, 400, missingProviderMessage(providerRegistry, body.assistant));
        }
        updates.defaultAssistant = body.assistant;
      }
      if (body.assistants !== undefined) {
        const unknownProviders = Object.keys(body.assistants).filter(
          id => !isRegisteredProvider(id)
        );
        if (unknownProviders.length > 0) {
          return apiError(
            c,
            400,
            unknownProviders.map(id => missingProviderMessage(providerRegistry, id)).join('; ')
          );
        }
        updates.assistants = body.assistants;
      }

      await routeWriters.updateGlobalConfig(updates);

      const config = await loadConfig();
      return c.json({
        config: toSafeConfig(config),
        database: getDatabaseType(),
      });
    } catch (error) {
      return configUpdateFailed(
        c,
        error,
        'config.assistants_update_failed',
        'Failed to update assistant configuration'
      );
    }
  });

  // PATCH /api/config/tiers - Update model-tier presets
  registerOpenApiRoute(patchTiersConfigRoute, async c => {
    try {
      const body = getValidatedBody(c, updateTiersBodySchema);

      // Validate the provider of each tier we're SETTING (null = unset, skip).
      const tiers: TiersPatch = {};
      for (const tier of TIER_NAMES) {
        const entry = body.tiers[tier];
        if (entry === undefined) continue;
        if (entry === null) {
          tiers[tier] = null;
          continue;
        }
        const errMsg = validatePresetEntry(`tier '${tier}'`, entry);
        if (errMsg) return apiError(c, 400, errMsg);
        tiers[tier] = toCleanEntry(entry);
      }

      await routeWriters.updateGlobalConfig({ tiers });

      const config = await loadConfig();
      return c.json({
        config: toSafeConfig(config),
        database: getDatabaseType(),
      });
    } catch (error) {
      return configUpdateFailed(
        c,
        error,
        'config.tiers_update_failed',
        'Failed to update tier configuration'
      );
    }
  });

  // PATCH /api/config/aliases - Update @custom aliases
  registerOpenApiRoute(patchAliasesConfigRoute, async c => {
    try {
      const body = getValidatedBody(c, updateAliasesBodySchema);
      const aliases: AliasesPatch = {};
      for (const [name, entry] of Object.entries(body.aliases)) {
        // '@' alone was accepted before the rule refused it, so unsetting it stays allowed.
        const nameErr = entry === null && name === '@' ? null : aliasNameError(name);
        if (nameErr) return apiError(c, 400, nameErr);
        if (entry === null) {
          aliases[name] = null;
          continue;
        }
        const errMsg = validatePresetEntry(`alias '${name}'`, entry);
        if (errMsg) return apiError(c, 400, errMsg);
        aliases[name] = toCleanEntry(entry);
      }

      await routeWriters.updateGlobalConfig({ aliases });

      const config = await loadConfig();
      return c.json({
        config: toSafeConfig(config),
        database: getDatabaseType(),
      });
    } catch (error) {
      return configUpdateFailed(
        c,
        error,
        'config.aliases_update_failed',
        'Failed to update alias configuration'
      );
    }
  });
}
