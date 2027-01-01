/**
 * How the CLI words one start that waits, its id the one its run will have: queued
 * (`queuedStartLines`) or to be prepared (`waitingStartLines` words either). `workflow restart`,
 * `workflow run`, the by-id reads (`run-target`) and `workflow wait --item` all take it from here,
 * so they say the same. What the start waits for is core's text (`waitLines`), which the console
 * prints too; the lines here name the start and the commands that act on it.
 */
import type {
  HeldUnpreparedStart,
  QueuedStart,
  WaitingStartRead,
} from '@archon/core/workflows/waiting-start-read';
import { namedId, waitLines } from '@archon/core/workflows/waiting-start-text';
import {
  inspectStartCommand,
  type StartName,
  startSubject,
  startText,
  withdrawCommand,
} from '@archon/workflows/start-commands';

export function queuedStartLines(queued: QueuedStart): string[] {
  const { request } = queued;
  return [
    `Workflow run ${namedId(request.id, request.launch.run.workflow_name)} is queued and has not started.`,
    ...waitLines({ kind: 'queued', ...queued }),
    `Withdraw this start: ${withdrawCommand({ startId: request.id })}`,
  ];
}

function unpreparedStartLines(unprepared: HeldUnpreparedStart): string[] {
  const { startId, workflow, start } = unprepared;
  const name = { startId, receiptId: start.receiptId, bindingId: start.bindingId };
  return [
    `${startSubject(name)} (${workflow ?? 'an unreadable workflow'}) waits to be prepared and has not started.`,
    ...waitLines({ kind: 'pending', ...unprepared }),
    `Read where it stands: ${inspectStartCommand(name)}`,
    `Withdraw this start: ${withdrawCommand(name)}`,
  ];
}

/** A start that waits, as it was read, in words. Its JSON is core's (`waitingStartDocument`). */
export const waitingStartLines = (start: WaitingStartRead): string[] =>
  start.kind === 'pending' ? unpreparedStartLines(start) : queuedStartLines(start);

/** A start as text names it (`startText`), with the workflow it starts. */
export const startLabel = (workflow: string | null, start: StartName): string =>
  `${startText(start)} (${workflow ?? 'an unreadable workflow'})`;
