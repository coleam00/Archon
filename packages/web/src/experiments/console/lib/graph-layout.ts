/**
 * Where the graph's steps and boxes go. Every open box is laid out on its own and is then one
 * item of its size in the layout around it, so a level never needs to know what a box holds.
 */
import dagre from '@dagrejs/dagre';
import type { GraphItem } from '../primitives/workflow-graph';

// Full-canvas node dimensions (design v3: 168×46). dagre positions by center.
export const NODE_W = 168;
export const NODE_H = 46;
/** The space round the whole graph. */
export const PADDING = 30;
/** An open box's header, over its steps. */
export const BOX_HEADER_H = 52;
/** An open box holds its name and a loop's round choice on one line. */
const BOX_MIN_W = 320;
const RANK_SEP = 58;
const NODE_SEP = 32;
const BOX_PADDING = 20;

export interface PlacedItem {
  item: GraphItem;
  x: number;
  y: number;
  width: number;
  height: number;
  /** An open box's own layout, drawn under its header; null for a step or a closed box. */
  inner: GraphLayout | null;
}

interface Edge {
  from: string;
  to: string;
  /** Orthogonal elbow path (design v3 connectors). */
  d: string;
}

export interface GraphLayout {
  items: PlacedItem[];
  edges: Edge[];
  width: number;
  height: number;
}

export function itemKey(item: GraphItem): string {
  return item.type === 'step' ? `step:${item.id}` : item.key;
}

type Size = Pick<PlacedItem, 'item' | 'width' | 'height' | 'inner'>;

function measured(item: GraphItem): Size {
  if (item.type === 'step' || !item.open)
    return { item, width: NODE_W, height: NODE_H, inner: null };
  const inner = layoutGraph(item.items, BOX_PADDING);
  return {
    item,
    width: Math.max(inner.width, BOX_MIN_W),
    height: inner.height + BOX_HEADER_H,
    inner,
  };
}

export function layoutGraph(items: readonly GraphItem[], padding = PADDING): GraphLayout {
  const g = new dagre.graphlib.Graph();
  g.setDefaultEdgeLabel(() => ({}));
  g.setGraph({
    rankdir: 'TB',
    ranksep: RANK_SEP,
    nodesep: NODE_SEP,
    marginx: padding,
    marginy: padding,
  });

  const sizes = new Map(items.map(item => [itemKey(item), measured(item)]));
  // A dependency on a step inside a box is drawn to the box, open or closed.
  const owner = new Map(
    items.flatMap(item =>
      (item.type === 'step' ? [item.id] : item.members).map(id => [id, itemKey(item)] as const)
    )
  );
  for (const [key, { width, height }] of sizes) g.setNode(key, { width, height });
  for (const item of items) {
    const key = itemKey(item);
    for (const dep of item.dependsOn) {
      // Only set edges whose source exists (robust against malformed DAGs).
      const from = owner.get(dep);
      if (from !== undefined && from !== key) g.setEdge(from, key);
    }
  }

  dagre.layout(g);

  const placed = new Map<string, PlacedItem>();
  for (const [key, size] of sizes) {
    const center = g.node(key) as { x: number; y: number };
    placed.set(key, {
      ...size,
      x: center.x - size.width / 2,
      y: center.y - size.height / 2,
    });
  }

  const edges = g.edges().flatMap((e): Edge[] => {
    const a = placed.get(e.v);
    const b = placed.get(e.w);
    return a === undefined || b === undefined ? [] : [{ from: e.v, to: e.w, d: elbow(a, b) }];
  });
  const graph = g.graph();
  return {
    items: [...placed.values()],
    edges,
    width: graph.width ?? 0,
    height: graph.height ?? 0,
  };
}

/**
 * Orthogonal elbow connector (design v3): from the source's bottom center, across at the
 * midpoint between ranks, into the target's top center.
 */
function elbow(a: PlacedItem, b: PlacedItem): string {
  const ax = a.x + a.width / 2;
  const ay = a.y + a.height;
  const bx = b.x + b.width / 2;
  const by = b.y;
  return ax === bx
    ? `M${ax.toString()},${ay.toString()} V${by.toString()}`
    : `M${ax.toString()},${ay.toString()} V${(ay + (by - ay) / 2).toString()} H${bx.toString()} V${by.toString()}`;
}
