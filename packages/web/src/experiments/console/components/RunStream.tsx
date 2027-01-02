import { useState, type ReactElement, type ReactNode } from 'react';
import { MessageItem, MessageMarkdown } from './MessageItem';
import { PathText, ToolCallItem } from './ToolCallItem';
import { HookEventItem } from './HookEventItem';
import { NodeDivider } from './NodeDivider';
import { ArtifactItem } from './ArtifactItem';
import { StepSubRuns } from './StepSubRuns';
import { StreamCard } from './StreamCard';
import type { ArtifactEvent, TextEvent } from '../primitives/event';
import type { LogEntry, LogFilter, LogSection, Turn, TurnItem } from '../lib/run-log';
import type { KnownPath } from '../lib/run-paths';
import { formatCallDuration, formatClock, formatRelativeToBaseline } from '../lib/format';
import { useStreamContext } from '../lib/stream-context';

interface RunStreamProps {
  /** The log `buildRunLog` built: sections, folds and node-blind cards, in order. */
  entries: readonly LogEntry[];
  filter: LogFilter;
  /** Surface skip and stop reasons on node headers. */
  showSystem: boolean;
  /** Show commands exactly as recorded, without path tokens. */
  fullPaths: boolean;
  knownPaths: readonly KnownPath[];
  /** The run's project, which its sub-runs share. */
  projectId: string | null;
  /** The run is running or paused, so more entries can still arrive. */
  live: boolean;
}

/** A turn with more calls than this shows the first {@link SHOWN_WHEN_CAPPED}. */
const ITEMS_CAP = 5;
const SHOWN_WHEN_CAPPED = 4;

/**
 * The run log. One section per node, each turn followed by the calls it made, in the
 * order the engine emitted them (lib/run-log.ts). Approvals render below the stream on
 * the page, and errors surface in the run status and action bar.
 */
export function RunStream({
  entries,
  filter,
  showSystem,
  fullPaths,
  knownPaths,
  projectId,
  live,
}: RunStreamProps): ReactElement | null {
  if (entries.length === 0) {
    // Only a live run is still waiting for anything; a finished one has its
    // outcome in the lifecycle line below the stream.
    if (!live) return null;
    return (
      <div className="flex min-h-[40vh] items-center justify-center text-center">
        <div className="flex flex-col items-center gap-2 text-text-tertiary">
          <span className="h-2 w-2 animate-pulse rounded-full bg-[color:var(--running)]" />
          <p className="text-sm">Waiting for first event…</p>
        </div>
      </div>
    );
  }
  const view: LogView = { filter, showSystem, fullPaths, knownPaths, projectId };
  return <div className="flex flex-col">{entries.map(entry => renderEntry(entry, view))}</div>;
}

interface LogView {
  filter: LogFilter;
  showSystem: boolean;
  fullPaths: boolean;
  knownPaths: readonly KnownPath[];
  projectId: string | null;
}

function renderEntry(entry: LogEntry, view: LogView): ReactElement {
  switch (entry.kind) {
    case 'section':
      return <SectionView key={entry.key} section={entry} view={view} />;
    case 'fold':
      return <FoldView key={entry.key} sections={entry.sections} view={view} />;
    case 'message':
      return (
        <div key={entry.key} className="flex flex-col gap-2 py-4">
          {/* The calls stored on a message ran before it was stored, and the card's text did
              not announce them, so they are log rows ahead of it, as in a section. */}
          <TurnItems items={entry.items} view={view} keepOpen={false} nested={false} />
          {view.filter !== 'tools' ? <MessageItem message={entry.message} variant="log" /> : null}
        </div>
      );
    case 'calls':
      return (
        <div key={entry.key} className="py-2">
          <TurnItems items={entry.items} view={view} keepOpen={false} nested={false} />
        </div>
      );
    case 'system':
      return (
        <CompactRow
          key={entry.key}
          timestamp={entry.event.timestamp}
          label={entry.event.label}
          detail={entry.event.detail}
        />
      );
    case 'system_row':
      return (
        <CompactRow
          key={entry.key}
          timestamp={entry.row.timestamp}
          label={entry.row.label}
          detail={entry.row.detail}
        />
      );
    default:
      return (
        <div key={entry.key} className="py-1">
          <ContentEventItem event={entry.event} />
        </div>
      );
  }
}

function CompactRow({
  timestamp,
  label,
  detail,
}: {
  timestamp: string;
  label: string;
  detail: string;
}): ReactElement {
  return (
    <div className="py-1">
      <StreamCard
        timestamp={timestamp}
        kind="system"
        compact
        label={label}
        headerRight={
          detail.length > 0 ? (
            <span className="truncate font-mono text-console-11 text-text-secondary">{detail}</span>
          ) : null
        }
      />
    </div>
  );
}

