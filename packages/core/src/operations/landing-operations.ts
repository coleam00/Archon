/**
 * Recording the branch an item's change lands on (`archon landing record`): the
 * implementation of its declaration in `./operator-declarations`. Every fresh run on the
 * item, and on an item `part_of` it that records none, is then cut from that branch and
 * proposes against it. Recording alone does not check the remote: a work order may record
 * its branch before it exists, and each run checks it when it starts. With `from` the
 * operation first creates the branch on the project's remote from that start point, leaving
 * a branch that already exists where it is; a failed create records nothing.
 */
import { InvalidBaseBranchError, validateBranchName } from '@archon/git';
import { FileStoreUnsupportedError } from '@archon/workflows/file-store';
import { itemLandingSchema } from '@archon/workflows/schemas/item-landing';
import type { IWorkflowStore } from '@archon/workflows/store';
import { z } from 'zod';
import { loadStoreSelection } from '../config/store-selection';
import {
  createdLandingBranchSchema,
  createLandingBranch,
  LandingBranchCreateError,
  type CreatedLandingBranch,
} from '../workflows/item-landing';
import type { Codebase } from '../schemas/codebase';
import { InvalidCodebaseDefaultCwdError } from '../utils/codebase-path';
import type { IWorkflowHostStore } from '../workflows/host-store';
import type { RegisteredProjectRef } from './attention-queue';
import { itemAct } from './item-act';
import {
  inputInvalidRefusalSchema,
  operationOver,
  refusalSet,
  type RefusedOutcome,
} from './operation';
import { operatorDeclarations } from './operator-declarations';
import { notPermittedRefusalSchema } from './run-authorization';
import {
  itemTargetSchema,
  projectAmbiguousRefusalSchema,
  projectTargetRefusalKinds,
  resolveTargetProject,
  unknownProjectRefusalSchema,
  type RunTargetDeps,
} from './run-target';

export type LandingDeps = RunTargetDeps & {
  /** Creating a branch uses the project's checkout, so its row is read with the path validated. */
  runTargets: { codebases: Pick<IWorkflowHostStore['codebases'], 'getCodebase'> };
  landings: { store: Pick<IWorkflowStore, 'recordItemLanding' | 'getWorkflowRun'> };
};

export const landingRecordRefusals = refusalSet({
  name: 'LandingRecordRefusal',
  schema: z.discriminatedUnion('code', [
    /** Only the operator or an admin may record one: a landing reaches every later run on the item. */
    notPermittedRefusalSchema,
    unknownProjectRefusalSchema,
    projectAmbiguousRefusalSchema,
    inputInvalidRefusalSchema,
    /** The start point names no commit in the project; nothing was created or recorded. */
    z.object({ code: z.literal('unknown_start_point'), message: z.string() }),
    /** The branch could not be created on the project's remote; nothing was recorded. */
    z.object({ code: z.literal('create_failed'), message: z.string() }),
  ]),
  kinds: {
    not_permitted: 'forbidden',
    ...projectTargetRefusalKinds,
    input_invalid: 'invalid',
    unknown_start_point: 'invalid',
    create_failed: 'failed',
  },
  described: {
    forbidden: 'Only the operator or an admin may record a landing branch',
    unknown: 'No project matches the target',
    invalid:
      'The project name is shared by several projects, the branch is not a valid branch name, the start point names no commit, or the input is not a project, an item and a branch',
    failed:
      "The branch could not be created on the project's remote: the project has no usable registered checkout or no remote, or the push failed; nothing was recorded",
  },
});

export const landingResultSchema = z.object({
  /** The landing as recorded, replacing any the item had. */
  landing: itemLandingSchema,
  item: z.object({ projectKey: z.string(), key: z.string() }),
  /** What creating the branch did; null when no start point was given. */
  create: createdLandingBranchSchema.nullable(),
});

/** A create that failed, with what it says was done. */
type CreateRefusal = RefusedOutcome<{
  code: 'unknown_start_point' | 'create_failed';
  message: string;
}>;

/**
 * Create `branch` on the remote of `project`'s checkout from `from`, or the refusal saying
 * why not.
 */
async function createBranch(
  deps: LandingDeps,
  project: RegisteredProjectRef,
  branch: string,
  from: string
): Promise<{ ok: true; create: CreatedLandingBranch } | CreateRefusal> {
  // The file store cannot record a landing, so refuse before the push changes the remote.
  if ((await loadStoreSelection()) === 'files') throw new FileStoreUnsupportedError('items');
  let codebase: Codebase | null;
  try {
    codebase = await deps.runTargets.codebases.getCodebase(project.codebaseId);
  } catch (error) {
    if (!(error instanceof InvalidCodebaseDefaultCwdError)) throw error;
    return landingRecordRefusals.refuse({
      code: 'create_failed',
      message: `${error.message} Nothing was created or recorded.`,
    });
  }
  if (codebase === null)
    return landingRecordRefusals.refuse({
      code: 'create_failed',
      message: `Project ${project.name} has no registered checkout to create '${branch}' in. Nothing was created or recorded.`,
    });
  try {
    return { ok: true, create: await createLandingBranch(codebase, branch, from) };
  } catch (error) {
    if (!(error instanceof LandingBranchCreateError)) throw error;
    return landingRecordRefusals.refuse({
      code: error.problem === 'start_point' ? 'unknown_start_point' : 'create_failed',
      message: `${error.message} Nothing was recorded.`,
    });
  }
}

const operation = operationOver<LandingDeps>();

/** Record the branch an item lands on, writing the item on first use, as a start does. */
const landingRecord = operation(operatorDeclarations.landingRecord, {
  input: itemTargetSchema.extend({
    branch: z.string().min(1),
    from: z
      .string()
      .min(1)
      .optional()
      .describe(
        "Create the branch on the project's remote from this commit or branch (origin/main for that remote's tip) before recording it; a branch the remote already has is left where it is"
      ),
  }),
  result: landingResultSchema,
  refusals: {
    set: landingRecordRefusals,
    codes: [
      'unknown_project',
      'project_ambiguous',
      'input_invalid',
      'unknown_start_point',
      'create_failed',
    ],
  },
  run: async (deps, input, actor, via) => {
    const { store } = deps.landings;
    // Everything the record would refuse is checked before the push, so a create never
    // leaves a pushed branch that the record then rejects.
    try {
      await validateBranchName(input.branch);
    } catch (error) {
      if (!(error instanceof InvalidBaseBranchError)) throw error;
      return landingRecordRefusals.refuse({
        code: 'input_invalid',
        message: `'${input.branch}' is not a valid branch name.`,
      });
    }
    const target = await resolveTargetProject(deps.runTargets.codebases, input.project);
    if (!target.ok) return landingRecordRefusals.refuse(target.refusal);
    const { project } = target;
    const { fromRun } = await itemAct(store, actor, via);
    let create: CreatedLandingBranch | null = null;
    if (input.from !== undefined) {
      const created = await createBranch(deps, project, input.branch, input.from);
      if (!created.ok) return created;
      create = created.create;
    }
    const landing = await store.recordItemLanding({
      projectKey: project.key,
      key: input.item,
      branch: input.branch,
      fromRun,
    });
    return {
      ok: true,
      result: { landing, item: { projectKey: project.key, key: input.item }, create },
    };
  },
});

/** The landing operations; each is an entry on the operator table. */
export const landingOperationEntries = { landingRecord } as const;
