import type { JsonValue } from '../output-ref';
import {
  readRunDispatchMetadata,
  runDispatchMetadataSchema,
  runInputsMetadata,
} from './run-metadata';

/**
 * The names of the inputs a run was given, recorded when its start is prepared. The row's
 * `inputs` can't tell them: they also hold the repository the forge check judged
 * (`assertRunForgeAccess`), which can come from a pack setting or a default. A restart replays
 * every value its run recorded, so it records the names that run was given.
 */
const GIVEN_INPUTS_METADATA_KEY = 'given_inputs';
const givenInputsSchema = runDispatchMetadataSchema.shape.supplied_inputs.unwrap();

/**
 * Marks a run whose workflow and inputs were held to the types of their pack settings when it
 * was accepted. A run without it was accepted before that rule and may hold a default or a
 * `with:` value the rule refuses, so nothing of it is held to the rule later either.
 */
const SETTINGS_CHECKED_METADATA_KEY = 'settings_checked';
export const SETTINGS_CHECKED_METADATA = { [SETTINGS_CHECKED_METADATA_KEY]: true } as const;

/** Whether the values this run passes to pack settings are checked ({@link SETTINGS_CHECKED_METADATA}). */
export function checksSettings(run: { metadata: Record<string, unknown> }): boolean {
  return run.metadata[SETTINGS_CHECKED_METADATA_KEY] === true;
}

/**
 * What a prepared run's row records of its inputs: the values it starts with, those given, and
 * whether its settings were checked. A child that a run accepted before that rule starts is not.
 */
export function startInputsMetadata(
  inputs: Record<string, JsonValue>,
  given: readonly string[],
  settingsChecked: boolean
): Record<string, JsonValue> {
  return {
    ...(Object.keys(inputs).length > 0 ? runInputsMetadata(inputs) : {}),
    [GIVEN_INPUTS_METADATA_KEY]: [...given],
    ...(settingsChecked ? SETTINGS_CHECKED_METADATA : {}),
  };
}

/**
 * The names of the inputs a run was given: as its preparation recorded them, else as its
 * dispatch listed them (`supplied_inputs`). A dispatch that fixed the run's inputs and lists none
 * means none: the row can't tell a given input from a default. Undefined when neither says,
 * and then every input the row holds counts as given.
 */
export function givenInputNames(
  metadata: Record<string, unknown> | undefined
): string[] | undefined {
  const recorded = givenInputsSchema.safeParse(metadata?.[GIVEN_INPUTS_METADATA_KEY]);
  if (recorded.success) return recorded.data;
  const dispatch = readRunDispatchMetadata(metadata);
  return dispatch?.supplied_inputs ?? (dispatch?.inputs_resolved === true ? [] : undefined);
}
