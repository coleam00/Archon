/**
 * Which session a `context: { resume: S }` node continues (#6470).
 *
 * The answer comes from the dependency graph, never from timing, so a run, its retries
 * and its run resume all start from the same point. A node continues the newest completed
 * upstream node that itself resumed S, or S when there is none. Resumers on parallel
 * branches stay unresolved until a later resumer of S joins them: it continues their last
 * shared point and names the branches it gave up. A completed loop counts as a
 * resumer for the nodes after it, through the session it exports: the newest one all its
 * owners (nested loops included) continued, chosen by {@link resolveLoopExport} from
 * the lineage each owner's session recorded.
 *
 * A node forks the chosen session, so others can start from the same point. The exception is
 * a provider whose forks lose the prompt cache: there a node may continue the session in
 * place when nothing else can start from it ({@link isOnlyConsumer}).
 */
import type {
  DagNode,
  LoopNode,
  NamedSessionRecord,
  NodeContext,
  SessionCursor,
  SessionLineageEntry,
} from '../schemas';
import {
  isAgentNode,
  isLoopNode,
  isNodeContextResume,
  isNodeContextSame,
  nodeUsesPersistedScope,
} from '../schemas';
import { readComposedMeta } from '../compiled-command';
import { transitiveDepsLookup } from '../depends-on';

/**
 * The resumers of a source a point in the graph has seen. Each tip is a chain of session
 * keys after the source, oldest first. More than one tip means resumers on parallel
 * branches that no later resumer has joined yet. `[[]]` is the source itself.
 */
export interface ResumeLineage {
  tips: readonly (readonly string[])[];
  /**
   * Branch keys an upstream resumer already joined and gave up. A merge drops a tip that
   * ends in one, so a later node that also depends on that branch directly continues the
   * join, as its transitive dependencies say, rather than reviving the branch.
   */
  resolved: readonly string[];
}

/** A node's starting point for its source: its key, and the branches the node gave up. */
export interface ResumeFork {
  /** The handle key to start from: the shared chain's last key, or the source itself. */
  forkKey: string;
  /** The chain the starting point ends, after the source. */
  chain: readonly string[];
  dropped: readonly string[];
}

export const SOURCE_LINEAGE: ResumeLineage = { tips: [[]], resolved: [] };

/**
 * A loop body node owns a private session cursor continued across iterations when
 * it resumes a source outside its own body, or declares `context: same`. A same-body
 * source is forked afresh in every iteration, so its consumer never owns a cursor.
 */
export function ownsBodySessionCursor(
  node: { context?: NodeContext },
  bodyNodeIds: ReadonlySet<string>
): boolean {
  if (isNodeContextSame(node.context)) return true;
  return isNodeContextResume(node.context) && !bodyNodeIds.has(node.context.resume);
}

/**
 * Reserved step marker for a loop's exported session. Authored node ids may not
 * contain it, so an export key never equals a node id or a step path.
 */
export const RESUME_EXPORT_MARKER = '__archon_resume__';

/**
 * The one spelling of the handle key under which a completed loop passes on its
 * session for `sourceId`. Its checkpoint row has the same key after the group's step prefix.
 */
export function exportedSessionKey(groupId: string, sourceId: string): string {
  return `${groupId}${RESUME_EXPORT_MARKER}${sourceId}`;
}

/**
 * The checkpoint row a top-level loop's export is stored under: its handle key plus the
 * loop invocation that published it. Run resume restores only the row of the invocation
 * whose completion it restores, so an earlier invocation's export cannot outlive a later
 * one that exported nothing (the store keeps rows; it does not delete them).
 */
export function exportCheckpointKey(
  groupId: string,
  sourceId: string,
  invocationId: string
): string {
  return `${exportedSessionKey(groupId, sourceId)}#${invocationId}`;
}

export function isExportedSessionKey(key: string): boolean {
  return key.includes(RESUME_EXPORT_MARKER);
}

/**
 * Clear every exported session key a loop owns from both the current scope's
 * handles and any enclosing body's persisted cursors. Used whenever a loop invocation
 * finishes without completing (skipped or failed), before publishing a new completion's
 * exports, or when a cached loop result is invalidated on resume.
 */
export function clearLoopExports(
  loop: LoopNode,
  handles: Map<string, SessionCursor> | undefined,
  bodyCursors?: Map<string, SessionCursor> | undefined
): void {
  for (const sourceId of exportableSources(loop)) {
    const key = exportedSessionKey(loop.id, sourceId);
    handles?.delete(key);
    bodyCursors?.delete(key);
  }
}

