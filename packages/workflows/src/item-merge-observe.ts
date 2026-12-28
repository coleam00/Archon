/**
 * A run's end (including a launch failure) reads the merge of its item's change from the
 * forge and records a merge it reports, whatever merged it: `pr.merge`, `gh pr merge`, the
 * forge's web UI or a merge queue. It only reads, through the typed `resolve` and `pr.view`
 * operations: `pr.view` reports whether the pull request merged, its merge commit and its
 * merge time, with no comparison against its base branch, which may be gone. When the item
 * has no recorded change URL yet and the run carries `metadata.checkout_handoff` with a
 * project remote, it falls back to looking up the pull request on `checkout_handoff.branch`
 * in the project's repository (`selector.kind: 'head'`, `state: 'any'`), accepting it only
 * when the hand-off's source run (`checkout_handoff.runId`) belongs to this item and the
 * pull request merged after that run started. It records through `recordForgeMerge`, the
 * rule `pr.merge` records with.
 * A change the forge reports open, or closed without merging, records nothing.
 */
import { createLogger } from '@archon/paths';
import type { CliForgeResponse } from '@archon/forge';
import { recordForgeMerge, type ForgeMergeFacts, type ForgeMergeRecord } from './item-merge-record';
import { readArchonCliCommand } from '@archon/paths/cli-command';
import { RUN_GITHUB_IDENTITY_HANDOFF_ENV } from '@archon/paths/github-token-env';
import { forgeThroughCli, type ForgeCliAnswer, type ForgeCliContext } from './run-forge-access';
import {
  CHECKOUT_HANDOFF_METADATA_KEY,
  checkoutHandoffRunMetadataSchema,
  type CheckoutHandoffRunMetadata,
} from './schemas/start-checkout';
import type { IWorkflowStore } from './store';
import type { WorkflowRun } from './schemas/workflow-run';

let cachedLog: ReturnType<typeof createLogger> | undefined;
function getLog(): ReturnType<typeof createLogger> {
  if (!cachedLog) cachedLog = createLogger('workflow.item-merge-observe');
  return cachedLog;
}

/** How the run reaches the forge, or why it cannot. */
export type ItemMergeForge = ForgeCliContext | { unavailable: string };

/** The run fields merge observation reads. */
export type ObserveItemMergeRun = Pick<WorkflowRun, 'id' | 'item_id'> & {
  metadata?: WorkflowRun['metadata'];
};

/** Optional project context for observing a merge by `checkout_handoff.branch` when no change is recorded. */
export interface ObserveItemMergeOptions {
  /**
   * The project's registered repository URL, read only when the item has no recorded
   * change and the run carries `metadata.checkout_handoff.branch`.
   */
  remote?: () => Promise<string | null | undefined>;
}

export type ItemMergeStore = Pick<
  IWorkflowStore,
  | 'getItem'
  | 'getItemChange'
  | 'getItemMerge'
  | 'recordItemMerge'
  | 'getItemLanding'
  | 'recordItemLanding'
  | 'getWorkflowRun'
  | 'createWorkflowEvent'
>;

/** Why nothing was recorded for a change the forge may have merged. */
interface Unobserved {
  outcome: 'unobserved';
  reason: string;
  message?: string;
  change?: string;
}

type PrViewValue = NonNullable<
  Extract<Extract<CliForgeResponse, { ok: true }>['result'], { op: 'pr.view' }>['value']
>;

/**
 * Observe the merge of an ended run's item's change, reaching the forge as the run's own
 * script nodes do: `archon forge` through `ARCHON_CLI_COMMAND`, with `runEnv`, the env
 * those nodes run with, the identity handoff, which keeps the CLI's env files from
 * replacing the run's GitHub credential, and `WORKFLOW_ID`, so each read is audited on the
 * run. It runs in the run's checkout. `runEnv` is read only when the forge is.
 */
