/**
 * The pieces both run views (the cards and the rows of the Runs page) are built from. How
 * a run's item, position, models, activity, time, last message, facts and actions are
 * shown is decided here once, so a change to any of them lands in both views. A piece
 * renders nothing when the run recorded nothing for it.
 */
import type { ReactElement, ReactNode } from 'react';
import { Link } from 'react-router';
import { AlignLeft, Bot, Cpu, SquareTerminal, TriangleAlert } from 'lucide-react';
import { RunningDot } from './LiveDot';
import { OriginBadge } from './OriginBadge';
import { RelativeRunTime } from './RelativeRunTime';
import { runDetailPath, type Run } from '../primitives/run';
import { elapsedSince, formatClock, formatCost, formatElapsed, shortRunId } from '../lib/format';
import { runElapsedLabel } from '../lib/run-status';
import { runPosition, type RunActivity, type RunPosition } from '../lib/run-view';
import { runningModels, runsOnlyCommands, stepModelDetail, type RunStep } from '../lib/step-model';
import { offeredEndings, useRunActions } from '../lib/use-run-actions';

/** Present + non-empty — narrows `string | null | undefined` to `string`. */
export const hasValue = (v: string | null | undefined): v is string => v != null && v !== '';

/** Keeps a click inside a run from also opening it. */
const stopPropagation = (event: { stopPropagation: () => void }): void => {
  event.stopPropagation();
};

/**
 * The run's one status dot: live blue, still blue once not live, amber when quiet, paused or
 * waiting to start.
 */
export function RunStatusDot({
  run,
  isLive,
  quiet,
}: {
  run: Run;
  isLive: boolean;
  quiet: boolean;
}): ReactElement {
  if (run.status === 'running' && !quiet && run.waitingToStart !== true)
    return <RunningDot live={isLive} />;
  return (
    <span
      aria-hidden
      className={`h-2 w-2 shrink-0 rounded-full bg-warning ${run.status === 'paused' ? 'animate-pulse' : ''}`}
    />
  );
}

/**
 * Where a title's opening reference ends (`#3` of `#3 Version history`), or 0 when it opens
 * with none. Typography only: the reference is drawn muted, the title is still shown whole
 * and as recorded, and nothing reads the reference's value.
 */
function leadingReferenceEnd(title: string): number {
  const end = title.indexOf(' ');
  return title.startsWith('#') && end > 1 ? end : 0;
}

/**
 * What the run works on, and where that came from: its item's title as recorded, else the
 * item's key, else the run's input when it is on no item; null when it has none of them. The
 * one place that makes this choice: the item line shows it, and the facts list the input
 * only when the item line shows something else.
 */
function runHeadline(run: Run): { source: 'title' | 'key' | 'input'; text: string } | null {
  if (hasValue(run.itemTitle)) return { source: 'title', text: run.itemTitle };
  if (hasValue(run.itemKey)) return { source: 'key', text: run.itemKey };
  return run.userMessage !== '' ? { source: 'input', text: run.userMessage } : null;
}

/**
 * The run's headline (`runHeadline`). A title or an input sits on one line, truncated, with
 * the whole text as its tooltip. A key is shown whole and wraps: it is the run's subject, and
 * half of one identifies nothing. A title and a key are shown as recorded; neither is parsed,
 * and no forge is read. A run with no message that a binding started also says why, under
 * the headline, as the recent-run row does in the message's place; under a title, the item's
 * key gets a line of its own above it, so runs of one lane on different items read apart. Both
 * lines wrap rather than clip: the cause names the run it followed, and half of that is no use.
 */
export function RunItemLine({
  run,
  className,
}: {
  run: Run;
  className: string;
}): ReactElement | null {
  const headline = runHeadline(run);
  const origin = run.userMessage === '' && run.startOrigin != null ? run.startOrigin.text : null;
  // Under a title the key is not shown, and the key is what tells a lane's runs apart.
  const originKey =
    origin !== null && headline?.source === 'title' && hasValue(run.itemKey) ? run.itemKey : null;
  if (headline === null && origin === null) return null;
  const referenceEnd = headline?.source === 'title' ? leadingReferenceEnd(headline.text) : 0;
  return (
    <>
      {headline !== null ? (
        <span
          className={`block min-w-0 ${className} ${headline.source === 'key' ? 'break-words font-mono font-medium' : 'truncate'}`}
          title={headline.text}
        >
          {referenceEnd > 0 ? (
            <span className="font-normal text-text-tertiary">
              {headline.text.slice(0, referenceEnd)}
            </span>
          ) : null}
          {headline.text.slice(referenceEnd)}
        </span>
      ) : null}
      {originKey !== null ? (
        <span
          data-start-origin-key
          className="block min-w-0 break-words font-mono text-console-11 text-text-tertiary"
        >
          {originKey}
        </span>
      ) : null}
      {origin !== null ? (
        <span
          data-start-origin
          className="block min-w-0 break-words text-console-11 text-text-tertiary"
        >
          {origin}
        </span>
      ) : null}
    </>
  );
}