/**
 * Forget the sessions a node left under its keys: its own, and a loop's exports. Used
 * when its prior success is discarded, so it leaves one again only by completing again.
 */
export function deleteSessionsOf(
  handles: Map<string, SessionCursor> | undefined,
  node: DagNode
): void {
  handles?.delete(node.id);
  if (isLoopNode(node)) clearLoopExports(node, handles);
}

/** Every source a node inside the loop resumes, nested loops included. */
export function sourcesResumedWithin(loop: LoopNode): ReadonlySet<string> {
  const sources = new Set<string>();
  const walk = (nodes: readonly DagNode[]): void => {
    for (const node of nodes) {
      if (isNodeContextResume(node.context)) sources.add(node.context.resume);
      if (isLoopNode(node)) walk(node.loop.nodes);
    }
  };
  walk(loop.loop.nodes);
  return sources;
}

/** The sources a loop can export a session for: resumed inside it, defined outside it. */
export function exportableSources(loop: LoopNode): readonly string[] {
  const inside = new Set<string>();
  const walk = (nodes: readonly DagNode[]): void => {
    for (const node of nodes) {
      inside.add(node.id);
      if (isLoopNode(node)) walk(node.loop.nodes);
    }
  };
  walk(loop.loop.nodes);
  return [...sourcesResumedWithin(loop)].filter(sourceId => !inside.has(sourceId));
}

/** A session a loop body ended with for one source, under the key that names it. */
export interface LoopTip {
  key: string;
  cursor: SessionCursor;
}

/**
 * What a completed loop passes on for one source, from the sessions its body ended with:
 * a direct owner's final cursor, or a nested loop's export. Each tip's chain is its
 * recorded lineage plus itself, compared by session id, and tips are absorbed by
 * {@link absorb} against every session another tip's chain gave up (`resolves`). One chain left is the export. Diverged chains export their last shared
 * session, and every tip is dropped; when they share nothing beyond the session the loop
 * was entered with (`entry`), the loop exports nothing and its entry passes through.
 */
export function resolveLoopExport(
  tips: readonly LoopTip[],
  entry: SessionCursor | undefined
): { exported?: SessionCursor; dropped: readonly string[] } {
  const resolved = new Set(tips.flatMap(({ cursor }) => cursor.resolves ?? []));
  const kept = absorb(
    tips.map(({ key, cursor }) => [...(cursor.lineage ?? []), lineageEntry(key, cursor)]),
    entry => entry.sessionId,
    resolved
  );
  const [first, ...rest] = kept;
  if (first === undefined) return { dropped: [] };
  if (rest.length === 0)
    return { exported: cursorAt(first, first.length, [...resolved]), dropped: [] };
  let shared = first.length;
  for (const chain of rest) {
    let i = 0;
    while (i < shared && i < chain.length && chain[i]?.sessionId === first[i]?.sessionId) i++;
    shared = i;
  }
  const dropped = kept.map(chain => chain.at(-1)?.key ?? '');
  const entryIds = new Set(
    entry === undefined ? [] : [...(entry.lineage ?? []), entry].map(e => e.sessionId)
  );
  const last = first[shared - 1];
  if (last === undefined || entryIds.has(last.sessionId)) return { dropped };
  return { exported: cursorAt(first, shared), dropped };
}

function lineageEntry(key: string, cursor: SessionCursor): SessionLineageEntry {
  return {
    key,
    sessionId: cursor.sessionId,
    provider: cursor.provider,
    ...(cursor.model !== undefined ? { model: cursor.model } : {}),
  };
}

/** The session at `length` along a chain, with the entries before it as its lineage. */
function cursorAt(
  chain: readonly SessionLineageEntry[],
  length: number,
  resolves: readonly string[] = []
): SessionCursor {
  const at = chain[length - 1];
  if (at === undefined) throw new Error('cursorAt needs a non-empty chain');
  return {
    sessionId: at.sessionId,
    provider: at.provider,
    ...(at.model !== undefined ? { model: at.model } : {}),
    ...(length > 1 ? { lineage: chain.slice(0, length - 1) } : {}),
    ...(resolves.length > 0 ? { resolves: [...resolves] } : {}),
  };
}

/** The lineage of a session that started under `key` from `forked`. */
function forkedLineage(key: string, forked: SessionCursor): SessionLineageEntry[] {
  return [...(forked.lineage ?? []), lineageEntry(key, forked)];
}