export function observeRunItemMerge(
  store: ItemMergeStore & Partial<Pick<IWorkflowStore, 'getCodebase'>>,
  run: ObserveItemMergeRun &
    Pick<WorkflowRun, 'working_path'> & { codebase_id?: WorkflowRun['codebase_id'] },
  runEnv: () => Promise<NodeJS.ProcessEnv>,
  options?: ObserveItemMergeOptions
): Promise<void> {
  const remote =
    options?.remote ??
    (async () =>
      run.codebase_id ? (await store.getCodebase?.(run.codebase_id))?.repository_url : null);
  return observeItemMerge(
    store,
    run,
    async () => {
      const cliCommand = readArchonCliCommand();
      if (cliCommand === undefined)
        return { unavailable: 'this host publishes no ARCHON_CLI_COMMAND for the forge' };
      const env = {
        ...(await runEnv()),
        [RUN_GITHUB_IDENTITY_HANDOFF_ENV]: '1',
        WORKFLOW_ID: run.id,
      };
      return { cliCommand, env, cwd: run.working_path ?? process.cwd() };
    },
    forgeThroughCli,
    { remote }
  );
}

/**
 * Observe the merge of the run's item's change. An item with no change (and no
 * `checkout_handoff.branch` with a project remote) makes no forge call, and neither does one
 * whose merge is on record with its landing branch, or is the merge of another change, so a
 * later observation of the same merge changes nothing. A merge of this change whose landing
 * is missing is read again, so the landing is filled. `forge` is asked only when the forge is
 * read. Never throws: what it could not do is an `item_merge_observed` event on the run, and
 * the next run end on the item tries again.
 */
export async function observeItemMerge(
  store: ItemMergeStore,
  run: ObserveItemMergeRun,
  forge: () => Promise<ItemMergeForge>,
  call: typeof forgeThroughCli = forgeThroughCli,
  options?: ObserveItemMergeOptions
): Promise<void> {
  const itemId = run.item_id;
  if (itemId === null) return;
  let change: string | undefined;
  try {
    const resolved = await resolveObservation(store, run, itemId, forge, call, options);
    if (resolved === null) return;
    change = resolved.change;
    const outcome: ForgeMergeRecord | Unobserved =
      'outcome' in resolved.read
        ? resolved.read
        : (
            await recordForgeMerge(store, resolved.item, resolved.read, {
              via: 'engine',
              fromRun: null,
            })
          ).outcome;
    await report(store, run.id, {
      ...(change === undefined ? {} : { change }),
      ...(typeof outcome === 'string' ? { outcome } : outcome),
    });
  } catch (error) {
    // The change is left out: a caller may have recorded anything there, and a log is not
    // where its contents belong.
    getLog().warn({ err: error, workflowRunId: run.id }, 'item_merge_observe_failed');
    // The event write is what failed when the store is down; the log line above is then the
    // only evidence, and the run's end goes on to release what it holds.
    await report(store, run.id, {
      ...(change === undefined ? {} : { change }),
      outcome: 'unobserved',
      reason: 'error',
      message: error instanceof Error ? error.message : String(error),
    }).catch((reportError: unknown) => {
      getLog().warn(
        { err: reportError, workflowRunId: run.id },
        'item_merge_observe_report_failed'
      );
    });
  }
}

type ItemRow = NonNullable<Awaited<ReturnType<ItemMergeStore['getItem']>>>;

interface ResolvedObservation {
  item: ItemRow;
  change: string | undefined;
  read: ForgeMergeFacts | Unobserved;
}

/** Decide whether to read the forge and return the observation to record/report, or null to skip. */
async function resolveObservation(
  store: ItemMergeStore,
  run: ObserveItemMergeRun,
  itemId: string,
  forge: () => Promise<ItemMergeForge>,
  call: typeof forgeThroughCli,
  options?: ObserveItemMergeOptions
): Promise<ResolvedObservation | null> {
  const recorded = await store.getItemChange(itemId);
  if (recorded === null) return resolveBranchObservation(store, run, itemId, forge, call, options);
  if ('type' in recorded) {
    await report(store, run.id, { outcome: 'unobserved', reason: recorded.reason });
    return null;
  }
  const change = recorded.change;
  if (await alreadyObserved(store, itemId, change)) return null;
  const item = await store.getItem(itemId);
  if (item === null) return null;
  const read = await readMerge(change, await forge(), call);
  return read === 'not_merged' ? null : { item, change, read };
}

