import { createHash } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { cp, lstat, mkdir, readlink, unlink } from 'node:fs/promises';
import { dirname, resolve as resolvePath } from 'path';
import { isPathInside } from '@archon/paths';
import { execFileAsync } from '@archon/git';
import { withoutRepositorySelectors } from '@archon/git/archon-commit';
import type { ExecutionContext } from '@archon/provider-contract';
import { type DagNode, isExecNode, isAgentNode } from '../schemas';
import type { NodeExecutionResult } from '../node-record-serialization';
import { recordNodeState } from '../node-event-write';
import { finishNodeExecution } from '../node-execution';
import { logNotice } from '../logger';
import { readHead, runGit, text } from '../checkout-observation';
import type { RunLayersContext } from './run-context';
import { getLog } from './log';

/**
 * Absolute directories a run writes into by engine design (artifacts, state, logs).
 * Changes under them never count against a node's `mutates_checkout: false`
 * assertion (#2771) — extend here if another engine-write root appears. One that holds the
 * checkout itself is left out: a step's own copy of the checkout lies under the artifacts
 * directory, and everything in it counts.
 */
export function checkoutSnapshotExcludes({
  cwd,
  artifactsDir,
  stateDir,
  logDir,
}: Pick<RunLayersContext, 'cwd' | 'artifactsDir' | 'stateDir' | 'logDir'>): readonly string[] {
  return [artifactsDir, stateDir, logDir]
    .map(dir => resolvePath(dir))
    .filter(dir => !isInsideAny(resolvePath(cwd), [dir]));
}

export function isInsideAny(absPath: string, dirs: readonly string[]): boolean {
  return dirs.some(d => isPathInside(d, absPath, { includeRoot: true, lexical: true }));
}

type CheckoutContent =
  | { kind: 'file'; value: string }
  | { kind: 'symlink'; value: string }
  | { kind: 'missing' | 'other'; value: number };

interface CheckoutEntry {
  status: string;
  content: CheckoutContent;
  absolute: string;
}

type CheckoutSnapshot = ReadonlyMap<string, CheckoutEntry>;

/**
 * What a guarded node is held to: the checkout's dirty paths and what HEAD names. Each
 * half is `undefined` when it could not be read, and is then compared on its own: a
 * status too large to read must not hide a commit, nor a failed HEAD read a stray file.
 */
interface GuardObservation {
  paths: CheckoutSnapshot | undefined;
  head: HeadRef | undefined;
}

/**
 * A guarded node's pre-run observation and, when the run may clean up scratch, the
 * evidence `scratchOnly` needs to prove a path was absent before the node.
 */
interface GuardBaseline extends GuardObservation {
  /** `undefined` when cleanup is off or Git could not say: nothing is then scratch. */
  absence: { ignored: readonly string[] } | undefined;
}

/** What HEAD names: a commit (null when unborn) and a branch ref (null when detached). */
interface HeadRef {
  commit: string | null;
  branch: string | null;
}

/**
 * HEAD's commit and branch, or `undefined` when either read failed. `symbolic-ref -q`
 * exits 1 on a detached HEAD and 0 with the ref on a branch, born or not; any other
 * status is a failed read.
 */
async function readHeadRef(cwd: string): Promise<HeadRef | undefined> {
  const [head, symbolic] = await Promise.all([
    readHead(cwd),
    runGit(cwd, ['symbolic-ref', '-q', 'HEAD']),
  ]);
  if (head === undefined || (symbolic.code !== 0 && symbolic.code !== 1)) return undefined;
  return { commit: head.commit, branch: symbolic.code === 0 ? text(symbolic.stdout) : null };
}

/**
 * Git in the checkout at `cwd`, under the same policy as `readHeadRef`: inherited
 * repository selectors (a hook's `GIT_DIR`) are dropped, so paths and HEAD describe one
 * repository.
 */
