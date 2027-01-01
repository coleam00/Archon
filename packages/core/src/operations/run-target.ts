/**
 * The target of a run operation: one run by id, or an item with an explicit choice of its one
 * matching run or each of them. Every run entry on the operator table (cancel, abandon, pause,
 * resume, restart and end-turn) takes this input and resolves it here, so the
 * target, its refusals, and which of an item's runs a verb applies to have one owner.
 * Restart and end-turn take the same target without `all` (`runTargetByRunSchema`,
 * `runTargetByItemSchema`).
 *
 * It also owns how an operation names one item, `itemTargetSchema`: every item operation takes
 * it, as a run target by item extends it.
 *
 * This module also owns the refusals for a project or item an operator names, for every
 * operation that names one (projects, holds, item config and the attention feed too): their
 * schemas, their kinds and meanings, and the unknown- and ambiguous-project refusal values, and
 * the one lookup that answers with them (`resolveProjectClaim`), so one decision has one code,
 * one shape and one message.
 *
 * The engine never chooses between runs: an item with no matching run, or several without
 * `all`, is refused with its runs listed.
 */
import { readItemRuns } from '@archon/workflows/item-read';
import type { ProjectRef } from '@archon/workflows/project-ref';
import {
  itemKeySchema,
  type WorkflowItem,
  type WorkflowRun,
} from '@archon/workflows/schemas/workflow-run';
import type { IWorkflowStore } from '@archon/workflows/store';
import { withdrawCommand } from '@archon/workflows/start-commands';
import { z } from 'zod';
import type { IWorkflowHostStore } from '../workflows/host-store';
import {
  endedStartText,
  missingStartField,
  type NamedRun,
  readNamedRun,
} from '../workflows/start-state';
import {
  ambiguousProjectNameMessage,
  resolveProjectReference,
  unknownProjectMessage,
} from '../services/project-reference';
import type { Codebase } from '../schemas/codebase';
import { projectRefForCodebase, type RegisteredProjectRef } from './attention-queue';
import type { DeclaredRefusal } from './operation';
import { operatorDeclarations } from './operator-declarations';

/** A run named by its exact id. */
export const runTargetByRunSchema = z.strictObject({ run: z.string().min(1) });

/**
 * One item, named by its project (project id, project name or project key) and its key: the
 * target every item operation takes, with its flags in `ITEM_TARGET` (`./operator-declarations/item-target`).
 * The project resolves with `resolveTargetProject`, which refuses a project no codebase is
 * registered as. Whether a key that names no item is refused (`unknownItemRefusal`) or written
 * is each operation's own rule: a ruling writes it.
 */
export const itemTargetSchema = z.strictObject({
  project: z.string().min(1),
  item: itemKeySchema,
});

/**
 * An item target: without `all`, the item's one matching run; with it, each matching run.
 * Its fields are described as a run operation takes them, beside `run`.
 */
export const runTargetByItemSchema = itemTargetSchema.extend({
  project: itemTargetSchema.shape.project.describe(
    'With item: the project the item is in, by id, name or key'
  ),
  item: itemTargetSchema.shape.item.describe('Instead of run: the item whose run to act on'),
  all: z
    .literal(true)
    .optional()
    .describe("With item: act on each of the item's matching runs, not only one"),
});

export const runTargetSchema = z.union([runTargetByRunSchema, runTargetByItemSchema], {
  error:
    'Name one run with run, or one item with project and item, and all: true for each of its runs.',
});
export type RunTarget = z.infer<typeof runTargetSchema>;

/** A run an item refusal lists, for the operator to choose from. */
export const targetRunSchema = z.object({
  id: z.string(),
  workflow: z.string(),
  status: z.string(),
  startedAt: z.string(),
});
export type TargetRun = z.infer<typeof targetRunSchema>;

/** A project an ambiguous-project refusal lists, to name one by id. */
export const targetProjectSchema = z.object({ id: z.string(), name: z.string() });

/**
 * Why a named project or item names nothing to act on. Each operation that names one composes
 * these into its own refusal set, with {@link projectTargetRefusals} and
 * {@link itemTargetRefusals}.
 */
