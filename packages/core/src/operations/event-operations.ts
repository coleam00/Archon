/**
 * The event operation: list the install's event sources and bindings by project, the fire-only
 * bindings with their command, and the watchers that run them (`readEvents`). It is the
 * implementation of its declaration in `./operator-declarations`; the operator table holds it.
 *
 * There is no operation that changes them: a source names a module that is run, so an edit is
 * the machine's operator's, by `archon event` or in the file itself.
 */
import { z } from 'zod';
import {
  type EventsRead,
  eventsReadSchema,
  readEvents,
  type EventsReadDeps,
} from '../workflows/events-read';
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

/** One project's bindings, and those that may be its: nothing says which project they serve. */
const ofProject = (projects: EventsRead['projects'], id: string): EventsRead['projects'] =>
  projects.flatMap(entry => {
    if (entry.project !== null) return entry.project.id === id ? [entry] : [];
    const unplaced = entry.events.filter(({ cwd }) => cwd === null);
    return unplaced.length === 0 ? [] : [{ project: null, events: unplaced, fires: [] }];
  });

/** Anyone may read what the install watches; with `project`, what is or may be that project's. */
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
          : { ...read, projects: ofProject(read.projects, resolved.project.codebaseId) },
    };
  },
});

/** The event operation; an entry on the operator table. */
export const eventOperationEntries = { eventList } as const;
