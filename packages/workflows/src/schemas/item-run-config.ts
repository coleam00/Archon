/**
 * The run config an item carries: the config a fresh start on the item runs on when it names
 * none itself. It is recorded, never derived. A start that names a config (`--config`,
 * `--config-from-run`, `trigger fire --config`) records it, a binding start records its
 * `configSource` on an item that records none yet, and `archon workflow config` sets it. A run
 * keeps the config it started with whatever the item records later.
 */
import { z } from 'zod';
import { itemActFields } from './item-act';
import { workflowRunConfigMetadataRecordSchema, workflowRunConfigSourceSchema } from './run-config';

/**
 * The recorded config, sealed as a run's `metadata.run_config` is (a layer may carry env
 * values), with who recorded it, through which surface and when. A stored envelope a newer
 * binary added keys to reads here by dropping them.
 */
export const itemRunConfigSchema = z.object({
  config: workflowRunConfigMetadataRecordSchema,
  ...itemActFields,
});
export type ItemRunConfig = z.infer<typeof itemRunConfigSchema>;

/** A run config row the store could not read. A start on the item is refused: its config is unknown. */
export const itemRunConfigDegradedSchema = z.object({
  type: z.literal('degraded'),
  reason: z.literal('run_config_unreadable'),
  itemId: z.string(),
});
export type ItemRunConfigDegraded = z.infer<typeof itemRunConfigDegradedSchema>;

/**
 * The recorded config as a read shows it: where it came from and the key paths it sets, never
 * its values.
 */
export const itemRunConfigViewSchema = z.object({
  source: workflowRunConfigSourceSchema,
  keys: z.array(z.string()),
  ...itemActFields,
});
export type ItemRunConfigView = z.infer<typeof itemRunConfigViewSchema>;

export function itemRunConfigView({ config, ...act }: ItemRunConfig): ItemRunConfigView {
  return { source: config.source, keys: config.keys, ...act };
}
