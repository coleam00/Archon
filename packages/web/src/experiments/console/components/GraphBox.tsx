import type { ReactElement, ReactNode } from 'react';
import type { GraphStep, IncludeBox, LoopBox } from '../primitives/workflow-graph';
import type { RoundPath } from '../primitives/event';
import type { NodeLook } from '../lib/node-look';
import { BOX_HEADER_H, type PlacedItem } from '../lib/graph-layout';
import { CompactSelect } from './CompactSelect';
import { KIND_GLYPH, kindWord, statusBorder, statusFill, statusGlyphClass } from './graph-status';

/** A step's name inside its loop: its id without the `<loop>.` the drawn box already says. */
export function nameInLoop({ id, loopGroup }: Pick<GraphStep, 'id' | 'loopGroup'>): string {
  return loopGroup === null ? id : id.slice(loopGroup.length + 1);
}

/** "Round 3 of 24". An answer can take a loop past its limit, and then the limit stands beside it. */
function roundText({ shown, limit }: LoopBox): string {
  const round = shown?.loop_group_path.at(-1)?.iteration;
  if (round === undefined) return 'No round yet';
  if (limit === undefined) return `Round ${round.toString()}`;
  return round > limit
    ? `Round ${round.toString()}, limit ${limit.toString()}`
    : `Round ${round.toString()} of ${limit.toString()}`;
}

/** An include shows no state, because the engine keeps none for one. */
function boxLook(box: LoopBox | IncludeBox): NodeLook | null {
  if (box.waiting) return 'waiting';
  return box.box === 'loop' ? box.node.look : null;
}

/** What a box's header says. */
function boxText(
  box: LoopBox | IncludeBox,
  look: NodeLook | null
): { glyph: string; name: string; detail: string; title: string } {
  const state = look === null ? '' : ` · ${look}`;
  if (box.box === 'loop') {
    const { node } = box;
    return {
      glyph: KIND_GLYPH[node.kind],
      name: nameInLoop(node),
      detail: roundText(box),
      title: `${node.id} · ${kindWord(node.kind)}${state}`,
    };
  }
  const name = decodeURIComponent(box.include);
  return {
    glyph: '⧈',
    name,
    detail: box.workflow,
    title: `${name} · includes ${box.workflow}${state}`,
  };
}

interface GraphBoxProps {
  box: LoopBox | IncludeBox;
  placed: Omit<PlacedItem, 'item'>;
  live: boolean;
  selected: boolean;
  onToggle: (open: boolean) => void;
  /** null follows the current round. */
  onChooseRound: (round: RoundPath | null) => void;
  /** The open box's steps. */
  children: ReactNode;
}

/** A loop or an included workflow: closed it is the size of a step, open it holds its steps. */
export function GraphBox({
  box,
  placed,
  live,
  selected,
  onToggle,
  onChooseRound,
  children,
}: GraphBoxProps): ReactElement {
  const look = boxLook(box);
  const { open } = box;
  const pulsing = look === 'running' && live && !open;
  const dimmed = (look === 'pending' || look === 'skipped') && !open && !selected;
  return (
    <div
      className={`absolute rounded-lg border ${pulsing ? 'animate-pulse' : ''} ${
        dimmed ? 'opacity-60' : ''
      } ${selected ? 'ring-2 ring-accent-bright ring-offset-2 ring-offset-surface' : ''}`}
      style={{
        left: placed.x,
        top: placed.y,
        width: placed.width,
        height: placed.height,
        backgroundColor: look === null || open ? 'transparent' : statusFill(look),
        borderColor: look === null ? 'var(--border-bright)' : statusBorder(look),
      }}
    >
      <div
        className={`flex items-center gap-2 pr-3 ${open ? 'border-b border-border/60' : 'h-full'}`}
        style={open ? { height: BOX_HEADER_H } : undefined}
      >
        <BoxToggle box={box} look={look} onToggle={onToggle} />
        {open && box.box === 'loop' && box.rounds.length > 0 ? (
          <RoundChoice box={box} onChoose={onChooseRound} />
        ) : null}
      </div>
      {open ? children : null}
    </div>
  );
}

/** The header's name and state, which opens or closes the box. */
function BoxToggle({
  box,
  look,
  onToggle,
}: Pick<GraphBoxProps, 'box' | 'onToggle'> & { look: NodeLook | null }): ReactElement {
  const { glyph, name, detail, title } = boxText(box, look);
  const { open } = box;
  return (
    <button
      type="button"
      aria-expanded={open}
      onClick={() => {
        onToggle(!open);
      }}
      data-step={box.box === 'loop' ? box.node.id : undefined}
      title={title}
      className="flex h-full min-w-0 flex-1 items-center gap-2.5 pl-3.5 text-left hover:brightness-125"
    >
      <span
        aria-hidden
        className={`shrink-0 font-mono text-console-15 font-bold leading-none ${look === null ? 'text-text-tertiary' : statusGlyphClass(look)}`}
      >
        {glyph}
      </span>
      <span className="flex min-w-0 flex-1 flex-col">
        <span className="truncate font-mono text-console-13 font-semibold text-text-primary">
          {name}
        </span>
        <span className="truncate font-mono text-console-11 text-text-tertiary">{detail}</span>
      </span>
      <span aria-hidden className="shrink-0 text-console-15 text-text-secondary">
        {open ? '▾' : '▸'}
      </span>
    </button>
  );
}

const CURRENT = '';

function RoundChoice({
  box: { node, rounds, shown, chosen },
  onChoose,
}: {
  box: LoopBox;
  onChoose: (round: RoundPath | null) => void;
}): ReactElement {
  const iterationOf = (path: RoundPath): string => String(path.at(-1)?.iteration);
  const shownPath = shown?.loop_group_path ?? [];
  return (
    <CompactSelect
      aria-label={`Round of ${node.id}`}
      value={chosen ? iterationOf(shownPath) : CURRENT}
      onChange={e => {
        const picked = rounds.find(r => iterationOf(r.loop_group_path) === e.target.value);
        // An inner loop that follows its current round again stays in the outer round chosen.
        const outer = shownPath.slice(0, -1);
        onChoose(picked?.loop_group_path ?? (outer.length > 0 ? outer : null));
      }}
    >
      <option value={CURRENT}>Current round</option>
      {rounds.map(({ loop_group_path }) => (
        <option key={iterationOf(loop_group_path)} value={iterationOf(loop_group_path)}>
          Round {iterationOf(loop_group_path)}
        </option>
      ))}
    </CompactSelect>
  );
}
