import { useMemo, useRef, type CSSProperties, type ReactElement } from 'react';
import { useEntity } from '../store/cache';
import { K } from '../store/keys';
import * as skill from '../skills';
import type { GraphItem, GraphStep, WorkflowGraphNode } from '../primitives/workflow-graph';
import type { LoopRound, RoundPath, RunNodeState } from '../primitives/event';
import type { WaitingStep } from '../primitives/run';
import {
  BOX_HEADER_H,
  itemKey,
  layoutGraph,
  NODE_H,
  NODE_W,
  PADDING,
  type GraphLayout,
  type PlacedItem,
} from '../lib/graph-layout';
import { buildRunGraph } from '../lib/run-graph';
import type { KnownPath } from '../lib/run-paths';
import { KIND_GLYPH, kindWord, statusBorder, statusFill, statusGlyphClass } from './graph-status';
import { GraphBox, nameInLoop } from './GraphBox';
import { ReadFailure } from './ReadFailure';
import { useGraphFit } from './useGraphFit';

interface RunGraphPanelProps {
  runId: string;
  /** The run detail's paths; the recorded workflow source among them keys the graph (`K.runGraph`). */
  knownPaths: readonly KnownPath[];
  /** The engine's node states (`run.nodes`). */
  nodes: readonly RunNodeState[];
  /** The engine's record of each round of each loop (`run.loop_rounds`). */
  loopRounds: readonly LoopRound[];
  /** The round the operator chose; null follows the current one. */
  round: RoundPath | null;
  onRoundChange: (round: RoundPath | null) => void;
  waitingStep: WaitingStep | null;
  /** The run has ended: a step the engine still reports as running is not finished. */
  ended: boolean;
  /** The boxes the operator opened or closed, by key. */
  openBoxes: ReadonlyMap<string, boolean>;
  onToggleBox: (key: string, open: boolean) => void;
  /** False once the run's owner is not observed live: running nodes stop pulsing. */
  live: boolean;
  selectedNodeId: string | null;
  /** The step the main stream should show, and the round it was clicked in. */
  onNodeSelect: (nodeId: string, round: RoundPath | null) => void;
}

/** The canvas frame's padding (`p-6`), kept round a fitted graph. */
const FRAME_PAD = 24;

/**
 * Full-canvas DAG view. Uses dagre (rankdir=TB) so parallel nodes sit side
 * by side and fan-in/out are visible. A loop and an included workflow are boxes
 * that open in place; a loop shows one round at a time (lib/run-graph.ts). Click
 * a step to jump the stream to that step, in the round shown.
 *
 * Renders as a full-width content panel — the calling layout provides the
 * outer flex container (no internal border/aside).
 */
export function RunGraphPanel({
  runId,
  knownPaths,
  nodes,
  loopRounds,
  round,
  onRoundChange,
  waitingStep,
  ended,
  openBoxes,
  onToggleBox,
  live,
  selectedNodeId,
  onNodeSelect,
}: RunGraphPanelProps): ReactElement {
  const sourceRoot = knownPaths.find(p => p.kind === 'workflow_source')?.path ?? null;
  const {
    data: graphNodes,
    error,
    refetch,
  } = useEntity<WorkflowGraphNode[]>(K.runGraph(runId, sourceRoot), () => skill.getRunGraph(runId));

  const items = useMemo(
    () =>
      graphNodes === undefined
        ? null
        : buildRunGraph({ graphNodes, nodes, loopRounds, round, waitingStep, ended, openBoxes }),
    [graphNodes, nodes, loopRounds, round, waitingStep, ended, openBoxes]
  );

  return (
    <>
      {error && (
        <div className="p-6">
          <ReadFailure retry={refetch}>Could not load graph: {error.message}</ReadFailure>
        </div>
      )}
      {items !== null ? (
        <WorkflowGraphCanvas
          items={items}
          live={live}
          selectedNodeId={selectedNodeId}
          onStepSelect={step => {
            onNodeSelect(step.id, step.round);
          }}
          onToggleBox={onToggleBox}
          onChooseRound={(key, next) => {
            // The box stays open when it stops showing a chosen round.
            onToggleBox(key, true);
            onRoundChange(next);
          }}
        />
      ) : !error ? (
        <div className="p-6 text-console-12 text-text-tertiary">Loading graph…</div>
      ) : null}
    </>
  );
}

