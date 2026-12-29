import { getDocsCachePath } from '@archon/paths/archon-paths';
import type { CliRouteContext } from './context';

/** Routes `archon docs`: the docs text and the packs load here, for no other command. */
export async function runDocs({ positionals, json }: CliRouteContext): Promise<number> {
  const [{ docsCommand }, { BUNDLED_DOCS }, { getArchonVersion }] = await Promise.all([
    import('../commands/docs'),
    import('../docs/bundled-docs'),
    import('../utils/archon-version'),
  ]);
  return await docsCommand(positionals.slice(1), {
    groups: BUNDLED_DOCS,
    readPacks: async () =>
      await (await import('@archon/workflows/bundled-scope')).readBundledPacks(),
    root: getDocsCachePath(),
    version: await getArchonVersion(),
    json,
  });
}
