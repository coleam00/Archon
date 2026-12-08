import { createHash } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { cp, lstat, mkdir, readlink, unlink } from 'node:fs/promises';
import { dirname, resolve as resolvePath } from 'path';
import { isPathInside } from '@archon/paths';
import { execFileAsync } from '@archon/git';
import { type DagNode, isExecNode, isAgentNode } from '../schemas';
import type { NodeExecutionResult } from '../node-record-serialization';
import { recordNodeState } from '../node-event-write';
import { finishNodeExecution } from '../node-execution';
import type { RunLayersContext } from './run-context';
import { getLog } from './log';

/**
 * Absolute directories a run writes into by engine design (artifacts, state, logs), as
 * excluded from a snapshot of `root`. Changes under them never count against a node's
 * `mutates_checkout: false` assertion (#2771) — extend here if another engine-write root
 * appears. A root that holds `root` itself is not excluded: a node's copy of the checkout
 * lives under the artifacts directory, and its whole tree is what the guard observes.
 */
export function checkoutSnapshotExcludes(
  root: string,
  dirs: Pick<RunLayersContext, 'artifactsDir' | 'stateDir' | 'logDir'>
): readonly string[] {
  return [dirs.artifactsDir, dirs.stateDir, dirs.logDir]
    .map(d => resolvePath(d))
    .filter(d => !isPathInside(d, resolvePath(root), { includeRoot: true, lexical: true }));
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

export type CheckoutSnapshot = ReadonlyMap<string, CheckoutEntry>;

/**
 * A guarded node's pre-run observation: its dirty paths and, when the run may clean up
 * scratch, the evidence `scratchOnly` needs to prove a path was absent before the node.
 */
interface GuardBaseline {
  paths: CheckoutSnapshot;
  /** `undefined` when cleanup is off or Git could not say: nothing is then scratch. */
  absence: { head: string; ignored: readonly string[] } | undefined;
  /**
   * For a node working in its own copy (`checkoutCopy`), the real checkout's dirty paths:
   * a write past the copy still fails the node. `undefined` otherwise, or when Git could
   * not say.
   */
  checkout?: CheckoutSnapshot;
}

/** The paths whose Git status or content differs between two snapshots. */
export function changedPaths(before: CheckoutSnapshot, after: CheckoutSnapshot): string[] {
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
 * or filesystem observations skip the assertion rather than compare partial data.
 */
export async function snapshotCheckout(
  cwd: string,
  excludeDirs: readonly string[]
): Promise<CheckoutSnapshot | undefined> {
  try {
    const { stdout } = await execFileAsync(
      'git',
      ['status', '--porcelain=v1', '-z', '--untracked-files=all'],
      { cwd, timeout: 10_000 }
    );
    const snapshot = new Map<string, CheckoutEntry>();
    if (stdout === '') return snapshot;
    // Keep cwd's lexical spelling: Git's absolute root may resolve aliases such as
    // macOS /var, while the engine's excluded roots retain that alias.
    const { stdout: root } = await execFileAsync('git', ['rev-parse', '--show-cdup'], {
      cwd,
      timeout: 10_000,
    });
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

type GuardContext = Pick<
  RunLayersContext,
  | 'cwd'
  | 'artifactsDir'
  | 'stateDir'
  | 'logDir'
  | 'checkoutCopy'
  | 'guardedLayerSnapshots'
  | 'guardedScratchCleanup'
>;

/**
 * Take a `mutates_checkout: false` node's pre-run snapshot and record it in its
 * concurrent layer's snapshot set, so a write to the shared checkout can name it.
 * A node in its own copy is observed there, and the real checkout is observed as well.
 * Returns `undefined` for an undeclared node: nothing to assert.
 */
export async function snapshotGuardedNode(
  ctx: GuardContext,
  node: DagNode
): Promise<GuardBaseline | undefined> {
  if (node.mutates_checkout !== false) return undefined;
  ctx.guardedLayerSnapshots?.add(node.id);
  const real = ctx.checkoutCopy?.checkout;
  const [paths, absence, checkout] = await Promise.all([
    snapshotCheckout(ctx.cwd, checkoutSnapshotExcludes(ctx.cwd, ctx)),
    ctx.guardedScratchCleanup === true && real === undefined
      ? readAbsenceEvidence(ctx.cwd)
      : undefined,
    real === undefined ? undefined : snapshotCheckout(real, checkoutSnapshotExcludes(real, ctx)),
  ]);
  return paths === undefined ? undefined : { paths, absence, checkout };
}

/**
 * HEAD and the paths Git ignores (a wholly ignored directory as one `dir/` entry): the
 * dirty snapshot omits a clean tracked file and an ignored one, so these say a path
 * the node leaves untracked was not there before. An unborn HEAD or a failed read gives
 * `undefined`, which only withholds cleanup.
 */
async function readAbsenceEvidence(cwd: string): Promise<GuardBaseline['absence']> {
  try {
    const [head, { stdout }] = await Promise.all([
      readHead(cwd),
      execFileAsync(
        'git',
        ['status', '--porcelain=v1', '-z', '--ignored=matching', '--untracked-files=all'],
        { cwd, timeout: 10_000 }
      ),
    ]);
    if (head === undefined) return undefined;
    const ignored = stdout
      .split('\0')
      .filter(record => record.startsWith('!! '))
      .map(record => record.slice(3));
    return { head, ignored };
  } catch (error) {
    getLog().warn({ cwd, err: error }, 'dag_checkout_scratch_evidence_unavailable');
    return undefined;
  }
}

/**
 * The commit HEAD names. `undefined` for an unborn HEAD or a failed read: that only
 * withholds scratch cleanup, so the node is judged exactly as without it.
 */
async function readHead(cwd: string): Promise<string | undefined> {
  try {
    const { stdout } = await execFileAsync(
      'git',
      ['rev-parse', '-q', '--verify', 'HEAD^{commit}'],
      {
        cwd,
        timeout: 10_000,
      }
    );
    return stdout.trim() || undefined;
  } catch {
    return undefined;
  }
}

/**
 * The one validator for scratch cleanup (#6750): the changed paths when the whole report
 * is new scratch, else `undefined`. HEAD was born and did not move, so nothing was
 * committed, an untracking included, and every changed path is untracked now and a file
 * or symlink. Each one must also be absent before the node by a single identity rule:
 * neither it nor any of its parent directories is the same filesystem object (device
 * and inode) as a name Git knew, meaning a tracked path at the same depth, or a path
 * that was dirty or ignored before. The checkout's filesystem decides which spellings
 * name one file (letter case, Unicode normalization), so no rule here folds names
 * itself. Anything it cannot establish rejects the whole report.
 */
async function scratchOnly(
  cwd: string,
  before: GuardBaseline,
  after: { paths: CheckoutSnapshot; head: string | undefined },
  changed: readonly string[]
): Promise<string[] | undefined> {
  const { absence } = before;
  if (absence === undefined || absence.head !== after.head) return undefined;
  const untracked = changed.every(path => {
    const entry = after.paths.get(path);
    return (
      entry?.status === '??' && (entry.content.kind === 'file' || entry.content.kind === 'symlink')
    );
  });
  if (!untracked) return undefined;
  try {
    const parts = (path: string): string[] => path.replace(/\/$/, '').split('/');
    const first = changed[0];
    const root = resolvePath(
      after.paths.get(first)?.absolute ?? cwd,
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
    const { stdout } = await execFileAsync(
      'git',
      [
        'ls-files',
        '-z',
        '--full-name',
        '--',
        ...depths.map(depth => `:(top,glob)${Array(depth).fill('*').join('/')}`),
      ],
      { cwd, timeout: 10_000 }
    );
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
      ...before.paths.keys(),
      ...absence.ignored,
    ];
    const knownIds = await Promise.all(known.map(identity));
    return knownIds.some(id => id !== undefined && candidateIds.has(id)) ? undefined : [...changed];
  } catch (error) {
    getLog().warn({ cwd, err: error }, 'dag_checkout_scratch_evidence_unavailable');
    return undefined;
  }
}

/**
 * Move a guarded node's scratch out of the checkout into
 * `<artifactsDir>/checkout-scratch/<step>/<invocation>/<path>`. Every file is copied
 * before any is removed, and the warning is recorded before the first removal, so a
 * failure never leaves a removed file unreported. Returns whether every file left the
 * checkout; on `false` the caller fails the node as for any other change.
 */
async function moveScratch(
  ctx: Pick<RunLayersContext, 'deps' | 'artifactsDir'>,
  execution: NonNullable<NodeExecutionResult['execution']>,
  paths: readonly string[],
  after: CheckoutSnapshot
): Promise<boolean> {
  const root = resolvePath(
    ctx.artifactsDir,
    'checkout-scratch',
    execution.path,
    execution.invocation.id
  );
  try {
    const moves = paths.map(path => {
      const source = after.get(path)?.absolute;
      const dest = resolvePath(root, path);
      // Porcelain paths are repository-relative; confine the copy anyway.
      if (source === undefined || !isPathInside(root, dest, { lexical: true })) {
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
            `Node \`${execution.path}\` declared \`mutates_checkout: false\` and left the new untracked file \`${path}\`; moved it out of the checkout to \`${dest}\`.`
        ),
      },
    });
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
 * Enforce a node's `mutates_checkout: false` declaration (#2771): when the node ran
 * successfully but the pre-run snapshot changed, rewrite its result to a failure that
 * names the node and lists what moved, and persist the standard `node_failed` event so
 * the violation surfaces like any other node failure. Applied OUTSIDE the retry loop so
 * the failure is non-retryable by construction — retrying a node that provably mutates
 * would only multiply the damage. A node that already failed keeps its own attributable
 * outcome; an absent snapshot (`undefined`) means the check could not run and is skipped.
 *
 * A node in its own copy of the checkout (`checkoutCopy`) is judged on its copy alone,
 * so a change there fails only it. The real checkout is its backstop: a change there
 * may be any guarded sibling's, so that error names the siblings that also ran.
 *
 * One exception (#6750): when the run may clean up (`guardedScratchCleanup`: it holds
 * its registered worktree alone) and no other guarded node ran in this layer, a change
 * made only of new scratch (`scratchOnly`) is moved out of the checkout with a
 * `workflow_cleanup_warning`, and the node stays completed.
 */
export async function assertCheckoutUntouched(
  ctx: GuardContext & Pick<RunLayersContext, 'deps'>,
  node: DagNode,
  before: GuardBaseline | undefined,
  result: NodeExecutionResult
): Promise<NodeExecutionResult> {
  const { deps, logDir } = ctx;
  if (node.mutates_checkout !== false || before === undefined || result.state !== 'completed') {
    return result;
  }
  const error = await findViolation(ctx, node, before, result);
  if (error === undefined) return result;
  getLog().error({ nodeId: node.id, error }, 'dag_mutates_checkout_violation');
  if (result.execution === undefined) {
    throw new Error(`Node '${node.id}' completed without its execution record`);
  }
  // This amends an already-recorded attempt. Keep its facts without charging its spend twice.
  const amended = await recordNodeState(
    { store: deps.store, logDir },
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

/**
 * The failure for a node whose observed tree changed, or `undefined` when it did not or
 * when the change was scratch now moved out (#6750).
 */
async function findViolation(
  ctx: GuardContext & Pick<RunLayersContext, 'deps'>,
  node: DagNode,
  before: GuardBaseline,
  result: NodeExecutionResult
): Promise<string | undefined> {
  const [afterPaths, afterHead] = await Promise.all([
    snapshotCheckout(ctx.cwd, checkoutSnapshotExcludes(ctx.cwd, ctx)),
    before.absence !== undefined ? readHead(ctx.cwd) : undefined,
  ]);
  if (afterPaths === undefined) return undefined;
  const after = { paths: afterPaths, head: afterHead };
  const changed = changedPaths(before.paths, after.paths);
  const siblings = [...(ctx.guardedLayerSnapshots ?? [])].filter(id => id !== node.id);
  if (changed.length === 0) return backstopViolation(ctx, node, before, siblings);
  const scratch =
    siblings.length === 0 ? await scratchOnly(ctx.cwd, before, after, changed) : undefined;
  if (
    scratch !== undefined &&
    result.execution !== undefined &&
    (await moveScratch(ctx, result.execution, scratch, after.paths))
  ) {
    return undefined;
  }
  // A change inside a node's own copy is that node's alone.
  return violation(node, changed, ctx.checkoutCopy === undefined ? siblings : []);
}

/** For a node in its own copy: the failure when the real checkout changed anyway. */
async function backstopViolation(
  ctx: GuardContext,
  node: DagNode,
  before: GuardBaseline,
  siblings: readonly string[]
): Promise<string | undefined> {
  const real = ctx.checkoutCopy?.checkout;
  if (real === undefined || before.checkout === undefined) return undefined;
  const after = await snapshotCheckout(real, checkoutSnapshotExcludes(real, ctx));
  const changed = after === undefined ? [] : changedPaths(before.checkout, after);
  return changed.length === 0 ? undefined : violation(node, changed, siblings);
}

/** The failure for a guarded node whose observed tree changed, naming guarded siblings that also ran. */
function violation(node: DagNode, changed: readonly string[], siblings: readonly string[]): string {
  const paths = [...changed].sort().slice(0, 10).join(', ');
  return siblings.length === 0
    ? `Node \`${node.id}\` declared \`mutates_checkout: false\` but modified the working tree: ${paths}`
    : `Node \`${node.id}\` declared \`mutates_checkout: false\`, and the working tree changed; the guarded siblings ${siblings.map(id => `\`${id}\``).join(', ')} also ran in this parallel layer, so the change may not be this node's alone: ${paths}`;
}
