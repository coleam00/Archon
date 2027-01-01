/**
 * The marketplace's catalog as archon.diy publishes it at `/plugins/catalog.json` and
 * `archon plugin search` reads it. Released CLIs read the newest file, so a field may be
 * added but never renamed, retyped or removed; readers ignore a key they do not know.
 */
import { z } from 'zod';
import { isPluginId } from './index';

export const PLUGIN_CATALOG_URL = 'https://archon.diy/plugins/catalog.json';

/** Said wherever a plugin that is not official is offered. */
export const UNVETTED_PLUGIN_NOTICE =
  'Community plugins are not reviewed by the Archon team. A plugin runs code as your user. Read its source before you install it.';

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
  /**
   * The Archon versions its manifest accepts on the default branch; null when it declares
   * none. `add` installs an executable plugin's latest release, whose range can differ.
   */
  archon: z.string().nullable(),
  /**
   * Absent from a catalog made before the field. A range that leaves out some Archon versions is
   * not a problem: the reader judges its own version.
   */
  problems: z
    .array(z.string())
    .optional()
    .describe(
      'Why `archon plugin add` without a tag fails on every Archon, as of `generatedAt`; empty when nothing found here stops it. Another release, named by its tag, may still install.'
    ),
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
