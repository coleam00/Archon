import type { ReactElement } from 'react';
import { SegmentedControl } from '../factory/ui/SegmentedControl';
import { LOG_FILTERS, type LogFilter } from '../lib/run-log';
import type { RoundPath } from '../primitives/event';
import { CompactSelect } from './CompactSelect';

export const DETAIL_VIEWS = ['log', 'graph', 'artifacts'] as const;
export type DetailView = (typeof DETAIL_VIEWS)[number];
export const DETAIL_VIEW_LABELS = {
  log: 'Log',
  graph: 'Graph',
  artifacts: 'Artifacts',
} satisfies Record<DetailView, string>;

const LOG_FILTER_LABELS = {
  all: 'All',
  said: 'What it said',
  tools: 'Tool calls',
} satisfies Record<LogFilter, string>;

export interface NodeFilterOption {
  id: string;
  name: string;
}

interface StreamToolbarProps {
  view: DetailView;
  onChangeView: (next: DetailView) => void;
  logFilter: LogFilter;
  onChangeLogFilter: (next: LogFilter) => void;
  showFullPaths: boolean;
  onToggleFullPaths: (next: boolean) => void;
  showSystem: boolean;
  onToggleSystem: (next: boolean) => void;
  toolCallCount: number;
  messageCount: number;
  artifactCount: number | null;
  /** Nodes with stream transitions. */
  nodeOptions: NodeFilterOption[];
  /** null selects all nodes. */
  selectedNodeId: string | null;
  onSelectNode: (next: string | null) => void;
  /** The chosen round of a loop, which the graph and the log both show; null for none. */
  round: RoundPath | null;
  onClearRound: () => void;
}

interface CheckboxProps {
  label: string;
  checked: boolean;
  onChange: (next: boolean) => void;
}

function Checkbox({ label, checked, onChange }: CheckboxProps): ReactElement {
  return (
    <label className="flex cursor-pointer select-none items-center gap-1.5 text-text-secondary hover:text-text-primary">
      <input
        type="checkbox"
        checked={checked}
        onChange={e => {
          onChange(e.target.checked);
        }}
        className="h-3.5 w-3.5 cursor-pointer accent-[color:var(--accent-bright)]"
      />
      <span>{label}</span>
    </label>
  );
}

interface TabProps {
  label: string;
  active: boolean;
  onClick: () => void;
  count?: number | null;
}

function Tab({ label, active, onClick, count }: TabProps): ReactElement {
  return (
    <button
      type="button"
      onClick={onClick}
      aria-pressed={active}
      className={`relative px-3 py-1.5 font-mono text-console-11 font-semibold uppercase tracking-widest transition-colors ${
        active ? 'text-text-primary' : 'text-text-tertiary hover:text-text-secondary'
      }`}
    >
      {label}
      {typeof count === 'number' ? (
        <span className="ml-1.5 font-mono tabular-nums text-text-tertiary">{count.toString()}</span>
      ) : null}
      {active ? (
        <span
          aria-hidden
          className="brand-bar pointer-events-none absolute inset-x-1 -bottom-px h-0.5 rounded-full"
        />
      ) : null}
    </button>
  );
}

export function StreamToolbar({
  view,
  onChangeView,
  logFilter,
  onChangeLogFilter,
  showFullPaths,
  onToggleFullPaths,
  showSystem,
  onToggleSystem,
  toolCallCount,
  messageCount,
  artifactCount,
  nodeOptions,
  selectedNodeId,
  onSelectNode,
  round,
  onClearRound,
}: StreamToolbarProps): ReactElement {
  const isLog = view === 'log';
  return (
    <div className="flex flex-wrap items-center gap-x-3 gap-y-2 border-b border-border/60 bg-surface py-2 text-console-11">
      <div className="flex items-center gap-1">
        {DETAIL_VIEWS.map(tab => (
          <Tab
            key={tab}
            label={DETAIL_VIEW_LABELS[tab]}
            count={tab === 'artifacts' ? artifactCount : undefined}
            active={view === tab}
            onClick={() => onChangeView(tab)}
          />
        ))}
      </div>

      {round !== null && view !== 'artifacts' ? (
        <span className="ml-3 inline-flex items-center gap-1.5 wrap-anywhere rounded-md border border-border bg-surface-elevated py-0.75 pl-2.5 pr-1.5 font-mono text-console-12 text-text-primary">
          {round.map(loop => `${loop.groupId}, round ${loop.iteration.toString()}`).join(' · ')}
          <button
            type="button"
            onClick={onClearRound}
            aria-label="Show every round"
            title="Show every round"
            className="px-1 text-text-tertiary hover:text-text-primary"
          >
            ✕
          </button>
        </span>
      ) : null}

      {isLog ? (
        <span className="ml-3 font-mono text-console-12 text-text-tertiary">
          {messageCount.toString()} messages · {toolCallCount.toString()} tool calls
        </span>
      ) : null}

      {isLog ? (
        <div className="ml-auto flex flex-wrap items-center gap-x-4.5 gap-y-2 font-mono text-console-12">
          {nodeOptions.length > 0 || selectedNodeId !== null ? (
            <label className="flex items-center gap-1.5 text-text-secondary">
              <span className="text-text-tertiary">Node</span>
              <CompactSelect
                value={selectedNodeId ?? ''}
                onChange={e => {
                  onSelectNode(e.target.value || null);
                }}
                aria-label="Filter stream by node"
              >
                <option value="">All nodes</option>
                {selectedNodeId !== null && !nodeOptions.some(o => o.id === selectedNodeId) ? (
                  <option value={selectedNodeId}>{selectedNodeId}</option>
                ) : null}
                {nodeOptions.map(o => (
                  <option key={o.id} value={o.id}>
                    {o.name}
                  </option>
                ))}
              </CompactSelect>
            </label>
          ) : null}
          <SegmentedControl
            label="Show in the log"
            active={logFilter}
            segments={LOG_FILTERS.map(key => ({
              key,
              label: LOG_FILTER_LABELS[key],
              onSelect: () => {
                onChangeLogFilter(key);
              },
            }))}
          />
          <Checkbox label="Full paths" checked={showFullPaths} onChange={onToggleFullPaths} />
          <Checkbox label="System" checked={showSystem} onChange={onToggleSystem} />
        </div>
      ) : null}
    </div>
  );
}