function ContentEventItem({ event }: { event: TextEvent | ArtifactEvent }): ReactElement {
  return event.kind === 'text' ? (
    <div className="py-3">
      <GutterRow timestamp={event.timestamp}>
        <div className="whitespace-pre-wrap text-sm text-text-primary">{event.content}</div>
      </GutterRow>
    </div>
  ) : (
    <ArtifactItem event={event} />
  );
}

function RelativeTime({ timestamp }: { timestamp: string }): ReactElement {
  const { runStartedAt } = useStreamContext();
  return (
    <time
      dateTime={timestamp}
      title={formatClock(timestamp)}
      className="w-14 shrink-0 font-mono text-console-12 tabular-nums text-text-tertiary"
    >
      {formatRelativeToBaseline(timestamp, runStartedAt)}
    </time>
  );
}

function SectionHeader({ section, view }: { section: LogSection; view: LogView }): ReactElement {
  const node = section.node;
  if (node === null) {
    // A step with recorded events and no node of that id (a loop group's or fan-out's
    // prefixed step): it has no engine state to show.
    return (
      <div className="flex items-center gap-4 border-b border-border/60 py-2.75">
        <RelativeTime timestamp={section.turns[0]?.timestamp ?? ''} />
        <span className="font-mono text-console-13 font-semibold text-text-primary">
          {section.stepName}
        </span>
        {section.toolCallCount > 0 ? (
          <span className="ml-auto font-mono text-console-12 text-text-tertiary">
            {`${section.toolCallCount.toString()} tool call${section.toolCallCount === 1 ? '' : 's'}`}
          </span>
        ) : null}
      </div>
    );
  }
  return (
    <NodeDivider
      nodeId={node.nodeId}
      nodeName={node.nodeName}
      status={node.status}
      durationMs={node.durationMs}
      timestamp={node.startedAt}
      binding={node.binding}
      costUsd={node.costUsd}
      costPartial={node.costPartial}
      costScope={node.costScope}
      numTurns={node.numTurns}
      tokens={node.tokens}
      stopReason={node.stopReason}
      skipReason={node.skipReason}
      skipExpr={node.skipExpr}
      fanOutOutcome={node.fanOutOutcome}
      output={node.output}
      structuredOutput={node.structuredOutput}
      toolCallCount={section.toolCallCount}
      error={node.error}
      failureKind={node.failureKind}
      showDetail={view.showSystem}
      waiting={section.waiting}
      slotWait={node.slotWait}
    />
  );
}

function SectionView({ section, view }: { section: LogSection; view: LogView }): ReactElement {
  const worktree = view.knownPaths.find(p => p.kind === 'worktree');
  const running = section.node?.status === 'running';
  return (
    <div className="flex flex-col">
      <SectionHeader section={section} view={view} />
      <StepSubRuns subRuns={section.subRuns} projectId={view.projectId} />
      {section.inWorktree && !view.fullPaths && worktree !== undefined ? (
        <p className="ml-18 py-1.5 text-console-12 text-text-tertiary">
          Commands run in <PathText text={worktree.path} knownPaths={[worktree]} /> unless they say
          otherwise
        </p>
      ) : null}
      {section.turns.map((turn, idx) => (
        <TurnView
          key={turn.key}
          turn={turn}
          view={view}
          // Live calls stay visible: a running node's last turn never collapses.
          keepOpen={running && idx === section.turns.length - 1}
        />
      ))}
    </div>
  );
}

function TurnView({
  turn,
  view,
  keepOpen,
}: {
  turn: Turn;
  view: LogView;
  keepOpen: boolean;
}): ReactElement {
  return (
    <div className="flex flex-col py-2">
      {turn.text !== null && view.filter !== 'tools' ? (
        <div className="flex items-start gap-4">
          <RelativeTime timestamp={turn.timestamp} />
          <div
            className="min-w-0 flex-1 rounded-console-12 border bg-[color:var(--surface-elevated)] px-4 py-3"
            style={{ borderColor: 'var(--border)', borderLeft: '3px solid var(--brand-violet)' }}
          >
            <MessageMarkdown content={turn.text.trim()} log />
          </div>
        </div>
      ) : null}
      <TurnItems items={turn.items} view={view} keepOpen={keepOpen} nested={turn.text !== null} />
    </div>
  );
}

function plural(n: number, noun: string): string {
  return `${n.toString()} ${noun}${n === 1 ? '' : 's'}`;
}

/**
 * A turn's calls and hooks, capped when there are many, or one control under "What it said".
 * `nested` hangs them under the turn's text. A turn with no text (calls before any text, or
 * the calls between two messages of an older run) did not announce them, so its calls are
 * rows of the log, each with its time in the gutter.
 */
