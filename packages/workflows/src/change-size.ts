/**
 * How large an item run's change is at the clean commit its checkout ended on (#6261),
 * measured once when the run completes or fails. Recording it then keeps an item read free of git,
 * survives a deleted worktree, and keeps an old run's size from changing when a branch moves.
 *
 * The size is the change's own diff over its landing branch: from the merge base of the end
 * commit with the landing branch to the end commit, what a pull request to that branch shows.
 * A merge of the landing branch into the change adds nothing to it, and a run on a checkout
 * another run left needs no base of its own: the merge base is a property of the commit.
 *
 * A run that declares `mutates_checkout: false` and works in its project's own folder has no
 * change to measure: the commits there are not the item's, and a size would replace the
 * build's where the item's newest one is shown.
 */
import { tellOperator } from '@archon/paths/operator-warning';
import { landingBranchRef } from '@archon/git';
import { createLogger } from '@archon/paths';
import type { ExecutionContext } from '@archon/provider-contract';
import { sameCheckout } from './checkout-keys';
import { runGit, sampleCheckout } from './checkout-observation';
import type { WorkflowConfig } from './deps';
import { resolveRunRemote } from './run-remote';
import { resultCommitFromSample } from './run-result';
import { type ChangeSize, recordedChangeSize } from './schemas/change-size';
import type { WorkflowRun } from './schemas/workflow-run';
import type { IWorkflowStore } from './store';

let cachedLog: ReturnType<typeof createLogger> | undefined;
function getLog(): ReturnType<typeof createLogger> {
  if (!cachedLog) cachedLog = createLogger('workflow.change-size');
  return cachedLog;
}

type SizedRun = Pick<WorkflowRun, 'id' | 'item_id' | 'codebase_id'>;

/** Where a run's change is measured: its checkout and the landing branch it resolved. */
export interface ChangeLanding {
  cwd: string;
  /** `$BASE_BRANCH` as the run resolved it; empty when it resolved none. */
  baseBranch: string;
  config: Pick<WorkflowConfig, 'remote'>;
}

/** What tells whether the commits at a run's checkout are its item's change. */
export interface RunCheckout extends ChangeLanding {
  /** False when the run's workflow declares `mutates_checkout: false`. */
  mutatesCheckout: boolean;
  deps: { store: Pick<IWorkflowStore, 'getCodebase'> };
}

/** Why a change was not measured; the measure records it and stores no size. */
export type ChangeUnmeasured =
  'no_landing_branch' | 'ambiguous_remote' | 'landing_ref' | 'merge_base' | 'git';

export type ChangeMeasure =
  | { kind: 'measured'; size: ChangeSize }
  | { kind: 'unmeasured'; reason: ChangeUnmeasured; code?: number };

/**
 * The change at `endCommit` against its merge base with the run's landing branch, read where
 * the run's worktree was cut from it (`landingBranchRef`). The landing branch is read as last
 * fetched: no fetch happens here, so a terminal write needs no network or credentials. Every
 * fetch Archon makes, and `git fetch <remote> <branch>` in a clone whose refspec covers the
 * branch, updates that ref; landing commits merged from a fetch that left it behind (a fetch by
 * URL) count as the change's own. Never a size from another base: it is unmeasured when the
 * run resolved no landing branch, several remotes leave its remote ambiguous, the landing ref
 * is missing, or the two share no commit. Throws on a git error.
 */
export async function measureChange(
  landing: ChangeLanding,
  endCommit: string
): Promise<ChangeMeasure> {
  const unmeasured = (reason: ChangeUnmeasured, code?: number): ChangeMeasure => ({
    kind: 'unmeasured',
    reason,
    ...(code === undefined ? {} : { code }),
  });
  if (landing.baseBranch === '') return unmeasured('no_landing_branch');
  const remote = await resolveRunRemote(landing.config, landing.cwd);
  if (remote.kind === 'ambiguous') return unmeasured('ambiguous_remote');
  const ref = landingBranchRef(remote.kind === 'remote' ? remote.name : null, landing.baseBranch);
  const git = (args: string[]) => runGit(landing.cwd, args);

  const known = await git(['rev-parse', '--verify', '--quiet', `${ref}^{commit}`]);
  if (known.code !== 0) return unmeasured('landing_ref', known.code);
  const mergeBase = await git(['merge-base', ref, endCommit]);
  if (mergeBase.code !== 0) return unmeasured('merge_base', mergeBase.code);
  const base = mergeBase.stdout.toString('utf8').trim();

  const diff = await git([
    'diff',
    '--numstat',
    '-z',
    '--find-renames',
    '--no-ext-diff',
    '--no-textconv',
    '--ignore-submodules=none',
    base,
    endCommit,
  ]);
  if (diff.code !== 0) return unmeasured('git', diff.code);
  return {
    kind: 'measured',
    size: { base, commit: endCommit, ...sumNumstat(diff.stdout.toString('utf8')) },
  };
}

