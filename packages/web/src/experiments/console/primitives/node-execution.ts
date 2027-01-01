/** What a node event's row records of its attempt: what it ran on, and what the provider reported. */

import type { components } from '../../../lib/api.generated';
import { isRecord, readNumberOrNull, readStringOrNull } from '../lib/read-record';

type Execution = NonNullable<components['schemas']['DagNodeSseEvent']['execution']>;
export type TokenUsage = Pick<
  Extract<Execution['spend']['tokens'], { source: 'provider' }>['value'],
  'input' | 'output'
>;

/**
 * A provider's figure: the value, `not_reported` when a completed step's record says the provider
 * gave none, or null when there is nothing to say (no model ran, the step has not completed, or
 * an older row did not record why the value is missing).
 */
export type Reported<T> = T | 'not_reported' | null;

/** What an agent step ran on, as the engine recorded it for one attempt. */
export interface StepBinding {
  provider: string;
  /** The requested model; absent when the step left it to the provider's default. */
  model?: string;
  tier?: string;
  /** Absent when the step set none. The record has no "not reported" for it. */
  effort?: string;
  /** The model the provider says answered. */
  resolvedModel: Reported<string>;
}

export interface NodeExecution {
  /** Null for a step that ran no model. */
  binding: StepBinding | null;
  /** `foldNodeRuns` shows these only from the completion behind a `completed` state. */
  costUsd: Reported<number>;
  costPartial: boolean;
  numTurns: Reported<number>;
  tokens: Reported<TokenUsage>;
}

function readTokens(value: unknown): TokenUsage | null {
  if (!isRecord(value)) return null;
  const input = readNumberOrNull(value, 'input');
  const output = readNumberOrNull(value, 'output');
  return input === null || output === null ? null : { input, output };
}

/**
 * A value the engine writes flat on the row beside its measurement. Only the measurement says the
 * provider gave none: a `loop_group` leaves out its reported tokens, and an old row has no
 * measurement. A step's start records one too, before the provider could answer.
 */
function readReported<T>(completed: boolean, value: T | null, measurement: unknown): Reported<T> {
  if (value !== null) return value;
  return completed &&
    isRecord(measurement) &&
    measurement.source === 'unavailable' &&
    measurement.reason !== 'not_applicable'
    ? 'not_reported'
    : null;
}

function readBinding(data: Record<string, unknown>, completed: boolean): StepBinding | null {
  const provider = readStringOrNull(data, 'provider');
  if (provider === null) return null;
  const usage = isRecord(data.model_usage) ? data.model_usage : {};
  const binding = isRecord(data.binding) ? data.binding : {};
  const model = isRecord(binding.model) ? binding.model : {};
  return {
    provider,
    model: readStringOrNull(data, 'model') ?? undefined,
    tier: readStringOrNull(data, 'tier') ?? undefined,
    effort: readStringOrNull(data, 'effort') ?? undefined,
    resolvedModel: readReported(completed, readStringOrNull(usage, 'resolved'), model.resolved),
  };
}

export function readNodeExecution(
  data: Record<string, unknown>,
  completed: boolean
): NodeExecution {
  const spend = isRecord(data.spend) ? data.spend : {};
  return {
    binding: readBinding(data, completed),
    costUsd: readReported(completed, readNumberOrNull(data, 'cost_usd'), spend.costUsd),
    costPartial:
      data.cost_partial === true || (isRecord(spend.costUsd) && spend.costUsd.partial === true),
    numTurns: readReported(completed, readNumberOrNull(data, 'num_turns'), spend.numTurns),
    tokens: readReported(completed, readTokens(data.tokens), spend.tokens),
  };
}