function TurnItems({
  items,
  view,
  keepOpen,
  nested,
}: {
  items: readonly TurnItem[];
  view: LogView;
  keepOpen: boolean;
  nested: boolean;
}): ReactElement | null {
  const [expanded, setExpanded] = useState(false);
  const [showAll, setShowAll] = useState(false);
  const first = items[0];
  if (first === undefined) return null;

  if (view.filter === 'said' && !expanded) {
    const control = (
      <button
        type="button"
        aria-expanded={false}
        onClick={() => {
          setExpanded(true);
        }}
        className={nested ? ITEMS_CONTROL : ROW_CONTROL}
      >
        {collapsedItemsLabel(items)}
      </button>
    );
    return nested ? control : <GutterRow timestamp={first.timestamp}>{control}</GutterRow>;
  }

  const capped = items.length > ITEMS_CAP && !keepOpen;
  const shown = capped && !showAll ? items.slice(0, SHOWN_WHEN_CAPPED) : items;
  return (
    <div className="flex flex-col">
      <div className={nested ? NESTED_ITEMS : 'flex flex-col'}>
        {shown.map(item => (
          <TurnItemRow key={item.key} item={item} view={view} nested={nested} />
        ))}
      </div>
      {capped ? (
        <button
          type="button"
          aria-expanded={showAll}
          onClick={() => {
            setShowAll(v => !v);
          }}
          className={ITEMS_CONTROL}
        >
          {showAll ? 'Show fewer' : `Show ${(items.length - SHOWN_WHEN_CAPPED).toString()} more`}
        </button>
      ) : null}
    </div>
  );
}

const ROW_CONTROL =
  'py-1 text-left font-mono text-console-12 text-text-tertiary hover:text-text-primary';
const ITEMS_CONTROL = `ml-18 ${ROW_CONTROL}`;
const NESTED_ITEMS = 'ml-18 flex flex-col border-l border-border/60 pl-2';

/** A row of the log: its time in the gutter, then its content. */
function GutterRow({
  timestamp,
  children,
}: {
  timestamp: string;
  children: ReactNode;
}): ReactElement {
  return (
    <div className="flex items-start gap-4">
      <RelativeTime timestamp={timestamp} />
      <div className="min-w-0 flex-1">{children}</div>
    </div>
  );
}

/** What "What it said" shows for a turn's items: the call count and their total time. */
function collapsedItemsLabel(items: readonly TurnItem[]): string {
  const tools = items.filter(
    (item): item is Extract<TurnItem, { kind: 'tool' }> => item.kind === 'tool'
  );
  if (tools.length === 0) return plural(items.length, 'hook event');
  const totalMs = tools.reduce((acc, item) => acc + (item.call.durationMs ?? 0), 0);
  const total = totalMs > 0 ? ` · ${formatCallDuration(totalMs)}` : '';
  return `${plural(tools.length, 'tool call')}${total}`;
}

function TurnItemRow({
  item,
  view,
  nested,
}: {
  item: TurnItem;
  view: LogView;
  nested: boolean;
}): ReactElement {
  // A hook card carries its own time.
  if (item.kind === 'hook') return <HookEventItem event={item.event} timestamp={item.timestamp} />;
  const row = (
    <ToolCallItem
      call={item.call}
      timestamp={item.timestamp}
      variant="log"
      knownPaths={view.knownPaths}
      fullPaths={view.fullPaths}
    />
  );
  return nested ? row : <GutterRow timestamp={item.timestamp}>{row}</GutterRow>;
}

/** Consecutive nodes that were skipped or finished in under 5 s, as one expandable row. */
function FoldView({
  sections,
  view,
}: {
  sections: readonly LogSection[];
  view: LogView;
}): ReactElement {
  const skipped = sections.filter(s => s.node?.status === 'skipped').length;
  const done = sections.length - skipped;
  const label = [
    plural(sections.length, 'step'),
    ...(done > 0 ? [`${done.toString()} done in under 5 s`] : []),
    ...(skipped > 0 ? [`${skipped.toString()} skipped`] : []),
  ].join(' · ');
  return (
    <details className="border-b border-border/60 py-2">
      <summary className="flex cursor-pointer list-none items-center gap-4 font-mono text-console-12 text-text-secondary hover:text-text-primary">
        <RelativeTime timestamp={sections[0]?.node?.startedAt ?? ''} />
        <span aria-hidden className="flex gap-1">
          {sections.map(s => (
            <span
              key={s.key}
              title={`${s.node?.nodeName ?? s.stepName}: ${s.node?.status ?? ''}`}
              className={`h-1.75 w-1.75 rounded-full ${s.node?.status === 'skipped' ? 'bg-text-tertiary/50' : 'bg-success'}`}
            />
          ))}
        </span>
        <span>{label}</span>
      </summary>
      <div className="flex flex-col pt-1">
        {sections.map(s => (
          <SectionView key={s.key} section={s} view={view} />
        ))}
      </div>
    </details>
  );
}