/**
 * The size an item run records when it ends: `measureChange` at the clean commit it ended on.
 * Only a run of an item is measured: nothing else reads the size. Null, never zeros, when the
 * run has no item, its checkout ended on no clean commit, it has no change of its own
 * (`hasNoChangeOfItsOwn`), or the change is unmeasured, whose reason is logged. Never throws.
 */
export async function measureChangeSize(
  run: SizedRun,
  checkout: RunCheckout,
  endCommit: string | null
): Promise<ChangeSize | null> {
  if (run.item_id === null || endCommit === null) return null;
  try {
    if (await hasNoChangeOfItsOwn(run, checkout)) return null;
    const measure = await measureChange(checkout, endCommit);
    if (measure.kind === 'measured') return measure.size;
    getLog().info(
      { workflowRunId: run.id, reason: measure.reason, code: measure.code },
      'workflow.change_size_unavailable'
    );
    return null;
  } catch (error) {
    getLog().warn({ err: error, workflowRunId: run.id }, 'workflow.change_size_failed');
    tellOperator(
      `The size of run ${run.id}'s change could not be measured: ${(error as Error).message}`
    );
    return null;
  }
}

/** Whether a run that declares `mutates_checkout: false` works in its project's own folder. */
async function hasNoChangeOfItsOwn(
  run: SizedRun,
  { mutatesCheckout, cwd, deps }: RunCheckout
): Promise<boolean> {
  if (mutatesCheckout || run.codebase_id === null) return false;
  const project = await deps.store.getCodebase(run.codebase_id);
  return project !== null && sameCheckout(cwd, project.default_cwd);
}

/**
 * The size of a failing run's change. A build can commit before a later node fails: the
 * failed run still ended at that commit. Only an item run pays for the checkout sample.
 */
export async function measureFailedChangeSize(
  run: SizedRun,
  checkout: RunCheckout,
  execContext: ExecutionContext
): Promise<ChangeSize | null> {
  if (run.item_id === null) return null;
  const ended = resultCommitFromSample(await sampleCheckout(checkout.cwd, execContext));
  return measureChangeSize(run, checkout, ended.held ? ended.commit : null);
}

/** The size a run's row recorded when it ended, for a reader: an unreadable one reads as none. */
export function readChangeSize(run: WorkflowRun): ChangeSize | null {
  try {
    return recordedChangeSize(run);
  } catch (error) {
    getLog().warn({ err: error, workflowRunId: run.id }, 'workflow.change_size_unreadable');
    tellOperator(`The size of run ${run.id}'s change cannot be read: ${(error as Error).message}`);
    return null;
  }
}

/**
 * Sum `git diff --numstat -z --find-renames` output. A file is `<added>\t<removed>\t<path>`
 * ended by NUL; a rename leaves the path empty and its old and new paths follow as two more
 * NUL-ended fields. A binary file reports `-` for both counts.
 */
function sumNumstat(output: string): Pick<ChangeSize, 'files' | 'added' | 'removed'> {
  const fields = output.split('\0');
  let files = 0;
  let added = 0;
  let removed = 0;
  for (let index = 0; index < fields.length; index++) {
    const field = fields[index];
    if (field === undefined || field === '') continue;
    const parts = field.split('\t');
    const [add, remove] = parts;
    if (parts.length === 3 && parts[2] === '') index += 2;
    files++;
    if (add !== '-') added += Number(add);
    if (remove !== '-') removed += Number(remove);
  }
  return { files, added, removed };
}
