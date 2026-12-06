import { createHash } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { cp, lstat, mkdir, readlink, unlink } from 'node:fs/promises';
import { dirname, join, resolve as resolvePath } from 'path';
import { isPathInside } from '@archon/paths';
import { execFileAsync } from '@archon/git';
import { type DagNode, isExecNode, isAgentNode } from '../schemas';
import type { NodeExecutionResult } from '../node-record-serialization';
import type { WorkflowDeps } from '../deps';
import { recordNodeState } from '../node-event-write';
import { finishNodeExecution } from '../node-execution';
import type { RunLayersContext } from './run-context';
import { getLog } from './log';

/**
 * Absolute directories a run writes into by engine design (artifacts, state, logs).
 * Changes under them never count against a node's `mutates_checkout: false`
 * assertion (#2771) — extend here if another engine-write root appears.
 */
export function checkoutSnapshotExcludes(
  artifactsDir: string,
  stateDir: string,
  logDir: string
): readonly string[] {
  return [artifactsDir, stateDir, logDir].map(d => resolvePath(d));
}

export function isInsideAny(absPath: string, dirs: readonly string[]): boolean {
  return dirs.some(d => isPathInside(d, absPath, { includeRoot: true, lexical: true }));
}

type CheckoutContent =
  | { kind: 'file'; value: string }
  | { kind: 'symlink'; value: string }
  | { kind: 'missing' | 'other'; value: number };

/** One Git-visible dirty path: its porcelain status, its fingerprint, and where it lives. */
interface CheckoutEntry {
  status: string;
  content: CheckoutContent;
  absolute: string;
}

type CheckoutSnapshot = ReadonlyMap<string, CheckoutEntry>;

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

/** Porcelain v1 `-z` records as status and path; a rename/copy yields both endpoints. */
function* porcelainRecords(stdout: string): Generator<{ status: string; path: string }> {
  const records = stdout.split('\0');
  for (let i = 0; i < records.length - 1; i++) {
    const record = records[i];
    const status = record.slice(0, 2);
    yield { status, path: record.slice(3) };
    // Porcelain -z places the destination first and the rename/copy source next.
    if (status.includes('R') || status.includes('C')) yield { status, path: records[++i] };
  }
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
    for (const { status, path } of porcelainRecords(stdout)) {
      const absolute = resolvePath(repositoryRoot, path);
      if (isInsideAny(absolute, excludeDirs) || snapshot.has(path)) continue;
      snapshot.set(path, { status, content: await fingerprint(absolute), absolute });
    }
    return snapshot;
  } catch (error) {
    // A partial observation cannot establish that the checkout stayed unchanged.
    getLog().warn({ cwd, err: error }, 'dag_checkout_snapshot_unavailable');
    return undefined;
  }
}

/** Every Git status record per path, ignored paths included (`!!`, a wholly ignored dir as `dir/`). */
async function readStatusWithIgnored(cwd: string): Promise<Map<string, string[]>> {
  const { stdout } = await execFileAsync(
    'git',
    ['status', '--porcelain=v1', '-z', '--ignored=matching', '--untracked-files=all'],
    { cwd, timeout: 10_000 }
  );
  const records = new Map<string, string[]>();
  for (const { status, path } of porcelainRecords(stdout)) {
    records.set(path, [...(records.get(path) ?? []), status]);
  }
  return records;
}

/**
 * What proves a path absent before a node ran, beyond the dirty snapshot: the paths Git
 * ignored then (the dirty snapshot omits them) and the commit HEAD was on (a clean
 * tracked file is in neither the snapshot nor the ignored list). `undefined` when Git
 * cannot say, an unborn HEAD included: then no path is provably new, and nothing moves.
 */
interface AbsenceEvidence {
  ignored: readonly string[];
  head: string;
}

async function readAbsenceEvidence(cwd: string): Promise<AbsenceEvidence | undefined> {
  try {
    const [records, { stdout: head }] = await Promise.all([
      readStatusWithIgnored(cwd),
      execFileAsync('git', ['rev-parse', '--verify', 'HEAD'], { cwd, timeout: 10_000 }),
    ]);
    const ignored = [...records].filter(([, s]) => s.includes('!!')).map(([path]) => path);
    return { ignored, head: head.trim() };
  } catch (error) {
    getLog().warn({ cwd, err: error }, 'dag_checkout_absence_evidence_unavailable');
    return undefined;
  }
}

/** What a guarded node's checkout held before it ran. */
interface GuardBaseline {
  entries: CheckoutSnapshot;
  absence: AbsenceEvidence | undefined;
}

