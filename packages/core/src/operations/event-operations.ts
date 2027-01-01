/**
 * The event operation: list the install's event sources, bindings, clock rules and attention
 * rules by project, the fire-only bindings with their command, and the watchers that run them
 * (`readEvents`). It is the implementation of its declaration in `./operator-declarations`; the operator table holds it.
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
  projectTargetRefusals,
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
  byCode: {
    ...projectTargetRefusals,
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
    return unplaced.length === 0
      ? []
      : [{ project: null, events: unplaced, clocks: [], attention: [], fires: [] }];
  });

/** Anyone may read what the install watches; with `project`, what is or may be that project's. */
const eventList = operationOver<EventDeps>()(operatorDeclarations.eventList, {
  input: z.strictObject({
    project: z
      .string()
      .min(1)
      .optional()
      .describe("Only this project's bindings, by id, name or key"),
  }),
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
