import { LOOP_COMPLETION_CHANNELS, type LoopCompletionChannel } from '../schemas/loop';
import { describeUnmetCompletion } from '../executor-shared';
import type { LoopNode } from '../schemas';
import type { LoopCheck } from './schemas';

/** The completion channels a simulated loop may declare. */
export type LoopChannels = Pick<LoopNode['loop'], LoopCompletionChannel>;

/** What the dry run can conclude about one simulated iteration. */
export type SimulatedCompletion =
  | { kind: 'field' }
  | { kind: 'assumed' }
  | { kind: 'bash' }
  | { kind: 'incomplete'; check?: LoopCheck };

export function loopIterationCompletes(
  control: LoopChannels,
  hydrated: { output: string; structuredOutput?: unknown },
  bash: 'assumed' | 'incomplete' = 'assumed'
): SimulatedCompletion {
  let fieldComplete = false;
  let assumed = false;
  for (const { field } of LOOP_COMPLETION_CHANNELS) {
    switch (field) {
      case 'until_field': {
        const payload = hydrated.structuredOutput;
        fieldComplete =
          control.until_field !== undefined &&
          payload !== null &&
          typeof payload === 'object' &&
          (payload as Record<string, unknown>)[control.until_field] === true;
        break;
      }
      case 'until_bash':
        assumed = control.until_bash !== undefined && bash === 'assumed';
        break;
      default: {
        const unhandled: never = field;
        return unhandled;
      }
    }
  }
  if (fieldComplete) return { kind: 'field' };
  if (assumed) return { kind: 'assumed' };
  return { kind: 'incomplete' };
}

/** What a loop that ran out of rounds never reached, and how its last executed check exited. */
export function unmetCompletionReason(control: LoopChannels, lastCheck?: LoopCheck): string {
  const unmet = describeUnmetCompletion(control);
  return lastCheck === undefined
    ? unmet
    : `${unmet} (until_bash last exited ${String(lastCheck.exitCode)})`;
}

/** Trace reason for a simulated loop completion — see {@link loopIterationCompletes}. */
export function completionReason(
  completion: SimulatedCompletion,
  control: LoopChannels,
  iterations: number
): string {
  const n = String(iterations);
  switch (completion.kind) {
    case 'field':
      return `'${control.until_field ?? ''}' is true after ${n} iteration(s)`;
    case 'bash':
      return `until_bash completed after ${n} iteration(s)`;
    default:
      return `assumed complete after ${n} iteration(s) — 'until_bash' is not executed in a dry run`;
  }
}
