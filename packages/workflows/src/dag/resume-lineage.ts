/**
 * Which session a `context: { resume: S }` node continues (#6470).
 *
 * The answer comes from the dependency graph, never from timing, so a run, its retries
 * and its run resume all fork the same point. A node continues the newest completed
 * upstream node that itself resumed S, or S when there is none. Resumers on parallel
 * branches stay unresolved until a later resumer of S joins them: it continues their last
 * shared point and names the branches it gave up. A completed loop_group counts as a
 * resumer for the nodes after it, through the session it exports: the newest one all its
 * owners (nested groups included) continued, chosen by {@link resolveGroupExport} from
 * the lineage each owner's session recorded.
 *
 * S and every fork stay immutable: the provider always forks the chosen session.
 */
import type {
  DagNode,
  LoopGroupNode,
  NodeContext,
  SessionCursor,
  SessionLineageEntry,
} from '../schemas';
import { isLoopGroupNode, isNodeContextResume, isNodeContextSame } from '../schemas';
import { resolvedBodyNodes } from '../graph-plan';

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

/** A node's starting point for its source: the key it forks, and the branches it gave up. */
export interface ResumeFork {
  /** The handle key to fork: the shared chain's last key, or the source itself. */
  forkKey: string;
  /** The chain the fork point ends, after the source. */
  chain: readonly string[];
  dropped: readonly string[];
}

export const SOURCE_LINEAGE: ResumeLineage = { tips: [[]], resolved: [] };

/**
 * A loop_group body node owns a private session cursor continued across iterations when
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
 * Reserved step marker for a loop group's exported session. Authored node ids may not
 * contain it, so an export key never equals a node id or a step path.
 */
export const RESUME_EXPORT_MARKER = '__archon_resume__';

/**
 * The one spelling of the handle key under which a completed loop group passes on its
 * session for `sourceId`. Its checkpoint row has the same key after the group's step prefix.
 */
export function exportedSessionKey(groupId: string, sourceId: string): string {
  return `${groupId}${RESUME_EXPORT_MARKER}${sourceId}`;
}

export function isExportedSessionKey(key: string): boolean {
  return key.includes(RESUME_EXPORT_MARKER);
}

/** Every source a node inside the group resumes, nested groups included. */
export function sourcesResumedWithin(group: LoopGroupNode): ReadonlySet<string> {
  const sources = new Set<string>();
  const walk = (nodes: readonly DagNode[]): void => {
    for (const node of nodes) {
      if (isNodeContextResume(node.context)) sources.add(node.context.resume);
      if (isLoopGroupNode(node)) walk(resolvedBodyNodes(node.loop_group));
    }
  };
  walk(resolvedBodyNodes(group.loop_group));
  return sources;
}

/** The sources a group can export a session for: resumed inside it, defined outside it. */
export function exportableSources(group: LoopGroupNode): readonly string[] {
  const inside = new Set<string>();
  const walk = (nodes: readonly DagNode[]): void => {
    for (const node of nodes) {
      inside.add(node.id);
      if (isLoopGroupNode(node)) walk(resolvedBodyNodes(node.loop_group));
    }
  };
  walk(resolvedBodyNodes(group.loop_group));
  return [...sourcesResumedWithin(group)].filter(sourceId => !inside.has(sourceId));
}

/** A session a group body ended with for one source, under the key that names it. */
export interface GroupTip {
  key: string;
  cursor: SessionCursor;
}

/**
 * What a completed group passes on for one source, from the sessions its body ended with:
 * a direct owner's final cursor, or a nested group's export. Each tip's chain is its
 * recorded lineage plus itself, compared by session id. A tip whose session another tip's
 * chain joined and gave up (`resolves`) is absorbed, and so is a chain that is a prefix of
 * another. One chain left is the export. Diverged chains export their last shared
 * session, and every tip is dropped; when they share nothing beyond the session the group
 * was entered with (`entry`), the group exports nothing and its entry passes through.
 */
