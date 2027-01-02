/**
 * An operator's start (`runStart`): the receipt it writes. Like a restart's, it is one matched
 * binding on this host, and the host that drains it prepares and admits it like any other
 * resource start (`resource-start-host`): the drain is the only place a start is admitted.
 */
import { createHash, randomUUID } from 'node:crypto';
import { commitOf, toRepoPath } from '@archon/git';
import type { JsonValue } from '@archon/workflows/output-ref';
import {
  OPERATOR_START_BINDING_ID,
  OPERATOR_START_SOURCE_ACTOR,
  type CheckoutHandoff,
  type ResourceStartBindingIntent,
  type SourceReceiptAcceptance,
  withCheckoutFrom,
} from '@archon/workflows/schemas/resource-start';
import { START_RESOURCE_PREFIX } from '@archon/workflows/schemas/resource-name';
import type { StartOverrides } from '@archon/workflows/schemas/start-overrides';
import type { WorkflowRun } from '@archon/workflows/schemas/workflow-run';
import type { IWorkflowStore } from '@archon/workflows/store';
import { resolveWorkflowAdoption } from '../operations/workflow-adoption';
import type { Codebase } from '../schemas/codebase';
import type { IWorkflowHostStore } from './host-store';

/** What an operator's start records, once its project, caller and continuation are resolved. */
export interface OperatorStart {
  /** The id the start and its run get, which the folder of its files is named for. */
  startId: string;
  hostId: string;
  runAsUserId: string;
  /** The project's checkout: where the start works, and reads its workflows unless `discoveryCwd`. */
  cwd: string;
  /**
   * A local checkout the start reads its workflow from instead, as it is (`archon workflow
   * try`): the drain refuses a workflow that does not come from it (`resolveBindingWorkflow`).
   */
  discoveryCwd: string | undefined;
  workflowName: string;
  inputs: Record<string, JsonValue>;
  isolation: ResourceStartBindingIntent['launch']['isolation'];
  itemKey: string | undefined;
  /** The checkout an adoption continues, when the adopted run left one. */
  checkoutFrom: CheckoutHandoff | undefined;
  /** The pull request whose head the start works on, in a worktree of its own (`pr_head`). */
  checkoutPr: ResourceStartBindingIntent['checkoutPr'];
  startOverrides: StartOverrides;
}

/**
 * The receipt that starts `start`: one matched binding. Its resource is a slot of its own
 * (`START_RESOURCE_PREFIX`), so it waits behind nothing, as a hand start of a workflow that
 * declares no `resource:` takes no slot; a declared `resource:` replaces it at preparation
 * (`preparedBindingStart`), so it counts against that slot as every start of the workflow does.
 */
export function operatorStart(start: OperatorStart): SourceReceiptAcceptance {
  const id = randomUUID();
  const binding: ResourceStartBindingIntent = {
    bindingId: OPERATOR_START_BINDING_ID,
    bindingRevision: null,
    hostId: start.hostId,
    runAsUserId: start.runAsUserId,
    resource: `${START_RESOURCE_PREFIX}${id}`,
    overlap: 'queue',
    launch: {
      cwd: start.cwd,
      workflowName: start.workflowName,
      inputs: start.inputs,
      isolation: start.isolation,
      ...(start.discoveryCwd === undefined ? {} : { discoveryCwd: start.discoveryCwd }),
    },
    ...(start.checkoutPr === undefined ? {} : { checkoutPr: start.checkoutPr }),
    startOverrides: start.startOverrides,
  };
  return {
    receipt: {
      id,
      sourceInstanceId: OPERATOR_START_SOURCE_ACTOR,
      deliveryId: null,
      contentDigest: createHash('sha256').update(id).digest('hex'),
      receivedAt: new Date().toISOString(),
      occurredAt: null,
      sourceActor: { source: OPERATOR_START_SOURCE_ACTOR, id },
      ...(start.itemKey === undefined ? {} : { itemKey: start.itemKey }),
    },
    outcome: 'matched',
    startIds: { [OPERATOR_START_BINDING_ID]: start.startId },
    // An older binary reads no hand-off, so the launch names its branch for it.
    bindings: [withCheckoutFrom(binding, start.checkoutFrom)],
  };
}

/**
 * Where an adoption of `run` works, by the lane adoption resolves (`resolveWorkflowAdoption`,
 * which refuses with `WorkflowAdoptionError`): in place for a run that ran in place, a fresh
 * worktree for one that released a clean worktree, else the run's checkout handed on at its
 * branch's tip, which the drain's `continue` lane takes up as a restart's hand-off is.
 */
export async function adoptionCheckout(
  deps: {
    store: Pick<IWorkflowStore, 'getWorkflowRun'>;
    isolation: Pick<IWorkflowHostStore['isolation'], 'findLatestByCodebaseAndWorkingPath'>;
  },
  run: WorkflowRun,
  codebase: Pick<Codebase, 'id' | 'default_cwd' | 'kind'>
): Promise<
  { isolation: OperatorStart['isolation']; checkoutFrom?: CheckoutHandoff } | { refused: string }
> {
  const { lane } = await resolveWorkflowAdoption({
    adoptedRunId: run.id,
    deps: {
      getRun: id => deps.store.getWorkflowRun(id),
      findEnvironmentByPath: (...args) =>
        deps.isolation.findLatestByCodebaseAndWorkingPath(...args),
    },
    codebaseId: codebase.id,
    codebasePath: codebase.default_cwd,
    codebaseKind: codebase.kind,
  });
  if (lane.kind === 'in-place') return { isolation: { kind: 'in-place' } };
  if (lane.kind === 'fresh-worktree') return { isolation: { kind: 'default' } };
  const branch =
    lane.kind === 'reuse-worktree' ? lane.environment.branch_name : lane.taskBranch.branch;
  let commit: string | undefined;
  try {
    commit = await commitOf(toRepoPath(codebase.default_cwd), `refs/heads/${branch}`);
  } catch (error) {
    return {
      refused: `Branch '${branch}' of run '${run.id}' could not be read: ${(error as Error).message}`,
    };
  }
  if (commit === undefined)
    return {
      refused: `Branch '${branch}' of run '${run.id}' names no commit in ${codebase.default_cwd}.`,
    };
  return {
    isolation: { kind: 'worktree', branch },
    checkoutFrom: { runId: run.id, branch, commit },
  };
}
