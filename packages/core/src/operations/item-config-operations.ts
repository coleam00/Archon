/**
 * Setting the run config items carry (`archon workflow config`): for one item, or for every
 * open item of a project. The implementation of its declaration in `./operator-declarations`;
 * the operator table holds it.
 *
 * It writes the item's record and nothing else, so it starts and cancels nothing. A start
 * after it runs on the new config (`itemStartConfig`). What already has its config keeps it,
 * and the result names each: a live run (it resumes on the config it started with), a queued
 * start (its launch was sealed when it queued) and a start being prepared now (it may have
 * read the config before the set).
 */
import { isAbsolute } from 'node:path';
import { readItemRuns } from '@archon/workflows/item-read';
import type { ProjectRef } from '@archon/workflows/project-ref';
import {
  itemRunConfigViewSchema,
  itemRunConfigView,
} from '@archon/workflows/schemas/item-run-config';
import { queuedItemStartSchema } from '@archon/workflows/schemas/resource-start';
import { isLiveRunStatus, type WorkflowItem } from '@archon/workflows/schemas/workflow-run';
import type { IWorkflowStore } from '@archon/workflows/store';
import { readItemState, type WorkOrderStore } from '@archon/workflows/work-order';
import { z } from 'zod';
import { loadWorkflowRunConfigFile, sealWorkflowRunConfig } from '../config/run-config';
import type { UserRole } from '../schemas/user';
import { itemAct } from './item-act';
import { inputInvalidRefusalSchema, operationOver, refusalSet } from './operation';
import { operatorDeclarations } from './operator-declarations';
import { authorizeRunAction } from './run-authorization';
import {
  projectAmbiguousRefusalSchema,
  resolveTargetProject,
  targetRun,
  targetRunSchema,
  unknownItemRefusal,
  unknownItemRefusalSchema,
  unknownProjectRefusalSchema,
  type RunTargetDeps,
} from './run-target';

export type ItemConfigDeps = RunTargetDeps & {
  itemConfig: {
    store: WorkOrderStore &
      Pick<
        IWorkflowStore,
        | 'getWorkflowRun'
        | 'getItemRuns'
        | 'listProjectItems'
        | 'recordItemRunConfigs'
        | 'listQueuedItemStarts'
        | 'listPreparingStarts'
      >;
    /** The role of a signed-in caller, for the operator-or-admin rule. */
    roleOf(userId: string): Promise<UserRole | undefined>;
  };
};

export const itemConfigRefusalSchema = z.discriminatedUnion('code', [
  /** Only the operator or an admin may change the config items run on. */
  z.object({ code: z.literal('not_permitted'), message: z.string() }),
  /** The config file does not read or is not a run config. Nothing was written. */
  z.object({ code: z.literal('config_invalid'), message: z.string() }),
  unknownProjectRefusalSchema,
  projectAmbiguousRefusalSchema,
  unknownItemRefusalSchema,
  inputInvalidRefusalSchema,
]);

export const itemConfigRefusals = refusalSet({
  name: 'ItemConfigRefusal',
  schema: itemConfigRefusalSchema,
  kinds: {
    not_permitted: 'forbidden',
    config_invalid: 'invalid',
    unknown_project: 'unknown',
    unknown_item: 'unknown',
    project_ambiguous: 'invalid',
    input_invalid: 'invalid',
  },
  described: {
    forbidden: 'Only the operator or an admin may change the config items run on',
    unknown: 'No project, or no item in it, matches the target',
    invalid:
      'The config file does not read as a run config, or the input is not a project, an optional item and an absolute path',
  },
});
const { refuse } = itemConfigRefusals;

export const setItemConfigInputSchema = z.strictObject({
  project: z.string().min(1),
  /** Without it, every open item of the project. */
  item: z.string().min(1).optional(),
  config: z.string().refine(isAbsolute, {
    message: 'config must be an absolute path: the file is read where the operation runs.',
  }),
});

/** What already has its config and keeps it: the item's live runs and its waiting starts. */
const keepsSchema = z.object({
  /** Pending, running or paused: each resumes on the config it started with. */
  runs: z.array(targetRunSchema),
  /** Queued with a sealed launch; `archon trigger withdraw <requestId>` and a new start replace it. */
  queued: z.array(queuedItemStartSchema.pick({ requestId: true, workflow: true })),
  /** Being prepared now, so it may have read the config before the set. */
  preparing: z.array(
    z.object({ receiptId: z.string(), bindingId: z.string(), workflow: z.string().nullable() })
  ),
});