function gitAt(cwd: string, args: string[]): Promise<{ stdout: string }> {
  return execFileAsync('git', args, {
    cwd,
    timeout: 10_000,
    env: withoutRepositorySelectors(process.env),
  });
}

async function fingerprint(path: string): Promise<CheckoutContent> {
  let stat;
  try {
    stat = await lstat(path);
  } catch (error) {
    if (error instanceof Error && 'code' in error && error.code === 'ENOENT') {
      return { kind: 'missing', value: 0 };
    }
    throw error;
  }
  if (stat.isSymbolicLink()) return { kind: 'symlink', value: await readlink(path) };
  if (!stat.isFile()) return { kind: 'other', value: stat.mode };
  const hash = createHash('sha256');
  for await (const chunk of createReadStream(path)) hash.update(chunk);
  return { kind: 'file', value: hash.digest('hex') };
}

/**
 * Observe Git-visible dirty paths, excluding engine-owned roots. Unavailable Git
 * or filesystem observations skip the path comparison rather than compare partial data.
 */
export async function snapshotCheckout(
  cwd: string,
  excludeDirs: readonly string[]
): Promise<CheckoutSnapshot | undefined> {
  try {
    const { stdout } = await gitAt(cwd, [
      'status',
      '--porcelain=v1',
      '-z',
      '--untracked-files=all',
    ]);
    const snapshot = new Map<string, CheckoutEntry>();
    if (stdout === '') return snapshot;
    // Keep cwd's lexical spelling: Git's absolute root may resolve aliases such as
    // macOS /var, while the engine's excluded roots retain that alias.
    const { stdout: root } = await gitAt(cwd, ['rev-parse', '--show-cdup']);
    const repositoryRoot = resolvePath(cwd, root.replace(/\r?\n$/, ''));
    const records = stdout.split('\0');
    for (let i = 0; i < records.length - 1; i++) {
      const record = records[i];
      const status = record.slice(0, 2);
      const paths = [record.slice(3)];
      // Porcelain -z places the destination first and the rename/copy source next.
      if (status.includes('R') || status.includes('C')) paths.push(records[++i]);
      for (const path of paths) {
        const absolute = resolvePath(repositoryRoot, path);
        if (isInsideAny(absolute, excludeDirs) || snapshot.has(path)) continue;
        snapshot.set(path, { status, content: await fingerprint(absolute), absolute });
      }
    }
    return snapshot;
  } catch (error) {
    // A partial observation cannot establish that the checkout stayed unchanged.
    getLog().warn({ cwd, err: error }, 'dag_checkout_snapshot_unavailable');
    return undefined;
  }
}

/** The one observation both sides of a guarded node take, so before and after cannot drift. */
async function observeGuarded(
  cwd: string,
  excludeDirs: readonly string[]
): Promise<GuardObservation> {
  const [paths, head] = await Promise.all([snapshotCheckout(cwd, excludeDirs), readHeadRef(cwd)]);
  // snapshotCheckout logs its own failure.
  if (head === undefined) getLog().warn({ cwd }, 'dag_checkout_head_unavailable');
  return { paths, head };
}

/**
 * Take a `mutates_checkout: false` node's pre-run snapshot and record it in its
 * concurrent layer's snapshot set, so a sibling's violation can name it. Returns
 * `undefined` for an undeclared node: nothing to assert.
 */
export async function snapshotGuardedNode(
  ctx: Pick<RunLayersContext, 'cwd' | 'guardedLayerSnapshots' | 'guardedScratchCleanup'>,
  node: DagNode,
  excludeDirs: readonly string[]
): Promise<GuardBaseline | undefined> {
  if (node.mutates_checkout !== false) return undefined;
  ctx.guardedLayerSnapshots?.add(node.id);
  const [observed, absence] = await Promise.all([
    observeGuarded(ctx.cwd, excludeDirs),
    ctx.guardedScratchCleanup === true ? readAbsenceEvidence(ctx.cwd) : undefined,
  ]);
  return observed.paths === undefined && observed.head === undefined
    ? undefined
    : { ...observed, absence };
}

