/** The sources file `ARCHON_WEBHOOK_SOURCES` names: which source plugins load, and how. */
import { readFile } from 'node:fs/promises';
import { isAbsolute } from 'node:path';
import { pathToFileURL } from 'node:url';
import { z } from '@hono/zod-openapi';
import { createLogger } from '@archon/paths';
import { jsonValueSchema } from '@archon/workflows/output-ref';
import { configProblems } from './declared-reads';

const log = createLogger('webhook-sources');

const sourceInstanceIdSchema = z.string().regex(/^[A-Za-z0-9][A-Za-z0-9._-]*$/);

const sourceConfigSchema = z
  .object({
    version: z.literal(1),
    sources: z.array(
      z
        .object({
          sourceInstanceId: sourceInstanceIdSchema,
          module: z.string().min(1),
          config: jsonValueSchema,
          /**
           * Poll the open item waits and declared reads this often. Required of a source whose
           * deliveries only say what to read; the poll finds what a lost delivery missed.
           */
          observe: z
            .object({ everySeconds: z.number().int().min(15) })
            .strict()
            .optional(),
        })
        .strict()
    ),
  })
  .strict();

export type SourceEntry = z.infer<typeof sourceConfigSchema>['sources'][number];

/** The sources file `ARCHON_WEBHOOK_SOURCES` names, validated; it fails naming each wrong field. */
export async function readSourceConfig(
  configPath: string
): Promise<z.infer<typeof sourceConfigSchema>> {
  try {
    return sourceConfigSchema.parse(JSON.parse(await readFile(configPath, 'utf8')));
  } catch (error) {
    log.error({ err: error as Error, stage: 'config' }, 'webhook_source_load_failed');
    // The JSON output of a CLI host shows only this message, so it names what to fix.
    throw new Error(
      `Webhook source configuration ${configPath} is invalid: ${configProblems(error)}`,
      { cause: error }
    );
  }
}

/**
 * The source plugins this Archon carries, keyed by the `module` a sources entry names them
 * with: `archon:` and a name. The host supplies them because it owns the plugin packages,
 * which depend on core; each is imported only when an entry names it. A compiled binary
 * carries them inside it and a source checkout imports them from source, so a bundled
 * plugin always matches the engine that loads it.
 */
export type BundledSourcePlugins = Readonly<
  Partial<Record<`archon:${string}`, () => Promise<unknown>>>
>;

/** How to import the module a sources entry names: a bundled plugin, or a file by absolute path. */
export function sourceModuleImport(
  source: SourceEntry,
  bundled: BundledSourcePlugins
): () => Promise<unknown> {
  const { sourceInstanceId, module } = source;
  if (module.startsWith('archon:')) {
    const load = bundled[module as `archon:${string}`];
    if (load === undefined) {
      const carried = Object.keys(bundled).join(', ') || 'none';
      throw new Error(
        `Webhook source '${sourceInstanceId}' names '${module}', which this Archon does not carry (it carries: ${carried})`
      );
    }
    return load;
  }
  if (!isAbsolute(module))
    throw new Error(
      `Webhook source module for '${sourceInstanceId}' must be an absolute path or an 'archon:' plugin name`
    );
  return () => import(pathToFileURL(module).href);
}
