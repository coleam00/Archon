/**
 * How large an item run's change is at the clean commit its checkout ended on (#6261),
 * measured once when the run completes or fails. Recording it then keeps an item read free of git,
 * survives a deleted worktree, and keeps an old run's size from changing when a branch moves.
 *
 * The size is the change's own diff over its landing branch: from the merge base of the end
 * commit with the landing branch to the end commit, what a pull request to that branch shows.
 * A merge of the landing branch into the change adds nothing to it, and a run on a checkout
 * another run left needs no base of its own: the merge base is a property of the commit.
 */
import { landingBranchRef } from '@archon/git';
import { createLogger } from '@archon/paths';
import type { ExecutionContext } from '@archon/provider-contract';
import { runGit, sampleCheckout } from './checkout-observation';
import type { WorkflowConfig } from './deps';
import { resolveRunRemote } from './run-dispatch';
import { resultCommitFromSample } from './run-result';
import { type ChangeSize, recordedChangeSize } from './schemas/change-size';
import type { WorkflowRun } from './schemas/workflow-run';

let cachedLog: ReturnType<typeof createLogger> | undefined;
function getLog(): ReturnType<typeof createLogger> {
  if (!cachedLog) cachedLog = createLogger('workflow.change-size');
  return cachedLog;
}

type SizedRun = Pick<WorkflowRun, 'id' | 'item_id'>;

/** Where a run's change is measured: its checkout and the landing branch it resolved. */
export interface ChangeLanding {
  cwd: string;
  /** `$BASE_BRANCH` as the run resolved it; empty when it resolved none. */
  baseBranch: string;
  config: Pick<WorkflowConfig, 'remote'>;
}

/** Why a change was not measured; the measure records it and stores no size. */
export type ChangeUnmeasured =
  | 'no_landing_branch'
  | 'ambiguous_remote'
  | 'landing_ref'
  | 'merge_base'
  | 'merged_beyond_landing'
  | 'git';

export type ChangeMeasure =
  | { kind: 'measured'; size: ChangeSize }
  | { kind: 'unmeasured'; reason: ChangeUnmeasured; code?: number };

/**
 * The change at `endCommit` against its merge base with the run's landing branch, read where
 * the run's worktree was cut from it (`landingBranchRef`). Never a size from another base: it
 * is unmeasured when the run resolved no landing branch, several remotes leave its remote
 * ambiguous, the landing ref is missing, the two share no commit, or the change merged a
 * commit the landing ref does not hold. That last one is a ref behind the landing commits the
 * change merged (fetched without updating it), which would count them as the change's own; a
 * merge of another branch reads the same and is unmeasured too. Throws on a git error.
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

  // Each merge in the change lists itself and then its parents; the first parent is the
  // change's own line, the rest are what it merged.
  const merges = await git(['rev-list', '--merges', '--parents', `${ref}..${endCommit}`]);
  if (merges.code !== 0) return unmeasured('git', merges.code);
  const merged = merges.stdout
    .toString('utf8')
    .split('\n')
    .flatMap(line => line.trim().split(' ').slice(2))
    .filter(commit => commit !== '');
  if (merged.length > 0) {
    const beyond = await git(['rev-list', '--max-count=1', ...merged, `^${ref}`]);
    if (beyond.code !== 0) return unmeasured('git', beyond.code);
    if (beyond.stdout.toString('utf8').trim() !== '') return unmeasured('merged_beyond_landing');
  }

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
 * run has no item, its checkout ended on no clean commit, or the change is unmeasured, whose
 * reason is logged. Never throws.
 */
export async function measureChangeSize(
  run: SizedRun,
  landing: ChangeLanding,
  endCommit: string | null
): Promise<ChangeSize | null> {
  if (run.item_id === null || endCommit === null) return null;
  try {
    const measure = await measureChange(landing, endCommit);
    if (measure.kind === 'measured') return measure.size;
    getLog().info(
      { workflowRunId: run.id, reason: measure.reason, code: measure.code },
      'workflow.change_size_unavailable'
    );
    return null;
  } catch (error) {
    getLog().warn({ err: error, workflowRunId: run.id }, 'workflow.change_size_failed');
    return null;
  }
}

/**
 * The size of a failing run's change. A build can commit before a later node fails: the
 * failed run still ended at that commit. Only an item run pays for the checkout sample.
 */
export async function measureFailedChangeSize(
  run: SizedRun,
  landing: ChangeLanding,
  execContext: ExecutionContext
): Promise<ChangeSize | null> {
  if (run.item_id === null) return null;
  const ended = resultCommitFromSample(await sampleCheckout(landing.cwd, execContext));
  return measureChangeSize(run, landing, ended.held ? ended.commit : null);
}

/** The size a run's row recorded when it ended, for a reader: an unreadable one reads as none. */
export function readChangeSize(run: WorkflowRun): ChangeSize | null {
  try {
    return recordedChangeSize(run);
  } catch (error) {
    getLog().warn({ err: error, workflowRunId: run.id }, 'workflow.change_size_unreadable');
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
