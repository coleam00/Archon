/**
 * The event operation: list the install's event sources and bindings by project, the fire-only
 * bindings with their command, and the watchers that run them (`readEvents`). It is the
 * implementation of its declaration in `./operator-declarations`; the operator table holds it.
 *
 * There is no operation that changes them: a source names a module that is run, so an edit is
 * the machine's operator's, by `archon event` or in the file itself.
 */
import { z } from 'zod';
import { eventsReadSchema, readEvents, type EventsReadDeps } from '../workflows/events-read';
import { inputInvalidRefusalSchema, operationOver, refusalSet } from './operation';
import { operatorDeclarations } from './operator-declarations';
import {
  projectAmbiguousRefusalSchema,
  projectTargetRefusalKinds,
  resolveTargetProject,
  unknownProjectRefusalSchema,
  type RunTargetDeps,
} from './run-target';

export const eventListRefusals = refusalSet({
  name: 'EventListRefusal',
  schema: z.discriminatedUnion('code', [
    unknownProjectRefusalSchema,
    projectAmbiguousRefusalSchema,
    inputInvalidRefusalSchema,
  ]),
  kinds: { ...projectTargetRefusalKinds, input_invalid: 'invalid' },
  described: {
    unknown: 'No project matches the target',
    invalid: 'The project name is shared by several projects, or the input does not fit',
  },
});

/** What the event list reads besides the install's own files. */
export interface EventDeps {
  events: EventsReadDeps;
  runTargets: Pick<RunTargetDeps['runTargets'], 'codebases'>;
}

/** Anyone may read what the install watches; with `project`, only that project's bindings. */
const eventList = operationOver<EventDeps>()(operatorDeclarations.eventList, {
  input: z.strictObject({ project: z.string().min(1).optional() }),
  result: eventsReadSchema,
  refusals: { set: eventListRefusals, codes: ['unknown_project', 'project_ambiguous'] },
  run: async ({ events, runTargets: { codebases } }, { project }) => {
    const resolved =
      project === undefined ? undefined : await resolveTargetProject(codebases, project);
    if (resolved !== undefined && !resolved.ok) return eventListRefusals.refuse(resolved.refusal);
    const read = await readEvents(events);
    return {
      ok: true,
      result:
        resolved === undefined
          ? read
          : {
              ...read,
              projects: read.projects.filter(
                entry => entry.project?.id === resolved.project.codebaseId
              ),
            },
    };
  },
});

/** The event operation; an entry on the operator table. */
export const eventOperationEntries = { eventList } as const;