/**
 * The paths Git ignores (a wholly ignored directory as one `dir/` entry): the dirty
 * snapshot omits a clean tracked file and an ignored one, so these and the tracked names
 * say a path the node leaves untracked was not there before. A failed read gives
 * `undefined`, which only withholds cleanup.
 */
async function readAbsenceEvidence(cwd: string): Promise<GuardBaseline['absence']> {
  try {
    const { stdout } = await gitAt(cwd, [
      'status',
      '--porcelain=v1',
      '-z',
      '--ignored=matching',
      '--untracked-files=all',
    ]);
    const ignored = stdout
      .split('\0')
      .filter(record => record.startsWith('!! '))
      .map(record => record.slice(3));
    return { ignored };
  } catch (error) {
    getLog().warn({ cwd, err: error }, 'dag_checkout_scratch_evidence_unavailable');
    return undefined;
  }
}

/**
 * The one validator for scratch cleanup (#6750): the changed paths and where they are when
 * the whole report is new scratch, else `undefined`. Both halves of both observations
 * were read, the caller established that HEAD did not move, and it must also be born, so
 * nothing was committed, an untracking included. Every changed path is untracked now and
 * a file or symlink, and must also be absent before the node by a single identity rule:
 * neither it nor any of its parent directories is the same filesystem object (device
 * and inode) as a name Git knew, meaning a tracked path at the same depth, or a path
 * that was dirty or ignored before. The checkout's filesystem decides which spellings
 * name one file (letter case, Unicode normalization), so no rule here folds names
 * itself. Anything it cannot establish rejects the whole report.
 */
/** A new untracked file `scratchOnly` accepted: its repository path and where it is. */
interface ScratchFile {
  path: string;
  absolute: string;
}

async function scratchOnly(
  cwd: string,
  before: GuardBaseline,
  after: GuardObservation,
  changed: readonly string[]
): Promise<ScratchFile[] | undefined> {
  const { absence, head, paths: beforePaths } = before;
  const afterPaths = after.paths;
  if (
    absence === undefined ||
    head === undefined ||
    head.commit === null ||
    after.head === undefined ||
    beforePaths === undefined ||
    afterPaths === undefined
  ) {
    return undefined;
  }
  const files: ScratchFile[] = [];
  for (const path of changed) {
    const entry = afterPaths.get(path);
    if (
      entry?.status !== '??' ||
      (entry.content.kind !== 'file' && entry.content.kind !== 'symlink')
    ) {
      return undefined;
    }
    files.push({ path, absolute: entry.absolute });
  }
  try {
    const parts = (path: string): string[] => path.replace(/\/$/, '').split('/');
    const first = changed[0];
    const root = resolvePath(
      afterPaths.get(first)?.absolute ?? cwd,
      ...parts(first).map(() => '..')
    );
    const identity = async (path: string): Promise<string | undefined> => {
      try {
        const stat = await lstat(resolvePath(root, ...parts(path)), { bigint: true });
        return `${stat.dev}:${stat.ino}`;
      } catch (error) {
        if (error instanceof Error && 'code' in error && error.code === 'ENOENT') return undefined;
        throw error;
      }
    };
    // Folding never adds or removes a path separator, so a tracked name can only be
    // another spelling of a candidate at the candidate's own depth.
    const depths = [...new Set(changed.map(path => parts(path).length))];
    const { stdout } = await gitAt(cwd, [
      'ls-files',
      '-z',
      '--full-name',
      '--',
      ...depths.map(depth => `:(top,glob)${Array(depth).fill('*').join('/')}`),
    ]);
    const candidateIds = new Set(
      await Promise.all(
        changed.flatMap(path =>
          parts(path).map((_, i) =>
            identity(
              parts(path)
                .slice(0, i + 1)
                .join('/')
            )
          )
        )
      )
    );
    const known = [
      ...stdout.split('\0').filter(name => name !== ''),
      ...beforePaths.keys(),
      ...absence.ignored,
    ];
    const knownIds = await Promise.all(known.map(identity));
    return knownIds.some(id => id !== undefined && candidateIds.has(id)) ? undefined : files;
  } catch (error) {
    getLog().warn({ cwd, err: error }, 'dag_checkout_scratch_evidence_unavailable');
    return undefined;
  }
}