/**
 * A completed loop's exports, one per exportable source with a resolved session, and the
 * branches it dropped. `bodyCursors` holds the body's direct owner cursors and its nested
 * loops' exports; `entryHandle(S)` is the session the loop was reached with for S.
 */
export function loopExports(
  loop: LoopNode,
  bodyCursors: ReadonlyMap<string, SessionCursor> | undefined,
  entryHandle: (sourceId: string) => SessionCursor | undefined
): {
  exports: readonly { key: string; sourceId: string; cursor: SessionCursor }[];
  dropped: readonly string[];
} {
  const bodyNodes = loop.loop.nodes;
  const bodyNodeIds = new Set(bodyNodes.map(n => n.id));
  const exports: { key: string; sourceId: string; cursor: SessionCursor }[] = [];
  const dropped: string[] = [];
  for (const sourceId of exportableSources(loop)) {
    const tipKeys = bodyNodes.flatMap(n =>
      isLoopNode(n)
        ? [exportedSessionKey(n.id, sourceId)]
        : isNodeContextResume(n.context) &&
            n.context.resume === sourceId &&
            ownsBodySessionCursor(n, bodyNodeIds)
          ? [n.id]
          : []
    );
    const tips = tipKeys.flatMap(key => {
      const cursor = bodyCursors?.get(key);
      return cursor === undefined ? [] : [{ key, cursor }];
    });
    const result = resolveLoopExport(tips, entryHandle(sourceId));
    dropped.push(...result.dropped);
    if (result.exported !== undefined) {
      exports.push({
        key: exportedSessionKey(loop.id, sourceId),
        sourceId,
        cursor: result.exported,
      });
    }
  }
  return { exports, dropped };
}

/**
 * The lineage `nodeId` starts from for `sourceId`, within one scope's `nodes`.
 * `leftSession(key)` holds when that key completed and left a session a later node may
 * fork. `entry` is the lineage the scope starts from: the source at top level, and inside
 * a loop body the lineage the loop itself was reached with.
 */
export function lineageAt(
  nodes: readonly DagNode[],
  nodeId: string,
  sourceId: string,
  leftSession: (key: string) => boolean,
  entry: ResumeLineage = SOURCE_LINEAGE
): ResumeLineage {
  return scopeLineage(nodes, sourceId, leftSession, entry).at(nodeId);
}

/** The point `nodeId`, which resumes `sourceId`, starts from. See {@link lineageAt}. */
export function resolveResumeLineage(
  nodes: readonly DagNode[],
  nodeId: string,
  sourceId: string,
  leftSession: (key: string) => boolean,
  entry: ResumeLineage | undefined
): ResumeFork {
  return forkOf(lineageAt(nodes, nodeId, sourceId, leftSession, entry), sourceId);
}

/** The sessions of every branch reaching a node that it does not continue, whole. */
function givenUpSessions(
  lineage: ResumeLineage,
  forked: SessionCursor,
  handleOf: (key: string) => SessionCursor | undefined
): string[] {
  const branches = lineage.tips.flatMap(tip => {
    const key = tip.at(-1);
    const handle = key === undefined ? undefined : handleOf(key);
    return handle === undefined ? [] : [handle];
  });
  return [
    ...givenUp(branches.map(sessionChain), sessionChain(forked)),
    ...branches.flatMap(handle => handle.resolves ?? []),
  ];
}

function sessionChain(cursor: SessionCursor): string[] {
  return [...(cursor.lineage ?? []).map(entry => entry.sessionId), cursor.sessionId];
}

/**
 * How a named resume of `sourceId` starts, the one rule the executor and the dry run share.
 * `handleOf(key)` is the session a key left, if any. A loop owner that already holds a turn
 * (`ownerCursor`) forks that turn; any other node forks the point the graph resolves.
 * `record` is what the session it completes in stores on its cursor: the sessions it was
 * forked from, and the sessions of every branch reaching it that it does not continue, so
 * a loop export treats it as their join (`resolveLoopExport`). Undefined when the key to
 * fork left no session, which the caller reports.
 */
