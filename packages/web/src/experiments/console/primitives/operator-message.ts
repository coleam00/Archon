import { actorName } from '../lib/format';
import { isRecord, readString } from './event-data';

type EventData = Record<string, unknown>;

/** An operator's message to a running step: who sent it, its text, and what became of it. */
export function operatorMessageText(step: string | null, data: EventData): string {
  const fromRun = isRecord(data.fromRun)
    ? ` from node ${readString(data.fromRun, 'nodePath')} of run ${readString(data.fromRun, 'runId')}`
    : '';
  const sender = `${actorName(data.by, data.byProof) ?? 'an operator'} via ${readString(data, 'via')}${fromRun}`;
  return `Message to ${step ?? 'a step'} from ${sender}, ${operatorMessageState(data)}:\n${readString(data, 'text')}`;
}

function operatorMessageState(data: EventData): string {
  const state = readString(data, 'state');
  switch (state) {
    case 'requested':
      return 'recorded for delivery';
    case 'delivered':
      return 'handed to the agent';
    case 'not_delivered':
      return `not handed over (${undeliveredReason(data)})`;
    default:
      // A state a newer engine added is named as it was written.
      return state;
  }
}

function undeliveredReason(data: EventData): string {
  const reason = readString(data, 'reason');
  switch (reason) {
    case 'provider_refused':
      return `${readString(data, 'provider')} refused it: ${readString(data, 'error')}`;
    case 'turn_ended':
      return `the turn ended before ${readString(data, 'provider')} confirmed it`;
    case 'step_ended':
      return 'the step ended first';
    default:
      return reason;
  }
}