/** How many changed paths a message names before it stops. */
const MAX_LISTED_PATHS = 10;

/** The one transcript line for a node's moved scratch; the event keeps the full list. */
function scratchNotice(step: string, root: string, paths: readonly string[]): string {
  // The node chose the names: JSON escapes a newline that would break the line in two.
  const listed = paths.slice(0, MAX_LISTED_PATHS).map(path => JSON.stringify(path));
  const left = paths.length - listed.length;
  const more = left === 0 ? '' : `, and ${left} more`;
  return `${paths.length} new untracked file(s) appeared while node \`${step}\` ran. The node declared \`mutates_checkout: false\`, so Archon moved them out of the checkout to \`${root}\`: ${listed.join(', ')}${more}`;
}

/**
 * Move a guarded node's scratch out of the checkout into
 * `<artifactsDir>/checkout-scratch/<step>/<invocation>/<path>`. Every file is copied
 * before any is removed, and the warning event and the transcript notice are recorded
 * before the first removal, so a failure never leaves a removed file unreported. Returns
 * whether every file left the checkout; on `false` the caller fails the node as for any
 * other change.
 */
async function moveScratch(
  ctx: Pick<RunLayersContext, 'deps' | 'logDir' | 'artifactsDir'>,
  execution: NonNullable<NodeExecutionResult['execution']>,
  files: readonly ScratchFile[]
): Promise<boolean> {
  const root = resolvePath(
    ctx.artifactsDir,
    'checkout-scratch',
    execution.path,
    execution.invocation.id
  );
  const paths = files.map(file => file.path);
  try {
    const moves = files.map(({ path, absolute: source }) => {
      const dest = resolvePath(root, path);
      // Porcelain paths are repository-relative; confine the copy anyway.
      if (!isPathInside(root, dest, { lexical: true })) {
        throw new Error(`Scratch path '${path}' does not resolve inside ${root}`);
      }
      return { path, source, dest };
    });
    for (const { source, dest } of moves) {
      await mkdir(dirname(dest), { recursive: true });
      await cp(source, dest, { verbatimSymlinks: true, errorOnExist: true, force: false });
    }
    await ctx.deps.store.persistWorkflowEvent({
      workflow_run_id: execution.runId,
      event_type: 'workflow_cleanup_warning',
      step_name: execution.path,
      data: {
        warnings: moves.map(
          ({ path, dest }) =>
            `The new untracked file \`${path}\` appeared while node \`${execution.path}\` ran. The node declared \`mutates_checkout: false\`, so Archon moved the file out of the checkout to \`${dest}\`.`
        ),
      },
    });
    await logNotice(ctx.logDir, execution.runId, scratchNotice(execution.path, root, paths));
    for (const { source } of moves) await unlink(source);
  } catch (err) {
    getLog().error(
      { err, step: execution.path, paths },
      'dag_mutates_checkout_scratch_move_failed'
    );
    return false;
  }
  getLog().warn({ step: execution.path, paths }, 'dag_mutates_checkout_scratch_moved');
  return true;
}

/**
 * A node whose `mutates_checkout: false` the engine enforces: exec and agent nodes.
 * Every other node may write to the checkout as far as layer scheduling knows.
 */
export function isCheckoutGuarded(node: DagNode): boolean {
  return node.mutates_checkout === false && (isExecNode(node) || isAgentNode(node));
}

