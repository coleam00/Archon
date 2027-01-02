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
import { recordForgeMerge, type ForgeMergeFacts, type ForgeMergeRecord } from './item-merge-record';
import { readArchonCliCommand } from '@archon/paths/cli-command';
import {
  GIT_CREDENTIAL_ENV_KEY,
  RUN_GITHUB_IDENTITY_HANDOFF_ENV,
} from '@archon/paths/github-token-env';
import {
  mergeFactsOf,
  pullRequestAt,
  viewPullRequest,
  type AskForge,
  type Failed,
  type PullRequestView,
} from './pull-request-read';
import { forgeThroughCli, type ForgeCliContext } from './run-forge-access';
import { ENGINE_RECORD_SURFACE } from './schemas/record-surface';
import { readCheckoutHandoff } from './schemas/start-checkout';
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
  | 'listItemPullRequests'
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

/**
 * Observe the merge of an ended run's item's change, reaching the forge as the run's own
 * script nodes do: `archon forge` through `ARCHON_CLI_COMMAND`, with `runEnv`, the env
 * those nodes run with, the identity handoff, which keeps the CLI's env files from
 * replacing the run's GitHub credential, and `WORKFLOW_ID`, so each read is audited on the
 * run. The git credential is this process's own, because the run's is refused once the run
 * has ended. It runs in the run's checkout. `runEnv` is read only when the forge is.
 */
export function observeRunItemMerge(
  store: ItemMergeStore & Pick<IWorkflowStore, 'getCodebase'>,
  run: ObserveItemMergeRun & Pick<WorkflowRun, 'working_path' | 'codebase_id'>,
  runEnv: () => Promise<NodeJS.ProcessEnv>
): Promise<void> {
  const remote = async () =>
    run.codebase_id === null ? null : (await store.getCodebase(run.codebase_id))?.repository_url;
  return observeItemMerge(
    store,
    run,
    async () => {
      const cliCommand = readArchonCliCommand();
      if (cliCommand === undefined)
        return { unavailable: 'this host publishes no ARCHON_CLI_COMMAND for the forge' };
      const env = {
        ...(await runEnv()),
        [GIT_CREDENTIAL_ENV_KEY]: process.env[GIT_CREDENTIAL_ENV_KEY],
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
 * whose change already reads as merged and, when that is the item's first merge, has its
 * landing branch, so a later observation of the same merge changes nothing. A first merge whose
 * landing is missing is read again, so the landing is filled. `forge` is asked only when the forge is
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
              via: ENGINE_RECORD_SURFACE,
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
  // Recorded under the item's own text for the change, so the store knows it as that change.
  return read === 'not_merged' ? null : { item, change, read: { ...read, change } };
}

async function resolveBranchObservation(
  store: ItemMergeStore,
  run: ObserveItemMergeRun,
  itemId: string,
  forge: () => Promise<ItemMergeForge>,
  call: typeof forgeThroughCli,
  options?: ObserveItemMergeOptions
): Promise<ResolvedObservation | null> {
  const handoff = readCheckoutHandoff({ id: run.id, metadata: run.metadata });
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
  return { item, change: read.change, read };
}

async function alreadyObserved(
  store: ItemMergeStore,
  itemId: string,
  change: string
): Promise<boolean> {
  const merge = await store.getItemMerge(itemId);
  if (merge === null) return false;
  if ('type' in merge) return true;
  if (merge.change === change) return (await store.getItemLanding(itemId)) !== null;
  // The item's first merge is an earlier change's: this one's may still be to record.
  return (await store.listItemPullRequests([itemId])).get(itemId)?.merged === true;
}

/** The run's way to the forge, or why it has none. */
function askerOf(forge: ItemMergeForge, call: typeof forgeThroughCli): AskForge | Unobserved {
  if ('unavailable' in forge)
    return { outcome: 'unobserved', reason: 'no_forge_path', message: forge.unavailable };
  return async ({ op, ...request }) => {
    const answer = await call(op, request, forge);
    if ('unanswered' in answer)
      return { failure: { kind: 'unanswered', message: answer.unanswered } };
    const { response } = answer;
    return response.ok ? { result: response.result } : { failure: response.error };
  };
}

const unobserved = ({ failure }: Failed): Unobserved => ({
  outcome: 'unobserved',
  reason: failure.kind,
  message: failure.message,
});

/** The forge's facts of the change's merge, `not_merged` while it is open or closed unmerged. */
async function readMerge(
  change: string,
  forge: ItemMergeForge,
  call: typeof forgeThroughCli
): Promise<ForgeMergeFacts | Unobserved | 'not_merged'> {
  const ask = askerOf(forge, call);
  if ('outcome' in ask) return ask;
  const ref = await pullRequestAt(ask, change);
  if ('failure' in ref) return unobserved(ref);
  const found = await viewPullRequest(ask, ref);
  return 'failure' in found ? unobserved(found) : extractMergeFacts(found.view);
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
  const ask = askerOf(forge, call);
  if ('outcome' in ask) return ask;
  const resolved = await ask({ op: 'resolve', remote });
  if ('failure' in resolved) return unobserved(resolved);
  if (resolved.result.op !== 'resolve') return invalidResponse('resolve');
  const subject = resolved.result.value;
  if (subject.kind !== 'resolved')
    return {
      outcome: 'unobserved',
      reason: 'no_forge_plugin',
      message: "no forge plugin resolves the project's remote",
    };
  const { repo } = subject;
  const viewed = await ask({
    op: 'pr.view',
    selector: { kind: 'head', repo, headRepo: repo, head: branch, state: 'any' },
  });
  if ('failure' in viewed) return unobserved(viewed);
  if (viewed.result.op !== 'pr.view') return invalidResponse('pr.view');
  if (viewed.result.value === null) return 'not_merged';
  const facts = extractMergeFacts(viewed.result.value);
  if (facts === 'not_merged' || 'outcome' in facts) return facts;
  return Date.parse(facts.at) > handoffRunStartedAt.getTime() ? facts : 'not_merged';
}

function extractMergeFacts(view: PullRequestView): ForgeMergeFacts | Unobserved | 'not_merged' {
  if (view.pr.state !== 'merged') return 'not_merged';
  const facts = mergeFactsOf(view);
  return 'failure' in facts ? { change: view.pr.url, ...unobserved(facts) } : facts;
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