export const unknownProjectRefusalSchema = z.object({
  code: z.literal('unknown_project'),
  message: z.string(),
});
export const projectAmbiguousRefusalSchema = z.object({
  code: z.literal('project_ambiguous'),
  message: z.string(),
  candidates: z.array(targetProjectSchema),
});
export const unknownItemRefusalSchema = z.object({
  code: z.literal('unknown_item'),
  message: z.string(),
});

export const projectTargetRefusals = {
  unknown_project: {
    kind: 'unknown',
    meaning: 'No registered project matches the one named.',
  },
  project_ambiguous: {
    kind: 'invalid',
    meaning: 'Several projects match the one named. candidates lists them; name one by its id.',
  },
} as const satisfies Record<
  z.infer<typeof unknownProjectRefusalSchema | typeof projectAmbiguousRefusalSchema>['code'],
  DeclaredRefusal
>;

export const itemTargetRefusals = {
  unknown_item: { kind: 'unknown', meaning: 'The project has no item with this key.' },
} as const satisfies Record<z.infer<typeof unknownItemRefusalSchema>['code'], DeclaredRefusal>;

/** The refusal for a project spec that names no project. */
export function unknownProjectRefusal(spec: string): z.infer<typeof unknownProjectRefusalSchema> {
  return { code: 'unknown_project', message: unknownProjectMessage(spec) };
}

/** The refusal for a project spec that `candidates` all match, by name or key. */
export function projectAmbiguousRefusal(
  spec: string,
  candidates: readonly { id: string; name: string }[]
): z.infer<typeof projectAmbiguousRefusalSchema> {
  return {
    code: 'project_ambiguous',
    message: ambiguousProjectNameMessage(spec, candidates),
    candidates: candidates.map(({ id, name }) => ({ id, name })),
  };
}

export const runTargetRefusalSchemas = [
  z.object({ code: z.literal('unknown_run'), message: z.string() }),
  unknownProjectRefusalSchema,
  projectAmbiguousRefusalSchema,
  unknownItemRefusalSchema,
  z.object({
    code: z.literal('item_unreadable'),
    message: z.string(),
    runIds: z.array(z.string()),
  }),
  z.object({ code: z.literal('no_run'), message: z.string(), runs: z.array(targetRunSchema) }),
  z.object({
    code: z.literal('several_runs'),
    message: z.string(),
    runs: z.array(targetRunSchema),
  }),
] as const;
export type RunTargetRefusal = z.infer<(typeof runTargetRefusalSchemas)[number]>;

export const runTargetRefusals = {
  unknown_run: {
    kind: 'unknown',
    meaning:
      'No run has this id. It may be the id of a start that still waits; the message then says how to withdraw it.',
  },
  ...projectTargetRefusals,
  ...itemTargetRefusals,
  item_unreadable: {
    kind: 'conflict',
    meaning:
      'A run of the item cannot be read, so which run to act on is not known. runIds lists the unreadable ones; name a run by its id instead.',
  },
  no_run: {
    kind: 'conflict',
    meaning: "No run of the item is in a state this operation acts on. runs lists the item's runs.",
  },
  several_runs: {
    kind: 'conflict',
    meaning:
      'Several runs of the item match. runs lists them; name one by its id, or ask for all where the operation takes it.',
  },
} as const satisfies Record<RunTargetRefusal['code'], DeclaredRefusal>;

export interface RunTargetDeps {
  runTargets: {
    store: Pick<
      IWorkflowStore,
      'getWorkflowRun' | 'getItemRuns' | 'findStart' | 'getResourceStartRequest' | 'getStartReceipt'
    >;
    codebases: Pick<IWorkflowHostStore['codebases'], 'listCodebaseClaims'>;
  };
}

/** Why a project spec names no one registered project. */
export type ProjectTargetRefusal = Extract<
  RunTargetRefusal,
  { code: 'unknown_project' | 'project_ambiguous' }
>;

type Refused<C extends RunTargetRefusal['code']> = {
  ok: false;
  refusal: Extract<RunTargetRefusal, { code: C }>;
};

export function targetRun(run: WorkflowRun): TargetRun {
  return {
    id: run.id,
    workflow: run.workflow_name,
    status: run.status,
    startedAt: run.started_at.toISOString(),
  };
}

