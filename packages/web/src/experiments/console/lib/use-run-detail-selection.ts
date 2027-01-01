import { useCallback, useLayoutEffect, useMemo } from 'react';
import { useSearchParams } from 'react-router';
import { DETAIL_VIEWS, type DetailView, type NodeFilterOption } from '../components/StreamToolbar';
import type { LoopRound, RoundPath } from '../primitives/event';
import { readPreference, writePreference } from './browser-preference';
import { isSameRound } from './loop-rounds';

const VIEW_KEY = 'archon.console.detailView';
const NODE_KEY = 'archon.console.runNodeSelection';

function parseView(value: string | null): DetailView {
  return DETAIL_VIEWS.find(view => view === value) ?? 'log';
}

/** The remembered node; empty or absent means all nodes. */
function readStoredNode(): string | null {
  return readPreference(NODE_KEY) || null;
}

/** A round in the URL: one `loop` and one `round` parameter per loop, outermost first. */
function parseRound(params: URLSearchParams): RoundPath | null {
  const iterations = params.getAll('round');
  const path = params
    .getAll('loop')
    .map((groupId, depth) => ({ groupId, iteration: Number(iterations[depth]) }));
  return path.length > 0 ? path : null;
}

function writeRound(params: URLSearchParams, round: RoundPath | null): void {
  params.delete('loop');
  params.delete('round');
  for (const { groupId, iteration } of round ?? []) {
    params.append('loop', groupId);
    params.append('round', String(iteration));
  }
}

export interface RunDetailSelection {
  view: DetailView;
  /** null is every node. */
  node: string | null;
  /** The chosen round of a loop; null follows the current one. */
  round: RoundPath | null;
}

export function useRunDetailSelection(
  nodeOptions: NodeFilterOption[],
  loopRounds: readonly LoopRound[],
  loaded: boolean
) {
  const [params, setParams] = useSearchParams();
  const requestedRound = useMemo(() => parseRound(params), [params]);
  const unknownRound =
    loaded &&
    requestedRound !== null &&
    !loopRounds.some(r => isSameRound(r.loop_group_path, requestedRound));
  const round = unknownRound ? null : requestedRound;
  const view = parseView(params.get('view') ?? readPreference(VIEW_KEY));
  const explicitNode = params.get('node');
  const requestedNode = explicitNode !== null ? explicitNode || null : readStoredNode();
  const node =
    explicitNode === null &&
    loaded &&
    requestedNode !== null &&
    !nodeOptions.some(option => option.id === requestedNode)
      ? null
      : requestedNode;

  useLayoutEffect(() => {
    if (params.get('view') !== view || unknownRound || (loaded && explicitNode !== (node ?? ''))) {
      const next = new URLSearchParams(params);
      next.set('view', view);
      // Validate a stored node before promoting it to an explicit URL selection.
      if (explicitNode !== null || loaded) next.set('node', node ?? '');
      if (unknownRound) writeRound(next, null);
      setParams(next, { replace: true });
    }
    // The URL owns the selection; these are only where the next run page starts.
    writePreference(VIEW_KEY, view);
    if (loaded) {
      writePreference(NODE_KEY, node ?? '');
    }
  }, [params, setParams, view, node, unknownRound, loaded, explicitNode]);

  const select = useCallback(
    (change: Partial<RunDetailSelection>): void => {
      const to = { view, node, round, ...change };
      if (to.view === view && to.node === node && isSameRound(to.round ?? [], round ?? [])) return;
      const next = new URLSearchParams(params);
      next.set('view', to.view);
      next.set('node', to.node ?? '');
      writeRound(next, to.round);
      setParams(next);
    },
    [params, setParams, view, node, round]
  );

  return { view, selectedNodeId: node, round, select };
}
