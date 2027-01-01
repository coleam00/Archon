import { pluginCatalogSchema, type PluginCatalog } from '@archon/plugin-manifest/catalog';
import { getPluginIndex } from '../../data/plugins';

/** The catalog `archon plugin search` reads: the listings of `/plugins/`, as data. */
export async function GET(): Promise<Response> {
  const plugins = await getPluginIndex();
  const catalog: PluginCatalog = {
    schemaVersion: 1,
    generatedAt: new Date().toISOString(),
    plugins: plugins.map(({ id, manifest, official, archived, pushedAt, published }) => ({
      id,
      kind: manifest.kind,
      name: manifest.name,
      description: manifest.description,
      official,
      archived,
      archon: manifest.compatibility?.archon ?? null,
      problems: published.problems,
      pushedAt,
    })),
  };
  // A catalog the CLI would refuse must fail the build, not reach operators.
  return Response.json(pluginCatalogSchema.parse(catalog));
}