export const setItemConfigResultSchema = z.object({
  /** Each item set, with its config as recorded and what keeps its own. */
  items: z.array(
    z.object({
      item: z.object({ projectKey: z.string(), key: z.string() }),
      runConfig: itemRunConfigViewSchema,
      keeps: keepsSchema,
    })
  ),
  /** Project target only: items whose state does not read, so whether they are open is unknown. Not set. */
  unread: z.array(z.object({ key: z.string() })),
});

/** The open items of `project`, and those whose state does not read. */
async function openItems(
  store: ItemConfigDeps['itemConfig']['store'],
  project: ProjectRef
): Promise<{ open: WorkflowItem[]; unread: WorkflowItem[] }> {
  const PAGE = 100;
  const found = { open: [] as WorkflowItem[], unread: [] as WorkflowItem[] };
  for (let after: string | null = null; ; ) {
    const page = await store.listProjectItems({
      projectKey: project.key,
      afterItemId: after,
      limit: PAGE,
    });
    for (const item of page) {
      const state = await readItemState(store, item);
      if (state === 'open') found.open.push(item);
      else if (state === 'unknown') found.unread.push(item);
    }
    if (page.length < PAGE) return found;
    after = page[page.length - 1].id;
  }
}

/** What on `item` keeps the config it has: its live runs, queued starts and preparations. */
async function keepsOf(
  store: ItemConfigDeps['itemConfig']['store'],
  item: WorkflowItem,
  preparing: Awaited<ReturnType<IWorkflowStore['listPreparingStarts']>>
): Promise<z.infer<typeof keepsSchema>> {
  const runs = (await readItemRuns(store, item.projectKey, item.key))?.runs ?? [];
  return {
    runs: runs.filter(run => isLiveRunStatus(run.status)).map(targetRun),
    queued: (await store.listQueuedItemStarts(item.id)).map(({ requestId, workflow }) => ({
      requestId,
      workflow,
    })),
    preparing: preparing
      .filter(start => start.item?.id === item.id)
      .map(({ receiptId, bindingId, workflow }) => ({ receiptId, bindingId, workflow })),
  };
}

const operation = operationOver<ItemConfigDeps>();

/** Set the run config of one item, or of every open item of a project. */
const itemConfigSet = operation(operatorDeclarations.itemConfigSet, {
  input: setItemConfigInputSchema,
  result: setItemConfigResultSchema,
  refusals: {
    set: itemConfigRefusals,
    codes: [
      'not_permitted',
      'config_invalid',
      'unknown_project',
      'project_ambiguous',
      'unknown_item',
    ],
  },
  run: async (deps, input, actor, via) => {
    const { store, roleOf } = deps.itemConfig;
    // The config decides which providers and accounts the items' runs spend, so no run's
    // starter may set it: only the operator or an admin.
    const role = actor.kind === 'user' ? await roleOf(actor.userId) : undefined;
    if (!authorizeRunAction(actor, null, role))
      return refuse({
        code: 'not_permitted',
        message:
          'Only an admin can change the config items run on. An operator can grant admin with `archon user role <user-id> admin`.',
      });
    let sealed;
    try {
      const loaded = await loadWorkflowRunConfigFile(input.config);
      sealed = sealWorkflowRunConfig(loaded.layer, loaded.source);
    } catch (error) {
      // The loader names the file and the keys it refuses, never their values.
      return refuse({ code: 'config_invalid', message: (error as Error).message });
    }
    const project = await resolveTargetProject(deps.runTargets.codebases, input.project);
    if (!project.ok) return refuse(project.refusal);
    let targets: { open: WorkflowItem[]; unread: WorkflowItem[] };
    if (input.item === undefined) targets = await openItems(store, project.project);
    else {
      // A key that names no item is refused, never written: a mistyped key makes no item.
      const found = await store.getItemRuns(project.project.key, input.item);
      if (found === null) return refuse(unknownItemRefusal(project.project, input.item));
      targets = { open: [found.item], unread: [] };
    }
    const recorded =
      targets.open.length === 0
        ? []
        : await store.recordItemRunConfigs({
            items: targets.open.map(({ projectKey, key }) => ({ projectKey, key })),
            config: sealed,
            ...(await itemAct(store, actor, via)),
          });
    const preparing = await store.listPreparingStarts();
    const items = [];
    for (const { item, record } of recorded)
      items.push({
        item: { projectKey: item.projectKey, key: item.key },
        runConfig: itemRunConfigView(record),
        keeps: await keepsOf(store, item, preparing),
      });
    return { ok: true, result: { items, unread: targets.unread.map(({ key }) => ({ key })) } };
  },
});

/** The item config operations; each is an entry on the operator table. */
export const itemConfigOperationEntries = { itemConfigSet } as const;