function isUnder(path: string, ignored: readonly string[]): boolean {
  return ignored.some(i => (i.endsWith('/') ? path.startsWith(i) : path === i));
}

/**
 * The guarded nodes whose windows may overlap, and the scratch they saw: one per
 * concurrent layer phase, one per node where nodes run one at a time. Created and
 * settled by the layer walker (`run-layers.ts`), which alone knows when every node
 * that might own a new file has finished.
 */
export interface GuardedLayer {
  /**
   * Nodes that took their snapshot in this layer. A violation names the others as
   * nodes that also ran; add-only, so a named node may have finished before the write.
   */
  readonly snapshotted: Set<string>;
  /**
   * The new untracked files each node nominated, by node id, moved by
   * `settleGuardedLayer`. `undefined` when the walk is not `checkoutExclusive`: another
   * scope may write the checkout, so a new file is never provably scratch and fails
   * the node as any other change does.
   */
  readonly scratch: Map<string, ScratchReport> | undefined;
  /** Paths a node of this layer failed on: never moved, so the failure names what is there. */
  readonly violations: Set<string>;
}

/** A guarded node's completed result, with the execution record its amendment needs. */
type GuardedResult = NodeExecutionResult & {
  state: 'completed';
  execution: NonNullable<NodeExecutionResult['execution']>;
};

interface ScratchReport {
  node: DagNode;
  result: GuardedResult;
  /** The commit HEAD was on when the node started. */
  head: string;
  paths: ReadonlyArray<[path: string, entry: CheckoutEntry]>;
}

export function newGuardedLayer(ctx: Pick<RunLayersContext, 'checkoutExclusive'>): GuardedLayer {
  return {
    snapshotted: new Set(),
    scratch: ctx.checkoutExclusive ? new Map() : undefined,
    violations: new Set(),
  };
}

/**
 * Take a `mutates_checkout: false` node's pre-run snapshot and record it in its
 * layer, so a sibling's violation can name it. Returns `undefined` for an undeclared
 * node, or when the snapshot is unavailable: nothing to assert.
 */
export async function snapshotGuardedNode(
  ctx: Pick<RunLayersContext, 'cwd' | 'guardedLayer'>,
  node: DagNode,
  excludeDirs: readonly string[]
): Promise<GuardBaseline | undefined> {
  if (node.mutates_checkout !== false) return undefined;
  ctx.guardedLayer?.snapshotted.add(node.id);
  const [entries, absence] = await Promise.all([
    snapshotCheckout(ctx.cwd, excludeDirs),
    readAbsenceEvidence(ctx.cwd),
  ]);
  return entries === undefined ? undefined : { entries, absence };
}

/**
 * A node whose `mutates_checkout: false` the engine enforces: exec and agent nodes.
 * Every other node may write to the checkout as far as layer scheduling knows.
 */
export function isCheckoutGuarded(node: DagNode): boolean {
  return node.mutates_checkout === false && (isExecNode(node) || isAgentNode(node));
}

/**
 * A path a node may nominate as scratch: neither dirty nor ignored before it ran,
 * untracked after, and a file or symlink. A directory (`other`, e.g. a nested
 * repository) never qualifies, so the guard never moves a directory. Nomination is not
 * removal: `settleGuardedLayer` checks the rest of the evidence before moving anything.
 */
function isScratchCandidate(
  before: GuardBaseline,
  absence: AbsenceEvidence,
  path: string,
  entry: CheckoutEntry
): boolean {
  return (
    !before.entries.has(path) &&
    !isUnder(path, absence.ignored) &&
    entry.status === '??' &&
    (entry.content.kind === 'file' || entry.content.kind === 'symlink')
  );
}

/**
 * Move scratch files out of the checkout into the reporting invocation's own directory
 * under `<artifactsDir>/checkout-scratch/`, never overwriting an earlier copy. Moved,
 * not deleted: in a `--no-worktree` run or a checkout several runs share, a new
 * untracked file seen during a node's window is not provably the node's, so it must
 * stay recoverable. The warning is persisted (a write that reports failure) after the
 * copies and before any file leaves the checkout, so a file is removed only once the
 * run records where it went. Copy-then-unlink, because the artifacts dir may be on
 * another filesystem than the checkout; `verbatimSymlinks` keeps a symlink a link.
 * Returns the paths that stayed in the checkout.
 */