const Strong = ({ children }: { children: ReactNode }): ReactElement => (
  <b className="font-semibold text-text-primary">{children}</b>
);
const Count = ({ children }: { children: ReactNode }): ReactElement => (
  <small className="mr-1 font-mono text-console-11 text-text-tertiary">{children}</small>
);
const Sep = (): ReactElement => <span className="text-text-tertiary"> · </span>;

const n = (value: number): string => value.toString();

/** The card form: "Step 3 of 7 · implement". */
function positionText(position: RunPosition): ReactNode {
  switch (position.kind) {
    case 'starting':
      return 'Starting…';
    case 'step':
      return (
        <>
          {`Step ${n(position.index)} of ${n(position.total)}`}
          <Sep />
          <Strong>{position.name}</Strong>
        </>
      );
    case 'parallel':
      return (
        <>
          {`${n(position.names.length)} steps at once`}
          <Sep />
          <Strong>{position.names.join(', ')}</Strong>
        </>
      );
    case 'between':
      return `${n(position.done)} of ${n(position.total)} steps done`;
    case 'nodes':
      return <Strong>{position.names.join(', ')}</Strong>;
  }
}

/** The table form: "3/7 implement". */
function compactPositionText(position: RunPosition): ReactNode {
  switch (position.kind) {
    case 'starting':
      return 'starting…';
    case 'step':
      return (
        <>
          <Count>{`${n(position.index)}/${n(position.total)}`}</Count>
          <Strong>{position.name}</Strong>
        </>
      );
    case 'parallel':
      return (
        <>
          <Count>{`${n(position.names.length)}×`}</Count>
          <Strong>{position.names.join(', ')}</Strong>
        </>
      );
    case 'between':
      return <Count>{`${n(position.done)}/${n(position.total)}`}</Count>;
    case 'nodes':
      return <Strong>{position.names.join(', ')}</Strong>;
  }
}

/**
 * Where the run is: "Step 3 of 7 · implement", "3 steps at once · code, tests", or
 * "Starting…"; `compact` is the table form ("3/7 implement"). A running run that is no
 * longer live says its position is the last one recorded.
 */
export function RunPositionText({
  run,
  isLive,
  compact = false,
}: {
  run: Run;
  isLive: boolean;
  compact?: boolean;
}): ReactElement | null {
  const position = runPosition(run);
  if (position === null) return null;
  return (
    <span className="min-w-0 truncate text-text-secondary">
      {run.status === 'running' && !isLive ? 'last recorded ' : ''}
      {compact ? compactPositionText(position) : positionText(position)}
    </span>
  );
}

function ModelChip({ shell, children }: { shell: boolean; children: ReactNode }): ReactElement {
  const Icon = shell ? SquareTerminal : Cpu;
  return (
    <span
      className={`inline-flex max-w-40 items-center gap-1 rounded-full border bg-surface-elevated py-px pl-1.5 pr-2 font-mono text-console-11 ${
        shell ? 'text-text-secondary' : 'text-text-primary'
      }`}
      style={{ borderColor: 'var(--border)' }}
    >
      <Icon
        aria-hidden
        className={`h-3 w-3 shrink-0 ${shell ? 'text-text-tertiary' : 'text-accent-bright'}`}
      />
      <span className="truncate">{children}</span>
    </span>
  );
}

const MAX_MODELS_SHOWN = 2;

/**
 * The models the running steps use, by the short name they recorded: a chip each, or
 * `opus + sonnet` as text, two at most and then a count. A run working only in shell
 * commands says so; one whose running steps recorded no model shows nothing.
 */
