/**
 * The facts about one run that its row does not hold: which runs took it over, which it started,
 * where its checkout is and on which branch, and which run asked for it. Every surface that shows
 * one run reads them here. Each throws when its read fails, and the surface decides what that costs
 * its view.
 */
import { existsSync } from 'node:fs';
import { withObservedOwners } from '@archon/workflows/attention-queue';
import type { RequestingRun } from '@archon/workflows/run-document';
import { refusedStartItems } from '@archon/workflows/queue-items-without-run';
import type { RefusedStartQueueItem } from '@archon/workflows/attention-queue';
import { readRunNeeds, type RunNeeds } from '@archon/workflows/run-needs';
import {
  readResourceStartReceiptId,
  requestingRun,
} from '@archon/workflows/schemas/resource-start';
import type { WorkflowRun } from '@archon/workflows/schemas/workflow-run';
import type { RunOwnerObservation } from '@archon/workflows/schemas/workflow-run-listing';
import type { IWorkflowStore } from '@archon/workflows/store';
import type { WorkflowStoreReader } from '@archon/workflows/store-reader';
import { type SubRun, subRunsOf } from '@archon/workflows/sub-runs';
import { attentionQueueSource } from '../operations/attention-queue';
import type { WorkflowHostRecordsReader } from './host-store';

/** Every run that adopted or replaced `run`, in any project, newest first. */
export function readContinuingRuns(
  store: Pick<IWorkflowStore, 'findAdoptingRuns'>,
  run: Pick<WorkflowRun, 'id'>
): Promise<WorkflowRun[]> {
  return store.findAdoptingRuns(run.id);
}

/** Every run that `run` started directly, finished or not. */
export async function readSubRuns(
  store: Pick<IWorkflowStore, 'findChildRuns'>,
  run: Pick<WorkflowRun, 'id'>
): Promise<SubRun[]> {
  return subRunsOf(await store.findChildRuns(run.id));
}

/** Where `run` works, and whether that directory is there now. */
export function runCheckoutPath(run: Pick<WorkflowRun, 'working_path'>): {
  path: string | null;
  exists: boolean;
} {
  const path = run.working_path;
  return { path, exists: path !== null && existsSync(path) };
}

/**
 * The branch of the active isolation record for `run`'s checkout; null when none is. Attention
 * names the branch of a removed worktree too (`attentionQueueSource`); this says what is there.
 */
export async function readRunBranch(
  isolation: Pick<WorkflowHostRecordsReader['isolation'], 'listByCodebase'>,
  run: Pick<WorkflowRun, 'codebase_id' | 'working_path'>
): Promise<string | null> {
  if (run.codebase_id === null || run.working_path === null) return null;
  const records = await isolation.listByCodebase(run.codebase_id);
  return records.find(record => record.working_path === run.working_path)?.branch_name ?? null;
}

/** The run and node that asked for `run`'s start, from the receipt that started it; else null. */
export async function readRequestingRun(
  store: Pick<IWorkflowStore, 'getStartReceipt'>,
  run: Pick<WorkflowRun, 'metadata'>
): Promise<RequestingRun | null> {
  const receiptId = readResourceStartReceiptId(run.metadata);
  if (receiptId === undefined) return null;
  return requestingRun((await store.getStartReceipt(receiptId))?.sourceActor ?? null);
}

/**
 * The refused starts that the failure of `run` caused and attention lists by themselves: those its
 * own stop does not show, and that nothing has answered. None for a run that did not fail or is on
 * no item: a completed run's stop records every start its end caused that was refused.
 */
export async function readRefusedStartsOf(
  store: Pick<IWorkflowStore, 'getItem' | 'listRefusedStarts' | 'getItemPriority'>,
  run: Pick<WorkflowRun, 'id' | 'status' | 'item_id'>
): Promise<RefusedStartQueueItem['start'][]> {
  if (run.status !== 'failed' || run.item_id === null) return [];
  const item = await store.getItem(run.item_id);
  if (item === null) return [];
  const listed = await refusedStartItems(store, item.key);
  return listed.map(({ start }) => start).filter(start => start.causedBy?.runId === run.id);
}

/**
 * What `run` needs, by attention's own read, for a surface that already observed its owner. Unlike
 * the facts above it never throws: a failed read is its `unread`.
 */
export function readNeedsOf(
  store: WorkflowStoreReader,
  isolation: WorkflowHostRecordsReader['isolation'],
  run: WorkflowRun,
  owner: RunOwnerObservation | null
): Promise<RunNeeds> {
  const source = attentionQueueSource(store, isolation);
  return readRunNeeds(withObservedOwners(source, new Map([[run.id, owner]])), run);
}
