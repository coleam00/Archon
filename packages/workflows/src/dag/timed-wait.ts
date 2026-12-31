import { canonicalValueText, parseWholeInputsRef, type JsonValue } from '../output-ref';
import type { WaitCondition, WorkflowNodeWaitContext } from '../schemas';
import { isoTime } from '@archon/provider-contract/iso-time';
import { isAttentionExpiry } from '../schemas/run-wait';
import {
  substituteNodeOutputRefs,
  substituteWaitMessage,
  type TemplateSources,
} from './references';

/** A wait the clock or an outside event completes, as opposed to an answer. */
export type TimedWaitCondition = Exclude<WaitCondition, { kind: 'attention' }>;

/**
 * What a time or event wait armed at `now` waits for, resolved without opening a pause.
 * Its due rule is `workflowWaitDue` and its outcome is `waitResult`.
 */
export function armTimedWait(
  nodeId: string,
  condition: TimedWaitCondition,
  now: Date,
  sources: TemplateSources,
  inputs: Record<string, JsonValue> | undefined
) {
  const waitingSince = now.toISOString();
  switch (condition.kind) {
    case 'duration':
      return {
        kind: 'time',
        waitingSince,
        resumeAt: new Date(now.getTime() + condition.durationMs).toISOString(),
      } as const;
    case 'until': {
      const timestamp = renderUntil(nodeId, condition.timestamp, sources, inputs);
      return {
        kind: 'time',
        waitingSince,
        resumeAt: new Date(Date.parse(timestamp)).toISOString(),
      } as const;
    }
    case 'event': {
      const event = substituteWaitMessage(condition.event, sources, inputs).trim();
      if (event === '') {
        throw new Error(`Wait node '${nodeId}' resolved 'event' to an empty string`);
      }
      return {
        kind: 'event',
        event,
        waitingSince,
        resumeAt: new Date(now.getTime() + condition.deadlineMs).toISOString(),
      } as const;
    }
  }
}

/** The `until:` timestamp after substitution, refused unless it is a valid timestamp. */
function renderUntil(
  nodeId: string,
  timestamp: string,
  sources: TemplateSources,
  inputs: Record<string, JsonValue> | undefined
): string {
  const inputsName = parseWholeInputsRef(timestamp);
  let rendered: string;
  if (inputsName !== undefined) {
    if (!inputs || !Object.hasOwn(inputs, inputsName)) {
      throw new Error(`Wait node '${nodeId}' references unknown input '$INPUTS.${inputsName}'`);
    }
    rendered = canonicalValueText(inputs[inputsName]);
  } else {
    rendered = substituteNodeOutputRefs(timestamp, sources.nodeOutputs, sources.loopBodyScopes);
  }
  if (!isoTime().safeParse(rendered).success) {
    throw new Error(
      `Wait node '${nodeId}' has an invalid 'until' timestamp after substitution: '${rendered}'`
    );
  }
  return rendered;
}

type EventWait = Pick<
  Extract<WorkflowNodeWaitContext, { kind: 'event' }>,
  'kind' | 'waitingSince' | 'event' | 'signaledAt' | 'payload'
>;
type AttentionWait = Pick<
  Extract<WorkflowNodeWaitContext, { kind: 'attention' }>,
  'kind' | 'waitingSince' | 'answer' | 'answeredVia'
>;
type OtherWait = Pick<
  Exclude<WorkflowNodeWaitContext, { kind: 'event' | 'attention' }>,
  'kind' | 'waitingSince'
>;

/** How a wait that completes at `now` ended. For a time or event wait it is the node's output. */
export function waitResult(now: Date, wait: EventWait | AttentionWait | OtherWait) {
  const expired =
    wait.kind === 'event'
      ? wait.signaledAt === undefined
      : wait.kind === 'attention' && isAttentionExpiry(wait);
  return {
    status: expired ? 'expired' : 'satisfied',
    waited_ms: Math.max(0, now.getTime() - Date.parse(wait.waitingSince)),
    ...(wait.kind === 'event'
      ? {
          event: wait.event,
          ...(wait.payload !== undefined ? { payload: wait.payload } : {}),
        }
      : {}),
  } as const;
}