async function resolveBranchObservation(
  store: ItemMergeStore,
  run: ObserveItemMergeRun,
  itemId: string,
  forge: () => Promise<ItemMergeForge>,
  call: typeof forgeThroughCli,
  options?: ObserveItemMergeOptions
): Promise<ResolvedObservation | null> {
  const handoff = readHandoff(run);
  if (handoff === undefined || (await store.getItemMerge(itemId)) !== null) return null;
  const sourceRun = await store.getWorkflowRun(handoff.runId);
  if (sourceRun === null || sourceRun.item_id !== itemId) return null;
  const remote = await options?.remote?.();
  if (!remote) return null;
  const item = await store.getItem(itemId);
  if (item === null) return null;
  const read = await readMergeByBranch(
    remote,
    handoff.branch,
    sourceRun.started_at,
    await forge(),
    call
  );
  if (read === 'not_merged') return null;
  return { item, change: 'outcome' in read ? read.change : read.change, read };
}

async function alreadyObserved(
  store: ItemMergeStore,
  itemId: string,
  change: string
): Promise<boolean> {
  const merge = await store.getItemMerge(itemId);
  return (
    merge !== null &&
    ('type' in merge || merge.change !== change || (await store.getItemLanding(itemId)) !== null)
  );
}

/** The checkout hand-off recorded on `run`, or undefined when absent or unreadable. */
function readHandoff(run: ObserveItemMergeRun): CheckoutHandoffRunMetadata | undefined {
  const raw = run.metadata?.[CHECKOUT_HANDOFF_METADATA_KEY];
  if (raw === undefined) return undefined;
  const parsed = checkoutHandoffRunMetadataSchema.safeParse(raw);
  return parsed.success ? parsed.data : undefined;
}

/** The forge's facts of the change's merge, `not_merged` while it is open or closed unmerged. */
async function readMerge(
  change: string,
  forge: ItemMergeForge,
  call: typeof forgeThroughCli
): Promise<ForgeMergeFacts | Unobserved | 'not_merged'> {
  if ('unavailable' in forge)
    return { outcome: 'unobserved', reason: 'no_forge_path', message: forge.unavailable };
  const resolved = answered(await call('resolve', { remote: change, web: true }, forge));
  if ('outcome' in resolved) return resolved;
  if (resolved.op !== 'resolve') return invalidResponse('resolve');
  const subject = resolved.value;
  if (subject.kind !== 'resolved' || subject.subject?.kind !== 'pr')
    return {
      outcome: 'unobserved',
      reason: 'not_a_pull_request',
      message: 'the forge does not name the change as a pull request',
    };
  const ref = { repo: subject.repo, number: subject.subject.number };
  const viewed = answered(await call('pr.view', { selector: { kind: 'number', ref } }, forge));
  if ('outcome' in viewed) return viewed;
  if (viewed.op !== 'pr.view') return invalidResponse('pr.view');
  if (viewed.value === null)
    return {
      outcome: 'unobserved',
      reason: 'not_found',
      message: 'the forge finds no such pull request',
    };
  return extractMergeFacts(viewed.value);
}

/**
 * The forge's facts of a pull request opened from `branch` in the repository `remote`
 * resolves to, `not_merged` when no pull request exists, it is open or closed unmerged, or
 * it merged at or before `handoffRunStartedAt` (an older pull request from a reused branch
 * name).
 */
