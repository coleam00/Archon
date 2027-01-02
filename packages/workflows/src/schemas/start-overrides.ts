import { z } from 'zod';
import { jsonValueSchema } from '../output-ref';
import { runModelOverridesSchema } from './model-binding';

/**
 * The run a start is recorded as continuing, and how: `adopt` continues its checkout,
 * `supersede` replaces it. A restart continues the run it starts again (or the run whose
 * checkout a `continue` hand-off gave it); a `runStart` the run its operator named.
 */
export const startContinuationSchema = z.object({
  runId: z.string().min(1),
  mode: z.enum(['adopt', 'supersede']),
});

/**
 * A start's own choices, made by a fire, a restart or an operator's `runStart` rather than its
 * binding:
 * - `config`: the config file a fire runs on (`--config`), as the path the operator typed;
 * - `configLayer`: a `runStart`'s inline config layer, as it was sent, parsed again at
 *   preparation by the same parser and never resolved here;
 * - `configFromRun`: a `runStart` that runs on the config another run recorded;
 * - `models`: tier or `@alias` rebindings, as raw `name=spec` mappings;
 * - `restart`: the run a restart starts again, whose config and AI configuration it replays;
 * - `message`: the run's message (`$ARGUMENTS`), which a trigger never supplies;
 * - `takenOverInputs`: the inputs a `runStart` takes over from the run it supersedes, which
 *   every value this start gives outranks (`resolveBindingInputs`);
 * - `continuation`: the run this start is recorded as continuing;
 * - `conversation`: the correlation id the run's conversation takes, which an operator names;
 * - `container`: whether a folder project's run works in a container, over the workflow's and
 *   the config's `container.enabled`. A binary that predates it drops it and decides as before;
 * - `files`: the files sent with the message that made the start, by their names in the artifacts
 *   folder of start `startId`: this start, the refused start for a retry, or the old run for a
 *   restart or a start that supersedes it. A binary that predates it drops it and does not tell the run of them.
 * Never a resolved profile, which belongs to the install at preparation time.
 *
 * A run keeps them beside its stored intent rather than inside it, because the intent is what
 * every binary on the database parses and this shape is newer than most of them: stored with
 * the start and read back by another binary, so a key this shape does not know is dropped, not
 * refused. A later release may add one, and an older reader must still prepare the start. Never
 * change an existing key's shape: an older binary parses `config` strictly enough that another
 * variant of it fails its read.
 */
export const startOverridesSchema = z.object({
  config: z.object({ path: z.string().min(1) }).optional(),
  configLayer: z.record(z.string(), z.unknown()).optional(),
  configFromRun: z.object({ runId: z.string().min(1) }).optional(),
  models: runModelOverridesSchema.optional(),
  restart: z.object({ runId: z.string().min(1) }).optional(),
  message: z.string().optional(),
  takenOverInputs: z.record(z.string(), jsonValueSchema).optional(),
  continuation: startContinuationSchema.optional(),
  conversation: z.string().min(1).optional(),
  container: z.boolean().optional(),
  files: z
    .object({ startId: z.string().min(1), names: z.array(z.string().min(1)).min(1) })
    .optional(),
});
export type StartOverrides = z.infer<typeof startOverridesSchema>;

/**
 * The intent's `startOverrides` field, as a fragment the intent schema spreads. A binding file
 * and a source plugin read their intents through schemas that omit the key: which config and
 * models a start uses is the operator's choice at the fire, never a file's or a plugin's
 * (`triggerConfigSchema`, `sourcePluginAcceptanceSchema`).
 */
export const startOverridesField = { startOverrides: startOverridesSchema.optional() };