async function moveScratch(
  report: ScratchReport,
  paths: ReadonlyArray<[path: string, entry: CheckoutEntry]>,
  seenBy: ReadonlyMap<string, readonly string[]>,
  artifactsDir: string,
  deps: WorkflowDeps
): Promise<string[]> {
  const nodeId = report.node.id;
  const { execution } = report.result;
  const root = join(artifactsDir, 'checkout-scratch', nodeId, execution.invocation.id);
  const copied: Array<{ path: string; absolute: string; dest: string }> = [];
  const kept: string[] = [];
  for (const [path, entry] of paths) {
    const dest = join(root, path);
    try {
      await mkdir(dirname(dest), { recursive: true });
      await cp(entry.absolute, dest, { verbatimSymlinks: true, errorOnExist: true, force: false });
      copied.push({ path, absolute: entry.absolute, dest });
    } catch (err) {
      getLog().error({ err, nodeId, path }, 'dag_mutates_checkout_scratch_move_failed');
      kept.push(path);
    }
  }
  if (copied.length === 0) return kept;
  try {
    await deps.store.persistWorkflowEvent({
      workflow_run_id: execution.runId,
      event_type: 'workflow_cleanup_warning',
      step_name: execution.path,
      data: {
        warnings: copied.map(({ path, dest }) => {
          const nodes = (seenBy.get(path) ?? [nodeId]).map(id => `\`${id}\``).join(', ');
          return `The new untracked file \`${path}\` appeared in the checkout while ${nodes}, declared \`mutates_checkout: false\`, ran; moved it out of the checkout to \`${dest}\`.`;
        }),
      },
    });
  } catch (err) {
    // Unrecorded, the files stay where they were left and the node fails naming them.
    getLog().error({ err, nodeId }, 'dag_mutates_checkout_scratch_warning_persist_failed');
    return [...kept, ...copied.map(c => c.path)];
  }
  // An unlink that fails after the warning is recorded fails the node naming the path,
  // so the warning's claim never stands alone.
  const moved: string[] = [];
  for (const { path, absolute } of copied) {
    try {
      await unlink(absolute);
      moved.push(path);
    } catch (err) {
      getLog().error({ err, nodeId, path }, 'dag_mutates_checkout_scratch_move_failed');
      kept.push(path);
    }
  }
  getLog().warn({ nodeId, paths: moved }, 'dag_mutates_checkout_scratch_moved');
  return kept;
}

/**
 * Enforce a node's `mutates_checkout: false` declaration (#2771). When the node ran
 * successfully and its only change is new untracked files, it nominates them in its
 * layer and stays completed; the layer walker decides and moves them once every node of
 * the layer has settled (`settleGuardedLayer`, #6750). Any other change — a tracked edit, a
 * deletion, a change to a path that was already dirty or ignored, or a new file where
 * the layer cannot move it — rewrites the result to a failure that names the node and
 * lists what changed, and persists the standard `node_failed` event. Applied OUTSIDE
 * the retry loop so the failure is non-retryable by construction — retrying a node that
 * provably mutates would only multiply the damage. A node that already failed keeps its
 * own attributable outcome; an absent snapshot (`undefined`) means the check could not
 * run and is skipped, and nothing is moved.
 */
export async function assertCheckoutUntouched(
  node: DagNode,
  cwd: string,
  excludeDirs: readonly string[],
  before: GuardBaseline | undefined,
  result: NodeExecutionResult,
  deps: WorkflowDeps,
  logDir: string,
  layer: GuardedLayer | undefined
): Promise<NodeExecutionResult> {
  if (node.mutates_checkout !== false || before === undefined || result.state !== 'completed') {
    return result;
  }
  const after = await snapshotCheckout(cwd, excludeDirs);
  if (after === undefined) return result;
  const changed = [...new Set([...before.entries.keys(), ...after.keys()])].filter(path => {
    const a = before.entries.get(path);
    const b = after.get(path);
    return (
      a === undefined ||
      b === undefined ||
      a.status !== b.status ||
      a.content.kind !== b.content.kind ||
      a.content.value !== b.content.value
    );
  });
  if (changed.length === 0) return result;
  const { execution } = result;
  if (execution === undefined) {
    throw new Error(`Node '${node.id}' completed without its execution record`);
  }
  const guarded: GuardedResult = { ...result, state: 'completed', execution };
  const { absence } = before;
  const scratch = changed.flatMap(path => {
    const entry = after.get(path);
    return entry !== undefined &&
      absence !== undefined &&
      isScratchCandidate(before, absence, path, entry)
      ? [[path, entry] as [string, CheckoutEntry]]
      : [];
  });
  if (absence !== undefined && layer?.scratch !== undefined && scratch.length === changed.length) {
    layer.scratch.set(node.id, { node, result: guarded, head: absence.head, paths: scratch });
    return result;
  }
  for (const path of changed) layer?.violations.add(path);
  return failCheckoutContract(node, guarded, changed, deps, logDir, layer);
}

