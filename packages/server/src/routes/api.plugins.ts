/**
 * `GET /api/plugins` and `GET /api/plugins/marketplace`: what this install has and what
 * archon.diy lists, the reads `archon plugin list` and `archon plugin search` print.
 * `POST /api/plugins` adds, updates or removes one as `archon plugin` does. It runs a
 * publisher's code on this machine, so it is for the operator or an admin; it is no operator
 * operation, so no model is offered it.
 */
import { type OpenAPIHono, createRoute, z } from '@hono/zod-openapi';
import { PLUGIN_CHANGES, type ChangedPlugin, type PluginChange } from '@archon/core/plugins/change';
import { RECEIPT_REPAIRS } from '@archon/core/plugins/common';
import type { InstalledPlugins } from '@archon/core/plugins/installed';
import {
  matchingPlugins,
  UNVETTED_PLUGIN_NOTICE,
  type Marketplace,
} from '@archon/core/plugins/catalog';
import {
  apiError,
  getLog,
  getValidatedBody,
  getValidatedQuery,
  jsonError,
  openApiRouteRegistrar,
} from './api-route-kit';
import { createAdminRoute } from './route-access';

const target = {
  /** Absent when the update would install a workflow pack's default branch, or a folder's files. */
  tag: z.string().optional(),
  /** Absent for a workflow pack installed from a folder. */
  commit: z.string().optional(),
  /** The folder the update reads again. Only for a workflow pack installed from one. */
  folder: z.string().optional(),
};
const pluginUpdateSchema = z.discriminatedUnion('state', [
  z.object({ state: z.literal('current') }),
  z.object({ state: z.literal('available'), ...target }),
  z.object({ state: z.literal('blocked'), reason: z.string(), ...target }),
  z.object({ state: z.literal('pinned') }),
  z.object({ state: z.literal('follows-archon') }),
  z.object({ state: z.literal('runs-from-source') }),
  z.object({ state: z.literal('unknown'), reason: z.string() }),
]);

const installedPluginsSchema = z
  .object({
    plugins: z.array(
      z.object({
        id: z.string(),
        kind: z.string(),
        name: z.string(),
        tag: z.string().nullable(),
        /** Null for a workflow pack installed from a folder. */
        commit: z.string().nullable(),
        /** The folder a workflow pack was installed from, and the digest of its files. */
        folder: z.object({ path: z.string(), digest: z.string() }).optional(),
        archon: z.string().nullable(),
        update: pluginUpdateSchema.optional(),
      })
    ),
    broken: z.array(
      z.object({
        id: z.string(),
        state: z.enum(['unavailable', 'unreadable']),
        message: z.string(),
        repairs: z.array(z.enum(RECEIPT_REPAIRS)).openapi({
          description: 'The changes of `POST /api/plugins` offered as a repair',
        }),
      })
    ),
    configured: z.array(
      z.object({
        kind: z.enum(['forge', 'chat']),
        plugin: z.string().optional(),
        source: z.string().optional(),
        problem: z.string().optional(),
      })
    ),
  })
  .openapi('InstalledPlugins');
type InstalledPluginsResponse = z.infer<typeof installedPluginsSchema>;

const marketplaceSchema = z
  .object({
    generatedAt: z.string(),
    /** What to show wherever a plugin that is not official is offered. */
    notice: z.string(),
    plugins: z.array(
      z.object({
        id: z.string(),
        kind: z.string(),
        name: z.string(),
        description: z.string(),
        official: z.boolean(),
        archived: z.boolean(),
        archon: z.string().nullable(),
        problems: z.array(z.string()).optional().openapi({
          description: 'Why no Archon can install it, as of `generatedAt`',
        }),
        pushedAt: z.string(),
        compatible: z.boolean(),
        installCommand: z.string(),
      })
    ),
  })
  .openapi('PluginMarketplace');
type MarketplaceResponse = z.infer<typeof marketplaceSchema>;

const installedQuerySchema = z.object({
  updates: z.enum(['true', 'false']).optional().openapi({
    description:
      'Also ask GitHub, or the folder a pack was installed from, what an update would install for each plugin',
  }),
});

const marketplaceQuerySchema = z.object({
  search: z.string().optional().openapi({
    description: 'Only plugins with every one of these words, as `archon plugin search` finds them',
  }),
});

const installedRoute = createRoute({
  method: 'get',
  path: '/api/plugins',
  tags: ['Plugins'],
  summary: 'The installed plugins, and what an update would install',
  request: { query: installedQuerySchema },
  responses: {
    200: {
      content: { 'application/json': { schema: installedPluginsSchema } },
      description: 'OK',
    },
    500: jsonError('Server error'),
  },
});