/** What every level of a canvas draws its steps and boxes with. */
interface GraphDrawing {
  live: boolean;
  selectedNodeId?: string | null;
  onStepSelect?: (step: GraphStep) => void;
  onToggleBox?: (key: string, open: boolean) => void;
  onChooseRound?: (key: string, round: RoundPath | null) => void;
  /** A step's name as a person reads it; the engine id when not given. */
  labelOf?: (nodeId: string) => string;
  /** Show each step's kind under its name, and an arrowhead on every edge. */
  detailed?: boolean;
  /** Leave a step the run has not reached at full strength (a static picture of a workflow). */
  plain?: boolean;
}

interface WorkflowGraphCanvasProps extends GraphDrawing {
  items: readonly GraphItem[];
  /**
   * Fill the parent's height and centre in it (the run page); otherwise open fitted to the
   * frame's width and the height its scroller leaves it (`useGraphFit`), never enlarged.
   */
  fill?: boolean;
}

/**
 * The DAG itself: dagre (rankdir=TB) layout, orthogonal connectors and one button per step. The
 * run page draws it with the engine's node states; the factory draws a stage's workflow with it
 * (`detailed`, `plain`), highlighting the step an item runs at.
 */
export function WorkflowGraphCanvas({
  items,
  fill = true,
  ...drawing
}: WorkflowGraphCanvasProps): ReactElement {
  const laid = useMemo(() => layoutGraph(items), [items]);
  const size = {
    width: Math.max(laid.width, NODE_W + PADDING * 2),
    height: Math.max(laid.height, NODE_H + PADDING * 2),
  };
  const frame = useRef<HTMLDivElement>(null);
  const k = useGraphFit(frame, size, FRAME_PAD, !fill);

  const graph = (
    <div
      className={fill ? 'relative mt-7' : 'relative'}
      style={fill ? size : { ...size, transform: `scale(${String(k)})`, transformOrigin: '0 0' }}
    >
      <GraphLevel layout={laid} drawing={drawing} />
    </div>
  );

  return (
    <div
      ref={frame}
      className={`flex w-full overflow-auto p-6 ${fill ? 'h-full justify-center' : ''}`}
      // Dotted canvas (design v3 .rd-graph).
      style={{
        background:
          'radial-gradient(circle at 1px 1px, color-mix(in oklch, white, transparent 95%) 1px, transparent 0) 0 0 / 26px 26px',
      }}
    >
      {fill ? (
        graph
      ) : (
        // The fitted drawing's own size, so the frame holds it with no empty band.
        <div className="m-auto shrink-0" style={{ width: size.width * k, height: size.height * k }}>
          {graph}
        </div>
      )}
    </div>
  );
}

