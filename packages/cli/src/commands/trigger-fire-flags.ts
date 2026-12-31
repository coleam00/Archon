/**
 * The flags `archon trigger fire` reads before it records anything: the binding file or the
 * pack's rule it names, the event inputs it maps, the run config layer and tier/`@alias` rebindings its
 * starts run on, and the item they are on.
 *
 * Reading them here rather than inside the command keeps one thing owned by one place: a
 * typo in any of them fails the fire before a receipt exists, so a start is never recorded
 * with an input, a layer or a rebinding the operator did not mean.
 */
import { readFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { z } from 'zod';
import { jsonValueSchema } from '@archon/workflows/output-ref';
import {
  resourceStartBindingIntentSchema,
  type TriggerConfig,
} from '@archon/workflows/schemas/resource-start';
import type { StartOverrides } from '@archon/workflows/schemas/start-overrides';
import { assertItemKey } from '@archon/workflows/schemas/workflow-run';
import { parseRunModelAssignments } from '@archon/workflows/model-validation';
import { loadWorkflowRunConfigFile } from '@archon/core/config/run-config';
import { fireConfig } from '@archon/core/workflows/fire-binding';
import { operatorDeclarations } from '@archon/core/operations/operator-declarations';
import { assertInputNames } from '@archon/workflows/workflow-inputs';
import type { RuleName } from '../triggers/registered-rule';
import { pairsOf } from '../utils/command-flags';

/** The flags a fire reads, as the command's option bag carries them. */
export interface FireFlagOptions {
  /** The binding file a fire describes (`--binding`). */
  binding?: string;
  /** The rule of a pack a fire names in place of a file (`--rule`). */
  rule?: string;
  /** The project `rule` is registered in (`--project`); in a run, the run's when left out. */
  project?: string;
  /** A run config layer for the starts a fire creates (`--config`). */
  config?: string;
  /** `--model <tier|@alias>=<model>`, repeatable, for the starts a fire creates. */
  model?: string[];
  deliveryId?: string;
  inputs?: string;
  input?: readonly string[];
  item?: string;
  noItem?: boolean;
  /** Give the start's item priority when the fire is first accepted. */
  priority?: boolean;
}

/** What a fire names: a binding file, or a registered rule still to be found. */
type FireTarget =
  /** `asTimer`: the fire is spelled as an installed timer's job spells it (`timerProgramArguments`). */
  | { kind: 'file'; file: string; asTimer: boolean }
  | { kind: 'rule'; name: RuleName; project: string | undefined };

/** What a fire's flags say before anything is looked up or recorded. */
interface FireRequest {
  target: FireTarget;
  /** The run config layer, for `fireStartOverrides`. */
  layer: string | undefined;
  eventInputs: Awaited<ReturnType<typeof readEventInputs>>;
}

/** @throws when the flags name nothing to fire, contradict each other or do not read. */
export async function readFire(options: FireFlagOptions): Promise<FireRequest> {
  const fired = fireTarget(options);
  if (fired === undefined)
    throw new Error(
      'Usage: archon trigger fire (--rule [<pack>/]<rule> [--project <project>] | --binding <file>) [--config <run-config.yaml>] [--model <tier|@alias>=<model>]'
    );
  if (options.deliveryId !== undefined && options.deliveryId.length === 0)
    throw new Error('--delivery-id must not be empty.');
  const eventInputs = await readEventInputs(options);
  assertItemOptions(options);
  return { ...fired, eventInputs };
}

/** The binding file at `path`, parsed as a fire accepts it. */
export async function loadFireConfig(path: string): Promise<TriggerConfig> {
  return fireConfig(JSON.parse(await readFile(path, 'utf8')) as unknown);
}

/**
 * What a fire names, and the run config layer it gives, if any; undefined when it names nothing.
 *
 * `--config` used to be the name of `--binding`, and an installed timer's job still spells it
 * that way, so a fire that gives `--config` alone reads it as the binding, as that timer's
 * (`asTimer`), and says so once on stderr: a job that said more would make every installed timer
 * need a reinstall. Beside `--binding` or
 * `--rule` it is the run config layer.
 */
function fireTarget(
  options: FireFlagOptions
): { target: FireTarget; layer: string | undefined } | undefined {
  const { binding, rule, project, config } = options;
  if (rule !== undefined) {
    if (binding !== undefined) throw new Error('--rule and --binding are mutually exclusive.');
    return { target: { kind: 'rule', name: ruleName(rule), project }, layer: config };
  }
  if (project !== undefined)
    throw new Error('--project says where --rule is registered; a binding file names its own.');
  if (binding !== undefined)
    return { target: { kind: 'file', file: binding, asTimer: false }, layer: config };
  if (config === undefined) return undefined;
  process.stderr.write(
    `Reading --config '${config}' as the binding file, as an installed timer's job names it: a start from a file with a schedule is recorded as its timer's. For a fire by hand, pass it as --binding.\n`
  );
  return { target: { kind: 'file', file: config, asTimer: true }, layer: undefined };
}

function ruleName(spec: string): RuleName {
  const parts = spec.split('/');
  const [first, second] = parts;
  if (!first || second === '' || parts.length > 2)
    throw new Error(`--rule must be <rule> or <pack>/<rule>, not '${spec}'.`);
  return second === undefined ? { pack: undefined, rule: first } : { pack: first, rule: second };
}

/**
 * The choices a fire makes for the starts it records: a config layer (`--config`) and
 * tier/`@alias` rebindings (`--model`). Both are read here — a typo fails the fire, not the
 * start it would have recorded a minute later — and stored as the operator typed them, so a
 * retry of that start needs no flags.
 *
 * A recorded delivery answers with the receipt it kept, so this call's flags cannot change
 * it: reading the layer for one would fail a retry whose layer file has since moved, for a
 * start already accepted. `layer` is `fireTarget`'s.
 */
export async function fireStartOverrides(
  options: FireFlagOptions,
  layer: string | undefined,
  recorded: boolean
): Promise<StartOverrides | undefined> {
  if (recorded) return undefined;
  const models =
    options.model === undefined || options.model.length === 0
      ? undefined
      : parseRunModelAssignments(options.model);
  const configPath = layer === undefined ? undefined : resolve(layer);
  if (configPath !== undefined) await loadWorkflowRunConfigFile(configPath);
  if (configPath === undefined && models === undefined) return undefined;
  return {
    ...(configPath === undefined ? {} : { config: { path: configPath } }),
    ...(models === undefined ? {} : { models }),
  };
}

/** `--item` names one item and `--no-item` refuses one; both together are refused. */
function assertItemOptions(options: FireFlagOptions): void {
  if (options.item === undefined) return;
  if (options.noItem) throw new Error('--item and --no-item are mutually exclusive.');
  assertItemKey(options.item);
}

/**
 * A fire's event inputs: the `--inputs` JSON file and each `--input name=value`, read
 * as `workflow run --input` is, so their values are text. A name no workflow can declare is
 * refused here as a start's is, whichever flag gives it. A name given by both is
 * refused rather than merged, as `workflow run` refuses one given by `--input` and
 * `--input-file`. Neither flag reads as undefined, not `{}`, so a fire without inputs
 * records the intent it always has and a redelivery of it still replays.
 *
 * @throws on an unreadable or invalid file, a malformed assignment or name, or a name given twice.
 */
async function readEventInputs(
  options: Pick<FireFlagOptions, 'inputs' | 'input'>
): Promise<z.infer<typeof resourceStartBindingIntentSchema>['eventInputs']> {
  let fromFile: z.infer<typeof resourceStartBindingIntentSchema>['eventInputs'];
  if (options.inputs !== undefined) {
    try {
      fromFile = z
        .record(z.string(), jsonValueSchema)
        .parse(JSON.parse(await readFile(options.inputs, 'utf8')) as unknown);
    } catch (error) {
      throw new Error('--inputs must name a readable file containing a JSON object.', {
        cause: error,
      });
    }
    assertInputNames(Object.keys(fromFile));
  }
  if (!options.input?.length) return fromFile;
  const assigned = pairsOf(operatorDeclarations.runStart.cli.input.inputs, options.input);
  assertInputNames(Object.keys(assigned));
  for (const name of Object.keys(assigned))
    if (fromFile && Object.hasOwn(fromFile, name))
      throw new Error(`Input '${name}' is given by both --inputs and --input: supply it once.`);
  return { ...fromFile, ...assigned };
}