export function namedStart(
  nodes: readonly DagNode[],
  nodeId: string,
  sourceId: string,
  handleOf: (key: string) => SessionCursor | undefined,
  entry: ResumeLineage | undefined,
  ownerCursor: SessionCursor | undefined
): {
  fork: ResumeFork;
  forked: SessionCursor | undefined;
  record?: NamedSessionRecord;
} {
  const lineage = lineageAt(nodes, nodeId, sourceId, key => handleOf(key) !== undefined, entry);
  const fork: ResumeFork =
    ownerCursor !== undefined
      ? { forkKey: nodeId, chain: [nodeId], dropped: [] }
      : forkOf(lineage, sourceId);
  const forked = ownerCursor ?? handleOf(fork.forkKey);
  if (forked === undefined) return { fork, forked };
  const resolves = [
    ...new Set([...(forked.resolves ?? []), ...givenUpSessions(lineage, forked, handleOf)]),
  ];

  return {
    fork,
    forked,
    record: {
      lineage: forkedLineage(fork.forkKey, forked),
      ...(resolves.length > 0 ? { resolves } : {}),
    },
  };
}

/**
 * Whether an agent node that names no session of its own continues the one `producer` left
 * before it. Parallel layers always start fresh, and so does `context: fresh`.
 *
 * A node of an included workflow continues only a session its own block made, so the block
 * continues the same sessions whoever composed it (#1764, #5740, #5786). Nodes of an include
 * nested in the block count as its own. A session from a loop's round before has no producer:
 * a block included in the loop's body starts fresh each round. When the whole loop was written
 * inside the block (`loopDepth`), its rounds share the block and continue as in any loop.
 * `context: 'shared'` opts out, for an author who wants the caller's thread to continue into
 * the block.
 */
export function inheritsSequentialSession(
  node: DagNode,
  producer: DagNode | undefined,
  isParallelLayer: boolean
): boolean {
  if (!isAgentNode(node) || isParallelLayer) return false;
  const { context } = node;
  if (context === 'fresh' || isNodeContextSame(context) || isNodeContextResume(context)) {
    return false;
  }
  if (context === 'shared') return true;
  const block = readComposedMeta(node)?.boundaries.at(-1);
  if (block === undefined || block.loopDepth !== undefined) return true;
  if (producer === undefined) return false;
  const { includeId } = block.boundary;
  return (readComposedMeta(producer)?.boundaries ?? []).some(
    ({ boundary }) => boundary.includeId === includeId
  );
}

/**
 * Whether the loaded workflow shows that no node but `nodeId` can start from the session
 * `fork` names, so adding a turn to it changes what nobody else reads. Nodes that resume the
 * same source one after the other take turns on it, which is what keeps a chain on one
 * session. A loop takes its turn too: it has ended before a node after it starts, and its
 * body always forks. Any other way to reach the session, now or in a later run, answers false.
 */
export function isOnlyConsumer(
  layers: readonly (readonly DagNode[])[],
  nodeId: string,
  sourceId: string,
  fork: ResumeFork,
  workflowPersistSessions: boolean
): boolean {
  if (fork.dropped.length > 0) return false;
  const nodes = layers.flat();
  const start = nodes.find(node => node.id === fork.forkKey);
  if (start === undefined || !isAgentNode(start)) return false;
  if (isNodeContextSame(start.context) || nodeUsesPersistedScope(start, workflowPersistSessions)) {
    return false;
  }

  // A later node reaches the session by naming its node, or the source that node resumed.
  const names = new Set([start.id]);
  if (isNodeContextResume(start.context)) names.add(start.context.resume);
  const upstreamOf = transitiveDepsLookup(nodes);
  const upstream = upstreamOf(nodeId);
  const mayStartThere = (other: DagNode): boolean => {
    if (other.id === nodeId) return false;
    const otherUpstream = upstreamOf(other.id);
    if (!otherUpstream.has(start.id)) return false;
    const takesTurns = otherUpstream.has(nodeId) || upstream.has(other.id);
    return resumedSources(other).some(
      source => names.has(source) && !(source === sourceId && takesTurns)
    );
  };
  return !nodes.some(mayStartThere) && !sequentiallyInherited(layers, start, nodeId);
}

function resumedSources(node: DagNode): readonly string[] {
  if (isLoopNode(node)) return [...sourcesResumedWithin(node)];
  return isNodeContextResume(node.context) ? [node.context.resume] : [];
}

/**
 * Whether a node between `start` and `nodeId` could continue `start`'s session as the one
 * before it. A parallel layer ends the sequence.
 */
function sequentiallyInherited(
  layers: readonly (readonly DagNode[])[],
  start: DagNode,
  nodeId: string
): boolean {
  const layerOf = (id: string): number => layers.findIndex(l => l.some(node => node.id === id));
  const first = layerOf(start.id);
  if ((layers[first]?.length ?? 0) > 1) return false;
  for (const layer of layers.slice(first + 1, layerOf(nodeId))) {
    if (layer.length > 1) return false;
    if (layer.some(node => inheritsSequentialSession(node, start, false))) return true;
  }
  return false;
}

