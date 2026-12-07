import type { ReactElement, ReactNode } from 'react';
import { StartWaitNote } from './StartWaitNote';
import { Link, useNavigate } from 'react-router';
import { CircleDollarSign, Cpu, GitBranch, type LucideIcon } from 'lucide-react';
import { RunAttention } from './RunAttention';
import {
  hasValue,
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
import { RunStepStrip } from './RunStepStrip';
import { RunOutcomeBadge } from './RunOutcomeBadge';
import { runDetailPath, type Run } from '../primitives/run';
import { shortRunId } from '../lib/format';
import { useIsDocker, useIdeEnv, openInIde } from '../lib/health';
import { runActivity } from '../lib/run-view';
import {
  isRunLive,
  isStalled,
  runStatusLabel,
  runTone,
  statusLabel,
  statusTextClass,
} from '../lib/run-status';
import { useNow } from '../lib/use-now';

interface ActiveRunCardProps {
  run: Run;
  showProject?: boolean;
  selected?: boolean;
  /**
   * The banner above the feed holds this run's actions, so the card does not repeat them.
   * Dismissing the banner restores the inline controls.
   */
  inputPromoted?: boolean;
  /** Adds the details below the compact card; the runs page sets it for every card at once. */
  expanded?: boolean;
}

type IdeEnv = ReturnType<typeof useIdeEnv>;

function cardClassName(quiet: boolean, selected: boolean, canOpen: boolean): string {
  return `group relative rounded-console-12 border px-4 pb-3.5 pt-3.25 transition-colors hover:bg-surface-hover ${
    quiet ? 'bg-warning/10' : 'bg-surface'
  } ${selected ? 'ring-2 ring-accent-bright/40' : ''} ${
    canOpen ? 'cursor-pointer focus-visible:outline-none' : ''
  }`;
}

// Inline because the console scope's wildcard border-color rule repaints Tailwind
// border utilities (see theme.css). Only a quiet or stalled run is drawn amber, so it stands out.
function cardBorderColor(selected: boolean, quiet: boolean): string {
  if (selected) return 'color-mix(in oklch, var(--accent-bright), transparent 30%)';
  return quiet ? 'color-mix(in oklch, var(--warning), transparent 50%)' : 'var(--border)';
}

function OpenInIdeButton({
  workingPath,
  ideEnv,
}: {
  workingPath: string;
  ideEnv: IdeEnv;
}): ReactElement {
  return (
    <button
      type="button"
      onClick={e => {
        e.stopPropagation();
        openInIde(workingPath, ideEnv);
      }}
      title={`Open ${workingPath} in IDE`}
      aria-label="Open in IDE"
      className="ml-1 rounded px-1 text-text-tertiary transition-colors hover:bg-surface-hover hover:text-text-primary"
    >
      <span aria-hidden className="font-mono text-console-12 leading-none">
        ↗
      </span>
    </button>
  );
}

/**
 * The card's second line: the workflow, a state other than running, where the run is and
 * the models its running steps use.
 */
function RunCardMeta({
  run,
  showProject,
  isLive,
}: {
  run: Run;
  showProject: boolean;
  isLive: boolean;
}): ReactElement {
  const status = runStatusLabel(run);
  return (
    <div className="mt-1.25 flex min-h-5.5 flex-wrap items-center gap-x-2 gap-y-1 text-console-12 text-text-secondary">
      <span
        className="max-w-full truncate rounded-md border px-1.75 font-mono text-console-11 leading-4.5 text-text-secondary"
        style={{ borderColor: 'var(--border-bright)' }}
      >
        {run.workflow}
      </span>
      {/* The dot already says a run is running; the label is for every other state. */}
      {status !== statusLabel.running ? (
        <span
          className={`shrink-0 text-console-10 font-semibold uppercase tracking-console-label ${statusTextClass[runTone(run)]}`}
        >
          {status}
        </span>
      ) : null}
      <StartWaitNote run={run} />
      <RunOutcomeBadge outcome={run.outcome} />
      <RunPositionText run={run} isLive={isLive} />
      <RunModels steps={run.progress?.steps ?? []} variant="chips" />
      {showProject && run.projectName !== null ? (
        <span className="truncate text-console-11 text-text-tertiary">· {run.projectName}</span>
      ) : null}
    </div>
  );
}

const FOOTER_FACTS: readonly { key: RunFactKey; icon: LucideIcon | null; mono: boolean }[] = [
  { key: 'branch', icon: GitBranch, mono: true },
  { key: 'model', icon: Cpu, mono: false },
  { key: 'cost', icon: CircleDollarSign, mono: false },
  // The origin badge carries its own icon.
  { key: 'origin', icon: null, mono: false },
];

function Internal({
  label,
  children,
  whole = false,
}: {
  label: string;
  children: ReactNode;
  /** Wrap instead of truncating, for a value that identifies nothing in part. */
  whole?: boolean;
}): ReactElement {
  return (
    <div className="flex min-w-0 text-console-11">
      <span className="w-24 shrink-0 text-text-tertiary">{label}</span>
      <span
        className={`min-w-0 flex-1 font-mono text-text-secondary ${whole ? 'break-words' : 'truncate'}`}
      >
        {children}
      </span>
    </div>
  );
}

function LinkedRun({
  run,
  runId,
  relation,
}: {
  run: Run;
  runId: string;
  relation: string;
}): ReactElement {
  return (
    <Link
      to={runDetailPath({ id: runId, projectId: run.projectId })}
      onClick={event => {
        event.stopPropagation();
      }}
      title={runId}
      className="mr-2 underline hover:text-text-primary"
    >
      {relation} {shortRunId(runId)}
    </Link>
  );
}

/** Where to find the run elsewhere: its id, item, input, start, base branch, worktree and linked runs. */
function RunInternals({
  run,
  facts,
}: {
  run: Run;
  facts: ReturnType<typeof runFacts>;
}): ReactElement {
  const isDocker = useIsDocker();
  const ideEnv = useIdeEnv();
  const ideWorkingPath =
    !isDocker && hasValue(run.workingPath) && !run.id.startsWith('demo-') ? run.workingPath : null;
  const baseBranch = run.progress?.base_branch;
  return (
    <div data-run-internals className="mt-2.5 grid gap-x-7 gap-y-0.75 sm:grid-cols-2">
      <Internal label="Run">
        {facts.run} · {run.workflow}
      </Internal>
      {hasValue(run.itemKey) ? (
        <Internal label="Item" whole>
          {run.itemKey}
        </Internal>
      ) : null}
      {facts.input !== undefined ? <Internal label="Input">{facts.input}</Internal> : null}
      <Internal label="Started">{facts.started}</Internal>
      {hasValue(baseBranch) ? <Internal label="Base branch">{baseBranch}</Internal> : null}
      {hasValue(run.workingPath) ? (
        <Internal label="Worktree">
          <span title={run.workingPath}>{run.workingPath}</span>
          {ideWorkingPath !== null ? (
            <OpenInIdeButton workingPath={ideWorkingPath} ideEnv={ideEnv} />
          ) : null}
        </Internal>
      ) : null}
      {hasValue(run.parentRunId) || hasValue(run.adoptedFromRunId) ? (
        <Internal label="Linked runs">
          {hasValue(run.parentRunId) ? (
            <LinkedRun run={run} runId={run.parentRunId} relation="child of" />
          ) : null}
          {hasValue(run.adoptedFromRunId) ? (
            <LinkedRun run={run} runId={run.adoptedFromRunId} relation="continues" />
          ) : null}
        </Internal>
      ) : null}
    </div>
  );
}

/**
 * What "Show details" adds under the named strip: the last agent message, a quiet run's
 * warning, a footer of recorded facts with the actions, and the run's internals.
 */
function RunCardDetails({
  run,
  quietMinutes,
}: {
  run: Run;
  quietMinutes: number | null;
}): ReactElement {
  const facts = runFacts(run);
  return (
    <>
      <div className="mt-3 empty:hidden">
        <RunLastMessage run={run} variant="quote" />
      </div>
      {quietMinutes !== null ? (
        <RunQuietNote run={run} minutes={quietMinutes} className="mt-2.5" />
      ) : null}
      <div
        className="mt-3 flex flex-wrap items-center gap-x-4 gap-y-1.5 border-t pt-2.75 text-console-12 text-text-secondary"
        style={{ borderColor: 'var(--border)' }}
      >
        {FOOTER_FACTS.map(({ key, icon: Icon, mono }) =>
          facts[key] !== undefined ? (
            <span
              key={key}
              title={RUN_FACT_LABEL[key]}
              className={`inline-flex min-w-0 items-center gap-1.5 ${mono ? 'font-mono' : ''}`}
            >
              {Icon !== null ? (
                <Icon aria-hidden className="h-3 w-3 shrink-0 text-text-tertiary" />
              ) : null}
              {facts[key]}
            </span>
          ) : null
        )}
        <RunActions run={run} className="ml-auto" />
      </div>
      <RunInternals run={run} facts={facts} />
    </>
  );
}

/**
 * The Cards view of an active (`running` or `paused`) run. Compact by default: the item,
 * the elapsed time and how recently the run was active; the workflow, where the run is and
 * the models it runs on; then the step strip. `expanded` names each step under the strip
 * and adds the details an operator otherwise opens the run for.
 *
 * Running:
 *   - One pulsing blue dot and a moving stripe on the running step while live
 *   - "active Nm ago", or the amber "quiet Nm" with an amber border once the run has
 *     recorded nothing for `QUIET_AFTER_MS` (`runQuietMs` names the runs never flagged)
 *   - Once the server reports the owner unreachable or unknown, the dot and strip go
 *     still, the time reads as since launch, the position as last recorded, and a hint
 *     says why
 *
 * Paused:
 *   - Amber pulsing dot; the step it waits at drawn amber
 *   - Its wait or gate inline (`RunAttention`), whatever "Show details" says
 */
export function ActiveRunCard({
  run,
  showProject = false,
  selected = false,
  inputPromoted = false,
  expanded = false,
}: ActiveRunCardProps): ReactElement {
  const navigate = useNavigate();
  const now = useNow(30_000);
  const isLive = isRunLive(run);
  const activity = runActivity(run, now);
  const quietMinutes = activity?.kind === 'quiet' ? activity.minutes : null;
  const amber = quietMinutes !== null || isStalled(run);
  const canOpen = !run.id.startsWith('demo-');

  const onCardClick = (): void => {
    if (canOpen) navigate(runDetailPath(run));
  };

  return (
    <article
      data-run-id={run.id}
      onClick={onCardClick}
      role={canOpen ? 'button' : undefined}
      tabIndex={canOpen ? 0 : undefined}
      onKeyDown={
        canOpen
          ? (e): void => {
              if (e.target === e.currentTarget && (e.key === 'Enter' || e.key === ' ')) {
                e.preventDefault();
                onCardClick();
              }
            }
          : undefined
      }
      className={cardClassName(amber, selected, canOpen)}
      style={{ borderColor: cardBorderColor(selected, amber) }}
    >
      <div className="grid grid-cols-[auto_minmax(0,1fr)_auto] items-start gap-x-3">
        <span className="mt-1.75 flex w-3.5 justify-center">
          <RunStatusDot run={run} isLive={isLive} quiet={amber} />
        </span>
        <div className="min-w-0">
          <RunItemLine
            run={run}
            className="text-console-15 font-semibold leading-snug tracking-tight text-text-primary"
          />
          <RunCardMeta run={run} showProject={showProject} isLive={isLive} />
        </div>
        <div className="whitespace-nowrap text-right">
          <RunElapsed
            run={run}
            className="block text-base font-semibold leading-snug tracking-tight text-text-primary"
          />
          <RunActivityText activity={activity} className="text-console-11" />
        </div>
        <div className="col-span-2 col-start-2 min-w-0">
          {run.progress != null ? (
            <RunStepStrip
              steps={run.progress.steps}
              size="full"
              named={expanded}
              live={isLive}
              paused={run.status === 'paused'}
              quiet={amber}
              className="mt-2.75"
            />
          ) : null}
          <RunAttention run={run} inputPromoted={inputPromoted} />
          {expanded ? <RunCardDetails run={run} quietMinutes={quietMinutes} /> : null}
        </div>
      </div>
    </article>
  );
}
