/**
 * The marketplace's catalog as archon.diy publishes it at `/plugins/catalog.json` and
 * `archon plugin search` reads it. Released CLIs read the newest file, so a field may be
 * added but never renamed, retyped or removed; readers ignore a key they do not know.
 */
import { z } from 'zod';
import { isPluginId } from './index';

export const PLUGIN_CATALOG_URL = 'https://archon.diy/plugins/catalog.json';

const catalogPluginSchema = z.object({
  /** `owner/repo[/path]`, as `archon plugin add` takes it. */
  id: z.string().refine(isPluginId, 'must be a plugin id'),
  /** Open on purpose: an older CLI must still read a catalog that lists a newer kind. */
  kind: z.string().min(1),
  name: z.string().min(1),
  description: z.string(),
  /** Named in the Archon repository's official list. Every other plugin is unvetted. */
  official: z.boolean(),
  /** Its repository is archived on GitHub. */
  archived: z.boolean(),
  /** The Archon versions its manifest accepts; null when it declares none. */
  archon: z.string().nullable(),
  /** GitHub stars of its repository, shared by every plugin in it. */
  stars: z.number().int().nonnegative(),
  /** Last push to its repository. */
  pushedAt: z.iso.datetime(),
});

export const pluginCatalogSchema = z.object({
  schemaVersion: z.literal(1),
  generatedAt: z.iso.datetime(),
  plugins: z.array(catalogPluginSchema),
});

export type CatalogPlugin = z.infer<typeof catalogPluginSchema>;
export type PluginCatalog = z.infer<typeof pluginCatalogSchema>;