const marketplaceRoute = createRoute({
  method: 'get',
  path: '/api/plugins/marketplace',
  tags: ['Plugins'],
  summary: 'The plugins archon.diy lists, each judged for this Archon',
  request: { query: marketplaceQuerySchema },
  responses: {
    200: {
      content: { 'application/json': { schema: marketplaceSchema } },
      description: 'OK',
    },
    503: jsonError('The catalog on archon.diy could not be read'),
  },
});

const changeSchema = z
  .strictObject({
    change: z.enum(PLUGIN_CHANGES),
    plugin: z.string().min(1).openapi({
      description: 'The plugin as `archon plugin` takes it: `owner/repo[/path][@tag]`',
    }),
  })
  .openapi('PluginChangeInput');
const changedSchema = z
  .object({
    /** What was done, a line each, as `archon plugin` prints it. */
    report: z.array(z.string()),
    /** Whether this server uses the change only once it restarts. */
    needsRestart: z.boolean(),
  })
  .openapi('PluginChangeResult');

const changeRoute = createAdminRoute('change plugins', {
  method: 'post',
  path: '/api/plugins',
  tags: ['Plugins'],
  summary: "Add, update or remove a plugin, which runs its publisher's code on this machine",
  description:
    'Does what `archon plugin` does, and asks for no confirmation: a client asks before it adds a plugin that is not official.',
  request: { body: { content: { 'application/json': { schema: changeSchema } }, required: true } },
  responses: {
    200: { content: { 'application/json': { schema: changedSchema } }, description: 'OK' },
    422: jsonError('The change was refused or failed; the error says why'),
  },
});

export interface PluginRouteDeps {
  installed(options: { updates: boolean }): Promise<InstalledPlugins>;
  marketplace(): Promise<Marketplace>;
  change(change: PluginChange, plugin: string): Promise<ChangedPlugin>;
}

/** The site makes a new catalog once a day. */
const CATALOG_KEPT_MS = 60_000;

/** `read`, its last answer kept for a minute so a search does not fetch the catalog per word. */
export function keptMarketplace(
  read: () => Promise<Marketplace>,
  now: () => number = Date.now
): () => Promise<Marketplace> {
  let kept: { until: number; answer: Promise<Marketplace> } | undefined;
  return () => {
    if (kept !== undefined && now() < kept.until) return kept.answer;
    const entry = { until: now() + CATALOG_KEPT_MS, answer: read() };
    kept = entry;
    // A failed read is not kept, so the next request tries again.
    entry.answer.catch(() => {
      if (kept === entry) kept = undefined;
    });
    return entry.answer;
  };
}

/** A plugin the config runs, without its command line, which is the host's business. */
function configuredRow(
  row: InstalledPlugins['configured'][number]
): InstalledPluginsResponse['configured'][number] {
  if (!('command' in row)) return row;
  const { command: _command, ...shown } = row;
  return shown;
}

export function registerPluginRoutes(app: OpenAPIHono, deps: PluginRouteDeps): void {
  const registerOpenApiRoute = openApiRouteRegistrar(app);

  registerOpenApiRoute(installedRoute, async c => {
    const { updates } = getValidatedQuery(c, installedQuerySchema);
    try {
      const { plugins, broken, configured } = await deps.installed({ updates: updates === 'true' });
      const body: InstalledPluginsResponse = {
        plugins: plugins.map(({ executable: _executable, ...plugin }) => plugin),
        broken,
        configured: configured.map(configuredRow),
      };
      return c.json(body);
    } catch (error) {
      getLog().error({ err: error }, 'plugins.list_failed');
      return apiError(c, 500, 'Failed to read the installed plugins');
    }
  });

  registerOpenApiRoute(changeRoute, async c => {
    const { change, plugin } = getValidatedBody(c, changeSchema);
    try {
      const body: z.infer<typeof changedSchema> = await deps.change(change, plugin);
      getLog().info({ change, plugin }, 'plugins.changed');
      return c.json(body);
    } catch (error) {
      // The installer's errors are written for the operator, and nobody else gets here.
      getLog().warn({ err: error, change, plugin }, 'plugins.change_failed');
      return apiError(c, 422, (error as Error).message);
    }
  });

  registerOpenApiRoute(marketplaceRoute, async c => {
    const { search = '' } = getValidatedQuery(c, marketplaceQuerySchema);
    try {
      const { generatedAt, plugins } = await deps.marketplace();
      const body: MarketplaceResponse = {
        generatedAt,
        notice: UNVETTED_PLUGIN_NOTICE,
        plugins: matchingPlugins(plugins, search),
      };
      return c.json(body);
    } catch (error) {
      getLog().warn({ err: error }, 'plugins.marketplace_failed');
      return apiError(c, 503, (error as Error).message);
    }
  });
}
