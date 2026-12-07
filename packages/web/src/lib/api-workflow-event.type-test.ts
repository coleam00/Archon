import type { components } from './api.generated';

type WorkflowEventType = components['schemas']['WorkflowEventType'];

export function workflowEventTypeChecks(): void {
  const known: WorkflowEventType = 'node_completed';
  // @ts-expect-error a type the engine does not write
  const unknown: WorkflowEventType = 'node_teleported';
  void known;
  void unknown;
}