async function readMergeByBranch(
  remote: string,
  branch: string,
  handoffRunStartedAt: Date,
  forge: ItemMergeForge,
  call: typeof forgeThroughCli
): Promise<ForgeMergeFacts | Unobserved | 'not_merged'> {
  if ('unavailable' in forge)
    return { outcome: 'unobserved', reason: 'no_forge_path', message: forge.unavailable };
  const resolved = answered(await call('resolve', { remote }, forge));
  if ('outcome' in resolved) return resolved;
  if (resolved.op !== 'resolve') return invalidResponse('resolve');
  const subject = resolved.value;
  if (subject.kind !== 'resolved')
    return {
      outcome: 'unobserved',
      reason: 'no_forge_plugin',
      message: "no forge plugin resolves the project's remote",
    };
  const { repo } = subject;
  const viewed = answered(
    await call(
      'pr.view',
      { selector: { kind: 'head', repo, headRepo: repo, head: branch, state: 'any' } },
      forge
    )
  );
  if ('outcome' in viewed) return viewed;
  if (viewed.op !== 'pr.view') return invalidResponse('pr.view');
  if (viewed.value === null || viewed.value.pr.state !== 'merged') return 'not_merged';
  if (!mergedAfterHandoffRunStarted(viewed.value, handoffRunStartedAt)) return 'not_merged';
  return extractMergeFacts(viewed.value);
}

/**
 * Whether a merged pull request's merge time is strictly later than `handoffRunStartedAt`.
 * Returns true when `merged_at` is absent so `extractMergeFacts` still reports `no_merge_time`
 * rather than silently treating a plugin missing timestamps as unmerged.
 */
function mergedAfterHandoffRunStarted(view: PrViewValue, handoffRunStartedAt: Date): boolean {
  const mergedAt = view.timestamps?.merged_at;
  if (!mergedAt) return true;
  const mergedMs = Date.parse(mergedAt);
  const startedMs = handoffRunStartedAt.getTime();
  return Number.isFinite(mergedMs) && Number.isFinite(startedMs) && mergedMs > startedMs;
}

function extractMergeFacts(view: PrViewValue): ForgeMergeFacts | Unobserved | 'not_merged' {
  const { pr, timestamps, merge_commit } = view;
  if (pr.state !== 'merged') return 'not_merged';
  // The host does not invent a time the forge did not give.
  if (!timestamps?.merged_at)
    return {
      change: pr.url,
      outcome: 'unobserved',
      reason: 'no_merge_time',
      message: `the forge plugin reported no merge time. ${UPDATE_PLUGIN}`,
    };
  // The first merge recorded is kept, so a merge without its commit could never be completed.
  if (!merge_commit)
    return {
      change: pr.url,
      outcome: 'unobserved',
      reason: 'no_merge_commit',
      message: `the forge plugin reported no merge commit. ${UPDATE_PLUGIN}`,
    };
  return { change: pr.url, commit: merge_commit, at: timestamps.merged_at, branch: pr.base };
}

const UPDATE_PLUGIN =
  'Update the forge plugin: find its id with `archon plugin list`, then run `archon plugin update <id>`.';

function answered(
  answer: ForgeCliAnswer
): Extract<CliForgeResponse, { ok: true }>['result'] | Unobserved {
  if ('unanswered' in answer)
    return { outcome: 'unobserved', reason: 'unanswered', message: answer.unanswered };
  const { response } = answer;
  if (!response.ok)
    return { outcome: 'unobserved', reason: response.error.kind, message: response.error.message };
  return response.result;
}

function invalidResponse(op: string): Unobserved {
  return {
    outcome: 'unobserved',
    reason: 'invalid_response',
    message: `the forge did not answer ${op}`,
  };
}

async function report(
  store: ItemMergeStore,
  runId: string,
  data: {
    change?: string;
    outcome: ForgeMergeRecord | 'unobserved';
    reason?: string;
    message?: string;
  }
): Promise<void> {
  await store.createWorkflowEvent({
    workflow_run_id: runId,
    event_type: 'item_merge_observed',
    data,
  });
}
