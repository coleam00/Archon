import { z } from 'zod';
import type { JsonValue } from '../output-ref';
import { readRunDispatchMetadata, runInputsMetadata } from './run-metadata';

/**
 * The names of the inputs a run was given, recorded when its start is prepared. The row's
 * `inputs` can't tell them: they also hold the repository the forge check judged
 * (`assertRunForgeAccess`), which can come from a pack setting or a default. A restart replays
 * every value its run recorded, so it records the names that run was given.
 */
const GIVEN_INPUTS_METADATA_KEY = 'given_inputs';
const givenInputsSchema = z.array(z.string());

/** What a prepared run's row records of its inputs: the values it starts with, and those given. */
export function startInputsMetadata(
  inputs: Record<string, JsonValue>,
  given: readonly string[]
): Record<string, JsonValue> {
  return {
    ...(Object.keys(inputs).length > 0 ? runInputsMetadata(inputs) : {}),
    [GIVEN_INPUTS_METADATA_KEY]: [...given],
  };
}

/**
 * The names of the inputs a run was given: as its preparation recorded them, else as its
 * dispatch listed them (`supplied_inputs`). Undefined when the row records neither.
 */
export function givenInputNames(
  metadata: Record<string, unknown> | undefined
): string[] | undefined {
  const recorded = givenInputsSchema.safeParse(metadata?.[GIVEN_INPUTS_METADATA_KEY]);
  return recorded.success ? recorded.data : readRunDispatchMetadata(metadata)?.supplied_inputs;
}