/**
 * The registered project `spec` names by id, name or key ({@link resolveProjectReference}), as
 * its row is stored: a project whose stored path is broken, or that has no key, is still found,
 * so that it can be moved or removed.
 */
export async function resolveProjectClaim(
  codebases: RunTargetDeps['runTargets']['codebases'],
  spec: string
): Promise<{ ok: true; project: Codebase } | Refused<'unknown_project' | 'project_ambiguous'>> {
  const reference = resolveProjectReference(await codebases.listCodebaseClaims(), spec);
  if (reference.kind === 'not_found') return { ok: false, refusal: unknownProjectRefusal(spec) };
  if (reference.kind === 'ambiguous')
    return { ok: false, refusal: projectAmbiguousRefusal(spec, reference.candidates) };
  return { ok: true, project: reference.project };
}

/**
 * The project a target names by project id, project name or project key: always a
 * registered one ({@link resolveProjectClaim}). Admission registers a project before it writes an
 * item, so an item is only ever in a registered project, and a hold keeps starts in one; a key
 * with no codebase is a mistake, and acting on it would read as "no item", list attention as
 * empty, or write an item or hold nothing ever reads. Item operations, holds, attention and
 * their routes resolve `project` here, so a project that names nothing is refused the same way
 * everywhere.
 */
export async function resolveTargetProject(
  codebases: RunTargetDeps['runTargets']['codebases'],
  spec: string
): Promise<
  { ok: true; project: RegisteredProjectRef } | Refused<'unknown_project' | 'project_ambiguous'>
> {
  const claim = await resolveProjectClaim(codebases, spec);
  return claim.ok ? { ok: true, project: projectRefForCodebase(claim.project) } : claim;
}

/** The refusal for a key that names no item in `project`. */
export function unknownItemRefusal(
  project: ProjectRef,
  key: string
): z.infer<typeof unknownItemRefusalSchema> {
  return {
    code: 'unknown_item',
    message:
      `No item '${key}' in project ${project.name}. Check the item key and the project: ` +
      `${operatorDeclarations.itemList.name} lists the project's items in flight, and ` +
      `${operatorDeclarations.runList.name} its runs with the item each is on ` +
      '(on the CLI: `archon workflow items` and `archon workflow runs`).',
  };
}

/**
 * The item `key` names in `project` and every run of it, in start order. An unreadable run refuses
 * the whole item: it may be the run the verb applies to, and acting on the readable ones would
 * choose between runs.
 */
export async function readTargetItem(
  store: Pick<IWorkflowStore, 'getItemRuns'>,
  project: ProjectRef,
  key: string
): Promise<
  | { ok: true; item: WorkflowItem; runs: WorkflowRun[] }
  | Refused<'unknown_item' | 'item_unreadable'>
> {
  const found = await readItemRuns(store, project.key, key);
  if (found === null) return { ok: false, refusal: unknownItemRefusal(project, key) };
  if (found.degraded.length > 0) {
    const runIds = found.degraded.map(report => report.runId);
    return {
      ok: false,
      refusal: {
        code: 'item_unreadable',
        message:
          `Run(s) ${runIds.join(', ')} on item '${key}' could not be read, so the item's runs ` +
          'are not known. Name each run by its id instead.',
        runIds,
      },
    };
  }
  return { ok: true, item: found.item, runs: found.runs };
}

/**
 * A run verb as an item target reads it: which of the item's runs it applies to, by their
 * state or by what the engine lists for them, how a refusal names that state, and whether
 * the verb takes `all`, so a refusal of several runs offers it only where it exists.
 */
interface TargetVerb {
  applies: (run: WorkflowRun) => boolean | Promise<boolean>;
  /** A predicate: it completes "No run on item 'k' is …" and "2 runs on item 'k' are …". */
  statePhrase: string;
  takesAll: boolean;
}

/**
 * The runs of `runs` the verb applies to: exactly one, or each one with `all`. None, or
 * several without `all`, is refused with the runs listed.
 */