/**
 * Whether each of a layer's nodes may work in its own copy of the checkout: several run side
 * by side and none of them may write. Not in a container, whose writes the guard, which runs
 * Git on the host, does not see.
 */
export function runsInCopies(layer: readonly DagNode[], execContext: ExecutionContext): boolean {
  return layer.length > 1 && layer.every(isCheckoutGuarded) && execContext.kind === 'host';
}

/** Decide before splitting off waits. An unguarded sibling may write during a guarded step. */
export function hasMixedCheckoutGuards(layer: readonly DagNode[]): boolean {
  const guarded = layer.filter(isCheckoutGuarded).length;
  return guarded > 0 && guarded < layer.length;
}

/** The paths whose status or content differs; none when either side could not be read. */
function changedPaths(
  before: CheckoutSnapshot | undefined,
  after: CheckoutSnapshot | undefined
): string[] {
  if (before === undefined || after === undefined) return [];
  return [...new Set([...before.keys(), ...after.keys()])].filter(path => {
    const a = before.get(path);
    const b = after.get(path);
    return (
      a === undefined ||
      b === undefined ||
      a.status !== b.status ||
      a.content.kind !== b.content.kind ||
      a.content.value !== b.content.value
    );
  });
}

/** One side of a HEAD move, for the error: `main at <commit>`, `detached HEAD at ...`. */
function describeHead({ commit, branch }: HeadRef): string {
  const name = branch === null ? 'detached HEAD' : branch.replace(/^refs\/heads\//, '');
  return `${name} at ${commit ?? 'no commit'}`;
}

/** `from <before> to <after>` when HEAD moved; nothing when it did not or either side is unread. */
function headMoveBetween(
  before: HeadRef | undefined,
  after: HeadRef | undefined
): string | undefined {
  if (before === undefined || after === undefined) return undefined;
  if (before.commit === after.commit && before.branch === after.branch) return undefined;
  return `from ${describeHead(before)} to ${describeHead(after)}`;
}

/**
 * The violation's error. Git shows what changed in the checkout, not who changed it, so the
 * error names everyone who may have: the node, its guarded siblings, an operator, another run.
 * Nothing but the node works in its own copy.
 */
function violationError(
  nodeId: string,
  ownCopy: boolean,
  siblings: readonly string[],
  headMove: string | undefined,
  changed: readonly string[]
): string {
  const quoted = (names: readonly string[]): string => names.map(name => `\`${name}\``).join(', ');
  const what = [
    ...(headMove === undefined ? [] : [`HEAD moved ${headMove}`]),
    ...(changed.length === 0 ? [] : [quoted(changed.slice(0, MAX_LISTED_PATHS))]),
  ].join('; ');
  if (ownCopy)
    return `Node \`${nodeId}\` changed its copy of the checkout: ${what}. The node declared \`mutates_checkout: false\`.`;
  const authors = [
    'the node',
    ...(siblings.length === 0
      ? []
      : [`a guarded sibling in its parallel layer (${quoted(siblings)})`]),
    'an operator or another run',
  ].join(', ');
  return `The checkout changed while node \`${nodeId}\` ran: ${what}. The node declared \`mutates_checkout: false\`. Archon cannot see whether ${authors} changed it.`;
}

/** A guarded node that completed while the checkout changed, before anything was done about it. */
export interface CheckoutViolation {
  /** The sentence the node fails with. */
  error: string;
  changed: readonly string[];
  headMove: string | undefined;
  /** The other guarded nodes that ran in this layer. */
  siblings: readonly string[];
  before: GuardBaseline;
  after: GuardObservation;
}

/** The result member a completed node has; the schema shares it with a running one. */
type CompletedResult = Extract<NodeExecutionResult, { state: 'completed' | 'running' }>;

/** What the surroundings do about a violation; the returned result is the node's. */
export type OnCheckoutViolation = (
  violation: CheckoutViolation,
  result: CompletedResult
) => Promise<NodeExecutionResult>;

/**
 * Enforce a node's `mutates_checkout: false` declaration (#2771): when the node ran
 * successfully but its pre-run observation changed (a dirty path, or HEAD naming another
 * commit or branch, even with a clean tree), `violated` gives its result instead. Applied
 * OUTSIDE the retry loop so the failure is non-retryable by construction: a retry could
 * repeat a change the node did make. A node that already failed keeps its own attributable
 * outcome. A half of the observation (paths or HEAD) that either side could not read is
 * not compared; when neither half was read before the node, there is no baseline.
 */
export async function assertCheckoutUntouched(
  ctx: Pick<RunLayersContext, 'cwd' | 'guardedLayerSnapshots' | 'ownCopy'>,
  node: DagNode,
  excludeDirs: readonly string[],
  before: GuardBaseline | undefined,
  result: NodeExecutionResult,
  violated: OnCheckoutViolation
): Promise<NodeExecutionResult> {
  if (node.mutates_checkout !== false || before === undefined || result.state !== 'completed') {
    return result;
  }
  const after = await observeGuarded(ctx.cwd, excludeDirs);
  // Each half is compared only when both sides read it.
  const headMove = headMoveBetween(before.head, after.head);
  const changed = changedPaths(before.paths, after.paths).sort();
  if (headMove === undefined && changed.length === 0) return result;
  const siblings = [...(ctx.guardedLayerSnapshots ?? [])].filter(id => id !== node.id);
  const error = violationError(node.id, ctx.ownCopy === true, siblings, headMove, changed);
  return violated({ error, changed, headMove, siblings, before, after }, result);
}

/**
 * A run's side of a violation: rewrite the completed result to a failure that names the
 * node and says what moved, and persist the standard `node_failed` event so the violation
 * surfaces like any other node failure.
 *
 * One exception (#6750): when the run may clean up (`guardedScratchCleanup`: it holds
 * its registered worktree alone) and no other guarded node ran in this layer, a change
 * made only of new scratch (`scratchOnly`), with HEAD unmoved, is moved out of the
 * checkout with a `workflow_cleanup_warning` and a transcript notice, and the node stays
 * completed.
 */
export async function recordCheckoutViolation(
  ctx: Pick<RunLayersContext, 'cwd' | 'deps' | 'logDir' | 'artifactsDir'>,
  node: DagNode,
  { error, changed, headMove, siblings, before, after }: CheckoutViolation,
  result: CompletedResult
): Promise<NodeExecutionResult> {
  // A moved HEAD is never scratch: a commit or a switch cannot be moved out of the checkout.
  const scratch =
    siblings.length === 0 && headMove === undefined
      ? await scratchOnly(ctx.cwd, before, after, changed)
      : undefined;
  if (
    scratch !== undefined &&
    result.execution !== undefined &&
    (await moveScratch(ctx, result.execution, scratch))
  ) {
    return result;
  }
  getLog().error(
    { nodeId: node.id, changed: changed.slice(0, MAX_LISTED_PATHS).join(', '), head: headMove },
    'dag_mutates_checkout_violation'
  );
  if (result.execution === undefined) {
    throw new Error(`Node '${node.id}' completed without its execution record`);
  }
  // This amends an already-recorded attempt. Keep its facts without charging its spend twice.
  const amended = await recordNodeState(
    { store: ctx.deps.store, logDir: ctx.logDir },
    finishNodeExecution(
      { ...result.execution, accounting: 'amendment' },
      { status: 'failed', error, failureKind: 'output_contract' },
      {
        output: {
          text: result.output,
          structured: result.structuredOutput,
          declaredOutputPaths: result.declaredOutputPaths,
        },
      }
    )
  );
  // Retry accounting is the accumulated cost of all attempts, not only the amended last one.
  return {
    ...amended,
    costUsd: result.costUsd,
    costPartial: result.costPartial,
    tokens: result.tokens,
    tokensUnknown: result.tokensUnknown,
  };
}
