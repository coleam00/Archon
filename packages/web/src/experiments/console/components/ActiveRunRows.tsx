import { useStuckRun } from '../lib/use-stuck-run';
import type { ReactElement, ReactNode } from 'react';
import { useNavigate } from 'react-router';
import { RunAttention } from './RunAttention';
import {
  hasLastMessage,
  RunActions,
  RunActivityText,
  RunElapsed,
  runFacts,
  RunItemLine,
  RunLastMessage,
  RunModels,
  RunPositionText,
  RunQuietNote,
  RunStatusDot,
  RUN_FACT_LABEL,
  type RunFactKey,
} from './RunPieces';
import { RunStepList, RunStepStrip } from './RunStepStrip';
import { runDetailPath, type Run } from '../primitives/run';
import { runActivity } from '../lib/run-view';
import { isRunLive, isStalled, runStatusLabel, runTone, statusTextClass } from '../lib/run-status';
import { useNow } from '../lib/use-now';
import { StartWaitNote } from './StartWaitNote';

/**
 * One grid template for the header and every row, so the columns line up: dot | Item |
 * Workflow | Progress | Model | Running | Activity. Below `sm` the Workflow, Model and
 * Activity cells are hidden and the template drops to dot | Item | Progress | Running, so a
 * phone never scrolls sideways. Running and Activity are `auto` columns whose cells carry a
 * fixed width, which keeps them aligned from row to row.
 */
const ROW_GRID =
  'grid grid-cols-[auto_minmax(0,1fr)_auto_auto] items-center gap-x-3.5 px-3.5 sm:grid-cols-[auto_minmax(0,12fr)_minmax(0,5fr)_minmax(0,7fr)_minmax(0,5fr)_auto_auto]';

const RUNNING_CELL = 'w-18 truncate text-right';
const ACTIVITY_CELL = 'hidden w-27.5 truncate text-right sm:block';
const LABEL_CLASS =
  'font-mono text-console-10 font-semibold uppercase tracking-console-label text-text-tertiary';

function HeaderRow(): ReactElement {
  return (
    <div className={`${ROW_GRID} h-7.5 bg-surface-inset ${LABEL_CLASS}`}>
      <span className="w-3.5" />
      <span>Item</span>
      <span className="hidden sm:block">Workflow</span>
      <span>Progress</span>
      <span className="hidden sm:block">Model</span>
      <span className={RUNNING_CELL}>Running</span>
      <span className={ACTIVITY_CELL}>Activity</span>
    </div>
  );
}

const PANEL_FACTS: readonly RunFactKey[] = ['branch', 'cost', 'origin', 'started', 'run', 'input'];

function PanelSection({
  title,
  className = '',
  children,
}: {
  title: string;
  className?: string;
  children: ReactNode;
}): ReactElement {
  return (
    <section className={`min-w-0 ${className}`}>
      <h4 className={`mb-1.5 ${LABEL_CLASS}`}>{title}</h4>
      {children}
    </section>
  );
}

/**
 * What "Show details" opens under a row: the steps with their models and times, the last
 * agent message, and the run's recorded facts with its actions.
 */
function RunRowDetails({
  run,
  isLive,
  quietMinutes,
}: {
  run: Run;
  isLive: boolean;
  quietMinutes: number | null;
}): ReactElement {
  const facts = runFacts(run);
  const steps = run.progress?.steps ?? [];
  const showMessage =
    (run.progress != null && hasLastMessage(run.progress)) || quietMinutes !== null;
  return (
    <div
      className="grid gap-6.5 border-t bg-surface-inset py-3 pl-3.5 pr-3.5 sm:pl-10.5 md:grid-cols-[minmax(0,1.05fr)_minmax(0,1.5fr)_minmax(0,1fr)]"
      style={{ borderColor: 'var(--border)' }}
    >
      {steps.length > 0 ? (
        <PanelSection title="Steps">
          <RunStepList
            steps={steps}
            live={isLive}
            paused={run.status === 'paused'}
            quiet={quietMinutes !== null}
          />
        </PanelSection>
      ) : null}
      {showMessage ? (
        <PanelSection title="Last message">
          <RunLastMessage run={run} variant="plain" />
          {quietMinutes !== null ? (
            <RunQuietNote run={run} minutes={quietMinutes} className="mt-2" />
          ) : null}
        </PanelSection>
      ) : null}
      {/* Always the third column, so it stays put when a run has no steps or message. */}
      <PanelSection title="Run" className="md:col-start-3">
        <dl className="grid grid-cols-[auto_minmax(0,1fr)] gap-x-3 gap-y-0.75 text-console-11">
          {PANEL_FACTS.map(key =>
            facts[key] !== undefined ? (
              <div key={key} className="contents">
                <dt className="text-text-tertiary">{RUN_FACT_LABEL[key]}</dt>
                <dd className="min-w-0 break-words font-mono text-text-secondary">{facts[key]}</dd>
              </div>
            ) : null
          )}
        </dl>
        <RunActions run={run} className="mt-2.5" />
      </PanelSection>
    </div>
  );
}