async function selectTargetRuns(
  runs: readonly WorkflowRun[],
  { applies, statePhrase, takesAll }: TargetVerb,
  { key, all }: { key: string; all?: boolean }
): Promise<{ ok: true; runs: WorkflowRun[] } | Refused<'no_run' | 'several_runs'>> {
  const matching: WorkflowRun[] = [];
  for (const run of runs) if (await applies(run)) matching.push(run);
  if (matching.length === 0)
    return {
      ok: false,
      refusal: {
        code: 'no_run',
        message:
          `No run on item '${key}' is ${statePhrase}, so there is nothing on it to act on. ` +
          'Its runs are listed with their states; name one by run id with the operation its state takes.',
        runs: runs.map(targetRun),
      },
    };
  if (matching.length > 1 && all !== true)
    return {
      ok: false,
      refusal: {
        code: 'several_runs',
        message:
          `${String(matching.length)} runs on item '${key}' are ${statePhrase}; ` +
          `name one by run id${takesAll ? ', or ask for all of them' : ''}.`,
        runs: matching.map(targetRun),
      },
    };
  return { ok: true, runs: matching };
}

/** Why `id` names no run, and which read lists the ids. */
export const unknownRunMessage = (id: string): string =>
  `No run has id '${id}'. Give the run's full id, not a prefix: ` +
  `${operatorDeclarations.runList.name} lists each run with it ` +
  '(on the CLI: `archon workflow runs --json`).';

/** The refusal of a read by an id that names no run, with how a start that had the id ended. */
export const unknownRunRefusalSchema = z.object({
  code: z.literal('unknown_run'),
  message: z.string(),
  /** How the start with this id ended, when one had it. */
  start: z.object({ status: z.string(), receiptId: z.string().nullable() }).optional(),
});

export const unknownRunRefusals = {
  unknown_run: {
    kind: 'unknown',
    meaning:
      'No run has this id. When a start had it, start and the message say how that start ended.',
  },
} as const satisfies Record<string, DeclaredRefusal>;

/** {@link unknownRunRefusalSchema} for `id`, which `named` found no run for. */
export function unknownRunRefusal(
  id: string,
  named: Extract<NamedRun, { kind: 'missing' }>
): z.infer<typeof unknownRunRefusalSchema> {
  return {
    code: 'unknown_run',
    message:
      named.start === undefined
        ? unknownRunMessage(id)
        : `No run has id '${id}'. ${endedStartText(named.start.state)}`,
    ...missingStartField(named),
  };
}

/**
 * The run `id` names. A start that still waits has an id and no run, so it is refused with what
 * withdraws it. That refusal comes before any permission check, so it says only where the start
 * of the caller's own id stands: no workflow, project, item or resource.
 */
async function resolveRunById(
  store: RunTargetDeps['runTargets']['store'],
  id: string
): Promise<{ ok: true; runs: WorkflowRun[] } | Refused<'unknown_run'>> {
  const unknown = (message: string): Refused<'unknown_run'> => ({
    ok: false,
    refusal: { code: 'unknown_run', message },
  });
  const named = await readNamedRun(store, id);
  switch (named.kind) {
    case 'run':
      return { ok: true, runs: [named.run] };
    case 'queued':
    case 'pending':
      return unknown(
        `Start '${id}' ${named.kind === 'queued' ? 'is queued' : 'waits to be prepared'} ` +
          'and has no run yet, so there is no run to act on. To keep it from running, withdraw it ' +
          `with ${operatorDeclarations.startWithdraw.name} (on the CLI: \`${withdrawCommand({ startId: id })}\`).`
      );
    case 'missing':
      return unknown(unknownRunMessage(id));
  }
}

/**
 * The runs a target names. By id, the run whatever its state ({@link resolveRunById}): the
 * operation decides what its state allows. By item, the item's runs `applies` accepts, chosen as
 * {@link selectTargetRuns} chooses.
 */
export async function resolveRunTarget(
  { runTargets }: RunTargetDeps,
  target: RunTarget,
  verb: TargetVerb
): Promise<{ ok: true; runs: WorkflowRun[] } | { ok: false; refusal: RunTargetRefusal }> {
  if ('run' in target) return resolveRunById(runTargets.store, target.run);
  const project = await resolveTargetProject(runTargets.codebases, target.project);
  if (!project.ok) return project;
  const item = await readTargetItem(runTargets.store, project.project, target.item);
  if (!item.ok) return item;
  return selectTargetRuns(item.runs, verb, { key: target.item, all: target.all });
}