/**
 * The nominated paths the settled checkout still shows as new scratch: the only status
 * record is untracked (`??`, so not staged and not ignored now), and the path was not in
 * the tree of the commit any nominating node started on, so it was not a clean tracked
 * file then (a `git rm --cached` and commit leaves exactly that). Empty when Git cannot
 * say: then nothing moves.
 */
async function removableScratch(
  cwd: string,
  reports: readonly ScratchReport[]
): Promise<ReadonlySet<string>> {
  const paths = [...new Set(reports.flatMap(r => r.paths.map(([path]) => path)))];
  try {
    const current = await readStatusWithIgnored(cwd);
    const trackedBefore = new Set<string>();
    for (const head of new Set(reports.map(r => r.head))) {
      const { stdout } = await execFileAsync(
        'git',
        [
          '--literal-pathspecs',
          'ls-tree',
          '-z',
          '--full-tree',
          '--name-only',
          head,
          '--',
          ...paths,
        ],
        { cwd, timeout: 10_000 }
      );
      for (const path of stdout.split('\0')) if (path !== '') trackedBefore.add(path);
    }
    return new Set(
      paths.filter(path => current.get(path)?.join() === '??' && !trackedBefore.has(path))
    );
  } catch (error) {
    getLog().warn({ cwd, err: error }, 'dag_checkout_scratch_evidence_unavailable');
    return new Set();
  }
}

/**
 * Decide and move the scratch a layer's guarded nodes nominated, once all of them have
 * settled: the one place that removes a file from the checkout. A path a node of the
 * layer failed on stays and is not this node's to name; a path the settled checkout no
 * longer shows as new scratch (`removableScratch`) stays and fails its nominators. A
 * path several nodes nominated moves once, into the first nominator's directory, and its
 * warning names every node that saw it. A node whose scratch could not be moved, or
 * whose warning could not be recorded, fails naming what stayed. Returns those amended
 * results by node id.
 */
export async function settleGuardedLayer(
  layer: GuardedLayer,
  cwd: string,
  deps: WorkflowDeps,
  logDir: string,
  artifactsDir: string
): Promise<ReadonlyMap<string, NodeExecutionResult>> {
  const amended = new Map<string, NodeExecutionResult>();
  const reports = [...(layer.scratch?.values() ?? [])].sort((a, b) =>
    a.node.id.localeCompare(b.node.id)
  );
  if (reports.length === 0) return amended;
  const removable = await removableScratch(cwd, reports);
  const seenBy = new Map<string, string[]>();
  for (const report of reports) {
    for (const [path] of report.paths)
      seenBy.set(path, [...(seenBy.get(path) ?? []), report.node.id]);
  }
  const kept = new Set<string>();
  const handled = new Set(layer.violations);
  for (const report of reports) {
    const paths = report.paths.filter(([path]) => !handled.has(path));
    for (const [path] of paths) handled.add(path);
    for (const [path] of paths) if (!removable.has(path)) kept.add(path);
    const movable = paths.filter(([path]) => removable.has(path));
    if (movable.length > 0) {
      for (const path of await moveScratch(report, movable, seenBy, artifactsDir, deps)) {
        kept.add(path);
      }
    }
  }
  for (const report of reports) {
    const stayed = report.paths.map(([path]) => path).filter(path => kept.has(path));
    if (stayed.length === 0) continue;
    amended.set(
      report.node.id,
      await failCheckoutContract(report.node, report.result, stayed, deps, logDir, layer)
    );
  }
  return amended;
}

/**
 * Rewrite a completed guarded node to the `output_contract` failure naming what it
 * changed, persisting the standard `node_failed` event as an amendment of its attempt.
 */
async function failCheckoutContract(
  node: DagNode,
  result: GuardedResult,
  changed: readonly string[],
  deps: WorkflowDeps,
  logDir: string,
  layer: GuardedLayer | undefined
): Promise<NodeExecutionResult> {
  const changedPaths = [...changed].sort().slice(0, 10).join(', ');
  const concurrentGuardedSiblings = [...(layer?.snapshotted ?? [])].filter(id => id !== node.id);
  const error =
    concurrentGuardedSiblings.length === 0
      ? `Node \`${node.id}\` declared \`mutates_checkout: false\` but modified the working tree: ${changedPaths}`
      : `Node \`${node.id}\` declared \`mutates_checkout: false\`, and the working tree changed; the guarded siblings ${concurrentGuardedSiblings.map(id => `\`${id}\``).join(', ')} also ran in this parallel layer, so the change may not be this node's alone: ${changedPaths}`;
  getLog().error({ nodeId: node.id, changed: changedPaths }, 'dag_mutates_checkout_violation');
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