export function resolveGroupExport(
  tips: readonly GroupTip[],
  entry: SessionCursor | undefined
): { exported?: SessionCursor; dropped: readonly string[] } {
  // A tip another tip's chain joined and gave up is resolved, as it is at a top-level join.
  const resolved = new Set(tips.flatMap(({ cursor }) => cursor.resolves ?? []));
  const chains = tips
    .filter(({ cursor }) => !resolved.has(cursor.sessionId))
    .map(({ key, cursor }) => [...(cursor.lineage ?? []), lineageEntry(key, cursor)]);
  const ids = (chain: readonly SessionLineageEntry[]): string =>
    chain.map(e => e.sessionId).join('\n');
  const isStrictPrefix = (a: readonly SessionLineageEntry[], b: readonly SessionLineageEntry[]) =>
    a.length < b.length && a.every((e, i) => b[i]?.sessionId === e.sessionId);
  const distinct = [...new Map(chains.map(chain => [ids(chain), chain])).values()];
  const kept = distinct.filter(chain => !distinct.some(other => isStrictPrefix(chain, other)));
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

/** The lineage a session forked under `key` from `forked` descends from. */
function forkedLineage(key: string, forked: SessionCursor): SessionLineageEntry[] {
  return [...(forked.lineage ?? []), lineageEntry(key, forked)];
}

/**
 * A completed group's exports, one per exportable source with a resolved session, and the
 * branches it dropped. `bodyCursors` holds the body's direct owner cursors and its nested
 * groups' exports; `entryHandle(S)` is the session the group was reached with for S.
 */
export function groupExports(
  group: LoopGroupNode,
  bodyCursors: ReadonlyMap<string, SessionCursor> | undefined,
  entryHandle: (sourceId: string) => SessionCursor | undefined
): {
  exports: readonly { key: string; sourceId: string; cursor: SessionCursor }[];
  dropped: readonly string[];
} {
  const bodyNodes = resolvedBodyNodes(group.loop_group);
  const bodyNodeIds = new Set(bodyNodes.map(n => n.id));
  const exports: { key: string; sourceId: string; cursor: SessionCursor }[] = [];
  const dropped: string[] = [];
  for (const sourceId of exportableSources(group)) {
    const tipKeys = bodyNodes.flatMap(n =>
      isLoopGroupNode(n)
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
    const result = resolveGroupExport(tips, entryHandle(sourceId));
    dropped.push(...result.dropped);
    if (result.exported !== undefined) {
      exports.push({
        key: exportedSessionKey(group.id, sourceId),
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
 * a loop_group body the lineage the group itself was reached with.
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

/** The point `nodeId`, which resumes `sourceId`, forks. See {@link lineageAt}. */
export function resolveResumeLineage(
  nodes: readonly DagNode[],
  nodeId: string,
  sourceId: string,
  leftSession: (key: string) => boolean,
  entry: ResumeLineage | undefined
): ResumeFork {
  return forkOf(lineageAt(nodes, nodeId, sourceId, leftSession, entry), sourceId);
}

/** What a named session records on its cursor. */
export interface NamedSessionRecord {
  lineage: SessionLineageEntry[];
  resolves?: string[];
}

/** The sessions of every branch reaching a node that it does not continue. */
function givenUpSessions(
  lineage: ResumeLineage,
  fork: ResumeFork,
  handleOf: (key: string) => SessionCursor | undefined
): string[] {
  return lineage.tips.flatMap(tip => {
    const key = tip.at(-1);
    const sessionId =
      key === undefined || key === fork.forkKey ? undefined : handleOf(key)?.sessionId;
    return sessionId === undefined ? [] : [sessionId];
  });
}

/**
 * How a named resume of `sourceId` starts, the one rule the executor and the dry run share.
 * `handleOf(key)` is the session a key left, if any. A loop owner that already holds a turn
 * (`ownerCursor`) forks that turn; any other node forks the point the graph resolves.
 * `record` is what the session it completes in stores on its cursor: the sessions it was
 * forked from, and the sessions of every branch reaching it that it does not continue, so
 * a group export treats it as their join (`resolveGroupExport`). Undefined when the key to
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
    ...new Set([...(forked.resolves ?? []), ...givenUpSessions(lineage, fork, handleOf)]),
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
    } else if (node !== undefined && isLoopGroupNode(node)) {
      // A group's own export, chosen from what its owners actually forked.
      const exportKey = exportedSessionKey(nodeId, sourceId);
      if (leftSession(exportKey)) result = joined(before, sourceId, exportKey);
    }
    memo.set(nodeId, result);
    return result;
  };

  return { at };
}

/** What a resumer (or a group's export) under `key` passes on: one chain, its branches resolved. */
function joined(before: ResumeLineage, sourceId: string, key: string): ResumeLineage {
  const fork = forkOf(before, sourceId);
  return { tips: [[...fork.chain, key]], resolved: [...before.resolved, ...fork.dropped] };
}

/**
 * The fork chains form a tree rooted at the source. A chain that is a prefix of another
 * is absorbed by it: the longer one already holds its turns. A chain ending in a branch an
 * upstream resumer resolved is absorbed by that resumer. Diverged chains all stay.
 */
function merge(inputs: readonly ResumeLineage[]): ResumeLineage {
  const isStrictPrefix = (a: readonly string[], b: readonly string[]): boolean =>
    a.length < b.length && a.every((key, i) => b[i] === key);
  const resolved = new Set(inputs.flatMap(i => i.resolved));
  const all = inputs.flatMap(i => i.tips).filter(tip => !resolved.has(tip.at(-1) ?? ''));
  const distinct = [...new Map(all.map(tip => [tip.join('\n'), tip])).values()];
  return {
    tips: distinct.filter(tip => !distinct.some(other => isStrictPrefix(tip, other))),
    resolved: [...resolved],
  };
}