export function RunModels({
  steps,
  variant,
}: {
  steps: readonly RunStep[];
  variant: 'chips' | 'text';
}): ReactElement | null {
  const models = runningModels(steps);
  if (models.length === 0) {
    if (!runsOnlyCommands(steps)) return null;
    return variant === 'chips' ? (
      <ModelChip shell>shell command</ModelChip>
    ) : (
      <span className="truncate font-mono text-console-11 text-text-tertiary">shell command</span>
    );
  }
  const shown = models.slice(0, MAX_MODELS_SHOWN);
  const more = models.length - shown.length;
  const title = models.map(model => model.detail).join(', ');
  const moreText = more > 0 ? `+${more.toString()}` : null;
  if (variant === 'text') {
    return (
      <span className="min-w-0 truncate font-mono text-console-11 text-text-primary" title={title}>
        {shown.map(model => model.name).join(' + ')}
        {moreText !== null ? ` ${moreText}` : null}
      </span>
    );
  }
  return (
    <span className="inline-flex min-w-0 items-center gap-1.5" title={title}>
      {shown.map(model => (
        <ModelChip key={model.key} shell={false}>
          {model.name}
        </ModelChip>
      ))}
      {moreText !== null ? (
        <span className="font-mono text-console-11 text-text-tertiary">{moreText}</span>
      ) : null}
    </span>
  );
}

/** "active 4m ago", "running a command", "starting", or the amber "quiet 13m". */
export function RunActivityText({
  activity,
  className = '',
}: {
  activity: RunActivity | null;
  className?: string;
}): ReactElement | null {
  if (activity === null) return null;
  if (activity.kind === 'quiet') {
    return (
      <span className={`inline-flex items-center gap-1 font-medium text-warning ${className}`}>
        <TriangleAlert aria-hidden className="h-3 w-3 shrink-0" />
        {`quiet ${activity.minutes.toString()}m`}
      </span>
    );
  }
  const text =
    activity.kind === 'active'
      ? activity.label
      : activity.kind === 'command'
        ? 'running a command'
        : 'starting';
  return <span className={`text-text-tertiary ${className}`}>{text}</span>;
}

/** How long the run has been going, or since launch once it is not live. */
export function RunElapsed({ run, className }: { run: Run; className: string }): ReactElement {
  return (
    <span className={`tabular-nums ${className}`}>
      {runElapsedLabel(run, formatElapsed(elapsedSince(run.startedAt)))}
    </span>
  );
}

/** Whether `RunLastMessage` has anything to show: a message, or why there is none. */
export function hasLastMessage(progress: NonNullable<Run['progress']>): boolean {
  return progress.last_message !== null || runsOnlyCommands(progress.steps);
}

/**
 * The run's last agent message with its step and time: quoted beside an agent mark, or
 * plain. A run with no message because it is in a shell command says so in one muted line;
 * otherwise no message renders nothing.
 */
export function RunLastMessage({
  run,
  variant,
}: {
  run: Run;
  variant: 'quote' | 'plain';
}): ReactElement | null {
  const progress = run.progress;
  if (progress == null || !hasLastMessage(progress)) return null;
  const message = progress.last_message;
  const body =
    message === null ? (
      <p className="text-text-tertiary">No agent message yet: this run is in a shell command.</p>
    ) : (
      <div className="text-text-primary">
        <p className="line-clamp-3 whitespace-pre-line">
          {message.text}
          {message.truncated === true ? '…' : ''}
        </p>
        <p className="mt-0.5 text-console-11 text-text-tertiary">
          {variant === 'quote' ? 'last message · ' : ''}
          {message.node_id} · {formatClock(message.at)}
        </p>
      </div>
    );
  if (variant === 'plain') return <div className="text-console-12 leading-normal">{body}</div>;
  return (
    <div className="grid grid-cols-[auto_minmax(0,1fr)] items-start gap-2.5">
      <span
        aria-hidden
        className="grid h-6 w-6 place-items-center rounded-md border bg-surface-elevated text-accent-bright"
        style={{ borderColor: 'var(--border)' }}
      >
        <Bot className="h-3 w-3" />
      </span>
      <div
        className="border-l-2 pl-2.5 text-console-13 leading-normal"
        style={{ borderColor: 'var(--border-bright)' }}
      >
        {body}
      </div>
    </div>
  );
}

