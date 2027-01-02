import type { ReactElement, ReactNode } from 'react';
import { ActiveRunCard } from './ActiveRunCard';
import { ActiveRunRows } from './ActiveRunRows';
import { DraftRunCard } from './DraftRunCard';
import { RecentRunRow } from './RecentRunRow';
import { StartEntry } from './StartEntry';
import { CardResults, runCard, type KeepResult } from '../lib/action-results';
import { isActive, type Run } from '../primitives/run';
import type { ListedStart } from '../primitives/start';

interface SectionHeaderProps {
  label: string;
  count: number | null;
}

function SectionHeader({ label, count }: SectionHeaderProps): ReactElement {
  return (
    <div className="mb-3 flex items-center gap-2.5 px-0.5">
      <span className="font-mono text-console-11 font-bold uppercase tracking-console-label text-text-tertiary">
        {label}
      </span>
      {count !== null ? (
        <span
          className="rounded-full border bg-surface-elevated px-2 py-px font-mono text-console-11 tabular-nums text-text-secondary"
          style={{ borderColor: 'var(--border)' }}
        >
          {count}
        </span>
      ) : null}
    </div>
  );
}

/** A start an older binary recorded has no id; its receipt and binding name it. */
const startKey = ({ id, receiptId, bindingId }: ListedStart): string =>
  id ?? `${String(receiptId)}:${String(bindingId)}`;

export const RUNS_VIEWS = ['cards', 'rows'] as const;
export type RunsView = (typeof RUNS_VIEWS)[number];

export interface RunsFeedProps {
  runs: Run[];
  /** The starts that wait, above the active runs: there the run takes its start's place. */
  waiting: readonly ListedStart[];
  /** The refused starts, in a section of their own. */
  refused: readonly ListedStart[];
  showProject: boolean;
  draftProject: { id: string; path: string } | null;
  selectedRunId: string | null;
  /** Heading of the finished runs: on the Running tab they are the ones that just ended. */
  recentLabel: string;
  /** How the active runs are laid out: a card each, or a row each in one table. */
  view: RunsView;
  /** Whether every active run shows its details, in either view; one page-level switch sets it. */
  expanded: boolean;
  /** Shown in place of the runs while none are known (loading, or the load failed). */
  notice: ReactElement | null;
  /** Holds what an active run's actions did, for when it ends and its actions go. */
  keep: KeepResult;
  /** Under the active runs: their pager, when the ended ones below have their own. */
  afterActive?: ReactNode;
  /** Under the refused starts. */
  afterRefused?: ReactNode;
  /** Under the last run. */
  afterRecent?: ReactNode;
}

/**
 * Feed split into Active (running + paused) and Recent (completed / failed /
 * cancelled). Active cards get real estate; Recent collapses to compact rows.
 * Matches the attention model: completed runs rarely get checked unless
 * something went wrong — so failed stays eye-catching, completed is muted.
 *
 * When a project is scoped, a DraftRunCard sits at the top of Active — same
 * card shape as a paused-approval card, just waiting for YOU instead of
 * the agent. Starting a new run is "another card in the list."
 *
 * The Cards view caps the feed's width, so a card on a wide screen is not mostly empty
 * space; the Rows view is a table and uses the width it has.
 */
export function RunsFeed({
  runs,
  waiting,
  refused,
  showProject,
  draftProject,
  selectedRunId,
  recentLabel,
  view,
  expanded,
  notice,
  keep,
  afterActive,
  afterRefused,
  afterRecent,
}: RunsFeedProps): ReactElement {
  const active = runs.filter(isActive);
  const recent = runs.filter(run => !isActive(run));

  const showActiveSection = active.length + waiting.length > 0 || draftProject !== null;
  const startEntry = (start: ListedStart): ReactElement => (
    <StartEntry key={startKey(start)} start={start} showProject={showProject} />
  );

  return (
    <div className={`flex flex-col gap-6.5 ${view === 'cards' ? 'max-w-280' : ''}`}>
      {showActiveSection ? (
        <section>
          <SectionHeader
            label="Active"
            count={notice !== null ? null : active.length + waiting.length}
          />
          <div className="flex flex-col gap-2">
            {draftProject !== null ? (
              <DraftRunCard projectId={draftProject.id} projectCwd={draftProject.path} />
            ) : null}
            {waiting.map(startEntry)}
            {view === 'rows' ? (
              <ActiveRunRows
                runs={active}
                showProject={showProject}
                selectedRunId={selectedRunId}
                expanded={expanded}
                keep={keep}
              />
            ) : (
              active.map(run => (
                <CardResults key={run.id} card={runCard(run)} keep={keep}>
                  <ActiveRunCard
                    run={run}
                    showProject={showProject}
                    selected={run.id === selectedRunId}
                    expanded={expanded}
                  />
                </CardResults>
              ))
            )}
          </div>
          {afterActive}
        </section>
      ) : null}

      {notice}
      {refused.length > 0 ? (
        <section>
          <SectionHeader label="Refused starts" count={refused.length} />
          <div className="flex flex-col gap-2">{refused.map(startEntry)}</div>
          {afterRefused}
        </section>
      ) : null}
      {recent.length > 0 ? (
        <section>
          <SectionHeader label={recentLabel} count={recent.length} />
          <div className="flex flex-col overflow-hidden rounded-console-12 border border-border bg-surface">
            {recent.map(run => (
              <RecentRunRow
                key={run.id}
                run={run}
                showProject={showProject}
                selected={run.id === selectedRunId}
              />
            ))}
          </div>
        </section>
      ) : null}
      {afterRecent}
    </div>
  );
}