/** One layout's connectors, steps and boxes; an open box holds the next level. */
function GraphLevel({
  layout: { items, edges, width, height },
  drawing,
}: {
  layout: GraphLayout;
  drawing: GraphDrawing;
}): ReactElement {
  const { detailed = false, selectedNodeId = null } = drawing;
  return (
    <>
      <svg className="absolute inset-0 overflow-visible" width={width} height={height} aria-hidden>
        {detailed ? (
          <defs>
            <marker
              id="wg-head"
              viewBox="0 0 10 10"
              refX="9"
              refY="5"
              markerWidth="7"
              markerHeight="7"
              orient="auto-start-reverse"
            >
              <path d="M0,1 L9,5 L0,9 z" fill="color-mix(in oklch, white, transparent 45%)" />
            </marker>
          </defs>
        ) : null}
        {edges.map(e => (
          <path
            key={`${e.from}→${e.to}`}
            d={e.d}
            fill="none"
            stroke="color-mix(in oklch, white, transparent 84%)"
            strokeWidth={1.5}
            markerEnd={detailed ? 'url(#wg-head)' : undefined}
          />
        ))}
      </svg>
      {items.map(({ item, ...placed }) => {
        const key = itemKey(item);
        return item.type === 'step' ? (
          <GraphNode
            key={key}
            step={item}
            placed={placed}
            selected={item.id === selectedNodeId}
            drawing={drawing}
          />
        ) : (
          <GraphBox
            key={key}
            box={item}
            placed={placed}
            live={drawing.live}
            selected={item.box === 'loop' && item.node.id === selectedNodeId}
            onToggle={open => drawing.onToggleBox?.(key, open)}
            onChooseRound={round => drawing.onChooseRound?.(key, round)}
          >
            {placed.inner === null ? null : (
              <div
                className="absolute"
                style={{
                  left: (placed.width - placed.inner.width) / 2,
                  top: BOX_HEADER_H,
                  width: placed.inner.width,
                  height: placed.inner.height,
                }}
              >
                <GraphLevel layout={placed.inner} drawing={drawing} />
              </div>
            )}
          </GraphBox>
        );
      })}
    </>
  );
}

function stepTitle(
  step: GraphStep,
  { labelOf, plain }: Pick<GraphDrawing, 'labelOf' | 'plain'>
): string {
  const named = `${labelOf?.(step.id) ?? step.id} · ${kindWord(step.kind)}`;
  return plain === true ? named : `${named} · ${step.look}`;
}

interface GraphNodeProps {
  step: GraphStep;
  placed: Omit<PlacedItem, 'item'>;
  selected: boolean;
  drawing: GraphDrawing;
}

function GraphNode({
  step,
  placed,
  selected,
  drawing: { live, labelOf, detailed = false, plain = false, onStepSelect },
}: GraphNodeProps): ReactElement {
  const { look } = step;
  const label = labelOf?.(step.id) ?? nameInLoop(step);
  const failed = look === 'failed';
  const dimmed = !plain && (look === 'pending' || look === 'skipped');
  const style: CSSProperties = {
    left: placed.x,
    top: placed.y,
    width: placed.width,
    height: placed.height,
    backgroundColor: statusFill(look),
    borderColor: statusBorder(look),
    boxShadow:
      failed && !selected
        ? '0 0 0 3px color-mix(in oklch, var(--error), transparent 94%)'
        : undefined,
  };

  return (
    <button
      type="button"
      onClick={() => onStepSelect?.(step)}
      aria-pressed={selected}
      data-step={step.id}
      title={stepTitle(step, { labelOf, plain })}
      className={`absolute flex items-center gap-2.5 overflow-hidden rounded-lg border px-3.5 text-left transition-colors hover:brightness-110 ${
        look === 'running' && live ? 'animate-pulse' : ''
      } ${dimmed && !selected ? 'opacity-60' : ''} ${selected ? 'ring-2 ring-accent-bright ring-offset-2 ring-offset-surface' : ''}`}
      style={style}
    >
      <span
        aria-hidden
        className={`shrink-0 font-mono text-console-15 font-bold leading-none ${statusGlyphClass(look)}`}
      >
        {KIND_GLYPH[step.kind]}
      </span>
      <span className="flex min-w-0 flex-1 flex-col">
        <span
          className={`truncate font-semibold ${detailed ? 'text-console-13' : 'font-mono text-console-13'} ${
            failed ? 'text-error' : dimmed ? 'text-text-secondary' : 'text-text-primary'
          }`}
        >
          {label}
        </span>
        {detailed ? (
          <span className="truncate text-console-11 uppercase tracking-console-label text-text-tertiary">
            {kindWord(step.kind)}
          </span>
        ) : null}
      </span>
    </button>
  );
}