/** A moving run's last activity; any other run's state, a stall or a wait to start included. */
function RowActivity({
  run,
  activity,
}: {
  run: Run;
  activity: ReturnType<typeof runActivity>;
}): ReactElement {
  const stuck = useStuckRun(run);
  if (
    stuck === undefined &&
    run.status === 'running' &&
    !isStalled(run) &&
    run.waitingToStart !== true
  )
    return <RunActivityText activity={activity} />;
  return (
    <span className="flex min-w-0 flex-col">
      <span className={statusTextClass[stuck === undefined ? runTone(run) : 'failed']}>
        {stuck?.label ?? runStatusLabel(run)}
      </span>
      <StartWaitNote run={run} />
    </span>
  );
}

function ActiveRunRow({
  run,
  showProject,
  selected,
  expanded,
}: {
  run: Run;
  showProject: boolean;
  selected: boolean;
  expanded: boolean;
}): ReactElement {
  const navigate = useNavigate();
  const now = useNow(30_000);
  const isLive = isRunLive(run);
  const activity = runActivity(run, now);
  const quietMinutes = activity?.kind === 'quiet' ? activity.minutes : null;
  const amber = quietMinutes !== null || isStalled(run);
  const canOpen = !run.id.startsWith('demo-');
  const open = (): void => {
    if (canOpen) navigate(runDetailPath(run));
  };
  return (
    <div
      data-run-id={run.id}
      className={`border-t ${amber ? 'bg-warning/10' : ''} ${
        selected ? 'ring-2 ring-inset ring-accent-bright/40' : ''
      }`}
      style={{ borderColor: 'var(--border)' }}
    >
      <div
        role={canOpen ? 'button' : undefined}
        tabIndex={canOpen ? 0 : undefined}
        onClick={open}
        onKeyDown={
          canOpen
            ? (e): void => {
                if (e.target === e.currentTarget && (e.key === 'Enter' || e.key === ' ')) {
                  e.preventDefault();
                  open();
                }
              }
            : undefined
        }
        className={`${ROW_GRID} min-h-10.5 py-2 text-console-12 transition-colors hover:bg-surface-hover ${
          canOpen ? 'cursor-pointer focus-visible:outline-none' : ''
        }`}
      >
        <span className="flex w-3.5 justify-center">
          <RunStatusDot run={run} isLive={isLive} quiet={amber} />
        </span>
        <span className="min-w-0">
          <RunItemLine run={run} className="font-semibold text-text-primary" />
        </span>
        <span className="hidden min-w-0 truncate font-mono text-console-11 text-text-secondary sm:block">
          {run.workflow}
          {showProject && run.projectName !== null ? (
            <span className="text-text-tertiary"> · {run.projectName}</span>
          ) : null}
        </span>
        <span className="flex min-w-0 items-center gap-2.25">
          {run.progress != null ? (
            <RunStepStrip
              steps={run.progress.steps}
              size="mini"
              live={isLive}
              paused={run.status === 'paused'}
              quiet={amber}
            />
          ) : null}
          <span className="hidden min-w-0 truncate sm:inline">
            <RunPositionText run={run} isLive={isLive} compact />
          </span>
        </span>
        <span className="hidden min-w-0 sm:flex">
          <RunModels steps={run.progress?.steps ?? []} variant="text" />
        </span>
        <span className={`${RUNNING_CELL} font-mono font-semibold text-text-primary`}>
          <RunElapsed run={run} className="block" />
          {/* On a phone the Activity column is hidden; a quiet run keeps its warning here. */}
          {quietMinutes !== null ? (
            <RunActivityText
              activity={activity}
              className="flex justify-end text-console-10 sm:hidden"
            />
          ) : null}
        </span>
        <span className={`${ACTIVITY_CELL} text-console-11`}>
          <RowActivity run={run} activity={activity} />
        </span>
      </div>
      <div className="px-3.5 pb-2.5 empty:hidden sm:pl-10.5">
        <RunAttention run={run} />
      </div>
      {expanded ? <RunRowDetails run={run} isLive={isLive} quietMinutes={quietMinutes} /> : null}
    </div>
  );
}

/**
 * The Rows view of the active runs: one row per run in a bordered table, for scanning many
 * runs at once. Built from the same pieces as the Cards view (`RunPieces`), so an item, a
 * model, a position or an activity reads the same in both. A paused run's wait or gate
 * opens under its row whatever "Show details" says; `expanded` opens every row's details.
 */
export function ActiveRunRows({
  runs,
  showProject,
  selectedRunId,
  expanded,
}: {
  runs: readonly Run[];
  showProject: boolean;
  selectedRunId: string | null;
  expanded: boolean;
}): ReactElement | null {
  if (runs.length === 0) return null;
  return (
    <div
      className="overflow-hidden rounded-console-12 border bg-surface"
      style={{ borderColor: 'var(--border)' }}
    >
      <HeaderRow />
      {runs.map(run => (
        <ActiveRunRow
          key={run.id}
          run={run}
          showProject={showProject}
          selected={run.id === selectedRunId}
          expanded={expanded}
        />
      ))}
    </div>
  );
}