/** Where a lineage meets: its tips' longest common prefix; every tip beyond it is dropped. */
function forkOf(lineage: ResumeLineage, sourceId: string): ResumeFork {
  const [first = [], ...rest] = lineage.tips;
  let shared = first.length;
  for (const tip of rest) {
    let i = 0;
    while (i < shared && i < tip.length && tip[i] === first[i]) i++;
    shared = i;
  }
  const chain = first.slice(0, shared);
  const dropped = lineage.tips.flatMap(tip => (tip.length > shared ? [tip.at(-1) ?? ''] : []));
  return { forkKey: chain.at(-1) ?? sourceId, chain, dropped };
}

/** Lineages of one scope's nodes, memoized so a wide diamond is walked once. */
function scopeLineage(
  nodes: readonly DagNode[],
  sourceId: string,
  leftSession: (key: string) => boolean,
  entry: ResumeLineage
): { at: (nodeId: string) => ResumeLineage } {
  const byId = new Map(nodes.map(n => [n.id, n]));
  const memo = new Map<string, ResumeLineage>();

  const at = (nodeId: string): ResumeLineage => {
    const deps = byId.get(nodeId)?.depends_on ?? [];
    return deps.length === 0 ? entry : merge(deps.map(out));
  };

  const out = (nodeId: string): ResumeLineage => {
    const known = memo.get(nodeId);
    if (known !== undefined) return known;
    const node = byId.get(nodeId);
    const before = at(nodeId);
    let result = before;
    if (node !== undefined && isNodeContextResume(node.context)) {
      // A resumer joins whatever branches reached it: it continues their shared point.
      if (node.context.resume === sourceId && leftSession(nodeId)) {
        result = joined(before, sourceId, nodeId);
      }
    } else if (node !== undefined && isLoopNode(node)) {
      // A loop's own export, chosen from what its owners actually forked.
      const exportKey = exportedSessionKey(nodeId, sourceId);
      if (leftSession(exportKey)) result = joined(before, sourceId, exportKey);
    }
    memo.set(nodeId, result);
    return result;
  };

  return { at };
}

/** What a resumer (or a loop's export) under `key` passes on: one chain, its branches resolved. */
function joined(before: ResumeLineage, sourceId: string, key: string): ResumeLineage {
  const fork = forkOf(before, sourceId);
  return {
    tips: [[...fork.chain, key]],
    resolved: [...before.resolved, ...givenUp(before.tips, fork.chain)],
  };
}

/** Merge the lineages reaching a node: its tips, absorbed by {@link absorb}. */
function merge(inputs: readonly ResumeLineage[]): ResumeLineage {
  const resolved = new Set(inputs.flatMap(i => i.resolved));
  return {
    tips: absorb(
      inputs.flatMap(i => i.tips),
      key => key,
      resolved
    ),
    resolved: [...resolved],
  };
}

/**
 * What a join gives up: every id of the chains it does not continue, past what they share
 * with the chain it keeps. Chains are paths of one fork tree, so an id stands for its whole
 * prefix: giving up the last step of a branch gives up every step of it.
 */
function givenUp(chains: readonly (readonly string[])[], kept: readonly string[]): string[] {
  const keptIds = new Set(kept);
  return chains.flatMap(chain => chain.filter(id => !keptIds.has(id)));
}

/**
 * The one absorption rule, for key chains in the graph and session chains in a loop's
 * export. A chain ending in an id some join gave up is a step of a resolved branch, so the
 * join absorbs it. A chain that is a prefix of another is absorbed by it: the longer one
 * holds its turns. Diverged chains that are neither all stay.
 */
function absorb<T>(
  chains: readonly (readonly T[])[],
  id: (step: T) => string,
  resolved: ReadonlySet<string>
): (readonly T[])[] {
  const ids = (chain: readonly T[]): string[] => chain.map(id);
  const live = chains.filter(chain => {
    const last = chain.at(-1);
    return last === undefined || !resolved.has(id(last));
  });
  const distinct = [...new Map(live.map(chain => [ids(chain).join('\n'), chain])).values()];
  const isStrictPrefix = (a: readonly T[], b: readonly T[]): boolean =>
    a.length < b.length && a.every((step, i) => b[i] !== undefined && id(b[i]) === id(step));
  return distinct.filter(chain => !distinct.some(other => isStrictPrefix(chain, other)));
}
