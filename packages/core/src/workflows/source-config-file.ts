/** The sources file `ARCHON_WEBHOOK_SOURCES` names: which source plugins load, and how. */
import { readFile } from 'node:fs/promises';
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
          /** Observe the open item waits this often, for an install that receives no webhooks. */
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