/** For a quiet run: how long nothing has happened, and where to look. */
export function RunQuietNote({
  run,
  minutes,
  className,
}: {
  run: Run;
  minutes: number;
  className: string;
}): ReactElement {
  return (
    <p className={`flex items-center gap-1.5 text-console-12 text-warning ${className}`}>
      <TriangleAlert aria-hidden className="h-3 w-3 shrink-0" />
      <span>
        Running, but nothing has happened for {minutes} minutes. Check the{' '}
        <Link to={runDetailPath(run)} onClick={stopPropagation} className="underline">
          log
        </Link>
        .
      </span>
    </p>
  );
}

const ACTION_CLASS =
  'inline-flex items-center gap-1.5 rounded-md border bg-transparent px-2.5 py-1 text-console-11 font-medium transition-colors disabled:opacity-50';

/**
 * Log, and Cancel for a running run. Cancel asks first and reports a refusal exactly as the run
 * page does. A paused run's endings are in `RunAttention`, on the same card.
 */
export function RunActions({ run, className }: { run: Run; className: string }): ReactElement {
  const { busy, error, notice, call } = useRunActions(run);
  return (
    <div className={`flex flex-wrap items-center gap-2 ${className}`}>
      {error !== null ? (
        <span className="whitespace-pre-line font-mono text-console-11 text-error">{error}</span>
      ) : null}
      {notice !== null ? (
        <span role="status" className="font-mono text-console-11 text-text-secondary">
          {notice}
        </span>
      ) : null}
      <Link
        to={runDetailPath(run)}
        onClick={stopPropagation}
        className={`${ACTION_CLASS} text-text-primary hover:bg-surface-hover`}
        style={{ borderColor: 'var(--border-bright)' }}
      >
        <AlignLeft aria-hidden className="h-3 w-3" />
        Log
      </Link>
      {run.status === 'running' && offeredEndings(run, false).cancel ? (
        <button
          type="button"
          onClick={event => {
            event.stopPropagation();
            void call('cancel');
          }}
          disabled={busy !== null}
          className={`${ACTION_CLASS} text-error hover:bg-error/10`}
          style={{ borderColor: 'color-mix(in oklch, var(--error), transparent 55%)' }}
        >
          {busy === 'cancel' ? 'Cancelling…' : 'Cancel'}
        </button>
      ) : null}
    </div>
  );
}

export type RunFactKey = 'branch' | 'model' | 'cost' | 'origin' | 'started' | 'run' | 'input';

export const RUN_FACT_LABEL: Record<RunFactKey, string> = {
  branch: 'Branch',
  model: 'Model',
  cost: 'Cost',
  origin: 'From',
  started: 'Started',
  run: 'Run',
  input: 'Input',
};

/** The run's branch, or the base it works from when it has no branch of its own. */
function branchLabel(progress: Run['progress']): string | null {
  if (hasValue(progress?.branch)) return progress.branch;
  return hasValue(progress?.base_branch) ? `from ${progress.base_branch}` : null;
}

/** The first running step's model, with its tier and effort. */
function runningModelDetail(progress: Run['progress']): string | null {
  for (const step of progress?.steps ?? []) {
    const detail = step.state === 'running' ? stepModelDetail(step) : null;
    if (detail !== null) return detail;
  }
  return null;
}

/**
 * The run's recorded facts that both views list, each present only when recorded. The
 * input is a fact only when the item line shows something else.
 */
export function runFacts(run: Run): Partial<Record<RunFactKey, ReactNode>> {
  const facts: Partial<Record<RunFactKey, ReactNode>> = {
    started: <RelativeRunTime className="whitespace-nowrap" at={run.startedAt} verb="Started" />,
    run: <span title={run.id}>{shortRunId(run.id)}</span>,
  };
  const branch = branchLabel(run.progress);
  if (branch !== null) facts.branch = branch;
  const model = runningModelDetail(run.progress);
  if (model !== null) facts.model = model;
  if (typeof run.costUsd === 'number') {
    facts.cost = (
      <span className="tabular-nums" title="Reported agent cost; may be partial">
        {`Reported cost ${formatCost(run.costUsd)} (may be partial)`}
      </span>
    );
  }
  if (run.origin !== null) facts.origin = <OriginBadge origin={run.origin} />;
  const headline = runHeadline(run);
  if (headline !== null && headline.source !== 'input' && run.userMessage !== '') {
    facts.input = run.userMessage;
  }
  return facts;
}
