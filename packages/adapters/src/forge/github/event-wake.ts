/** What an event wakes, by a binding's `wake`: read here from the event, resolved by the engine. */
import { eventRepo, eventSubject, type ForgeEvent, readForgeEventField } from '@archon/forge';
import type { MappingFault } from '@archon/workflows/schemas/mapping-fault';
import type { BindingWake } from '@archon/workflows/schemas/resource-start';
import { githubRemoteAliases } from './api';
import type { GitHubSourceBinding } from './binding-reads';

/**
 * The wake a binding hands the engine as configured, with its `about` field's value, the issue or
 * pull request the event names, if any, and the event's repository with GitHub's declared remote
 * aliases. A wake about `branch.name` is about that branch (`{ branch }`) and meets only a wait
 * about it; any other field, `pr.head.branch` included, stays text. The plugin compares nothing:
 * whether the wake meets a wait, and what the waiting run carries, is the engine's to resolve.
 */
export function wakeOf(
  wake: NonNullable<GitHubSourceBinding['wake']>,
  event: ForgeEvent
): { wake: BindingWake } | { reason: string; fault: MappingFault } {
  const { workflow, about: aboutField, ...carried } = wake;
  const about = readForgeEventField(event, aboutField.field);
  const subject = eventSubject(event);
  if (typeof about === 'string' && about !== '')
    return {
      wake: {
        ...carried,
        workflowName: workflow,
        about: aboutField.field === 'branch.name' ? { branch: about } : about,
        repo: eventRepo(event),
        remoteAliases: Object.fromEntries(githubRemoteAliases),
        ...(subject && { subject }),
      },
    };
  const { field } = aboutField;
  return about === undefined || about === null || about === ''
    ? {
        reason: `Wake: field '${field}' is missing`,
        fault: { kind: 'wake', field, problem: 'missing' },
      }
    : {
        reason: `Wake: field '${field}' is not text`,
        fault: { kind: 'wake', field, problem: 'unusable' },
      };
}
