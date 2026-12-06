import { useState, type ReactElement } from 'react';
import { formatRelativeToBaseline, formatClock, formatCallDuration } from '../lib/format';
import { useStreamContext } from '../lib/stream-context';
import { shortenText, stripWorktreeCd, type KnownPath, type ShortenedPart } from '../lib/run-paths';
import type { InlineToolCall } from '../primitives/message';

interface ToolCallItemProps {
  call: InlineToolCall;
  /** Carried from the parent message since metadata tool calls don't track their own timestamp. */
  timestamp: string;
  /**
   * `chat` (default): name, args preview and duration on one line. `log`: the run log's
   * row, where the agent's description of the call leads and the command, with the
   * run's known paths shortened, is a second line.
   */
  variant?: 'chat' | 'log';
  /** `log` only: the run's directories to shorten. */
  knownPaths?: readonly KnownPath[];
  /** `log` only: show commands exactly as recorded. */
  fullPaths?: boolean;
}

/** A call slower than this is marked in the log. */
export const SLOW_CALL_MS = 5000;

/** A refusal the turn never started has no tool name; the row says so instead of inventing one. */
const NO_START_LABEL = 'no start recorded';

/** The chat row's preview: the first two arguments as `key="value"`, each string cut at 48. */
function argsSummary(input: InlineToolCall['input']): string {
  if (typeof input !== 'object' || input === null || Array.isArray(input)) {
    return (JSON.stringify(input) ?? '').slice(0, 80);
  }
  const entries: [string, unknown][] = Object.entries(input);
  const parts = entries.slice(0, 2).map(([key, value]) => {
    const rendered =
      typeof value === 'string'
        ? `"${value.length > 48 ? `${value.slice(0, 48)}…` : value}"`
        : JSON.stringify(value);
    return `${key}=${rendered}`;
  });
  if (entries.length > 2) parts.push(`+${(entries.length - 2).toString()}`);
  return parts.join(' ');
}

/**
 * The log row's preview: the first two arguments in full, with the run's known paths as
 * tokens, nested ones included (a Codex `file_change` carries its paths in an array). The
 * row's CSS clips the line, so nothing is cut here.
 */
function argParts(
  input: InlineToolCall['input'],
  knownPaths: readonly KnownPath[]
): ShortenedPart[] {
  if (typeof input !== 'object' || input === null || Array.isArray(input)) {
    return valueParts(input, knownPaths);
  }
  const entries: [string, unknown][] = Object.entries(input);
  const parts = entries
    .slice(0, 2)
    .flatMap(([key, value], idx) => [
      `${idx > 0 ? ' ' : ''}${key}=`,
      ...valueParts(value, knownPaths),
    ]);
  if (entries.length > 2) parts.push(` +${(entries.length - 2).toString()}`);
  return parts;
}

/**
 * `value` written like JSON, with each string shown as recorded and its known paths as
 * tokens. Matching runs on the raw strings: JSON escaping would double a Windows path's
 * backslashes, and the escaped spelling matches no known path.
 */
function valueParts(value: unknown, knownPaths: readonly KnownPath[]): ShortenedPart[] {
  if (typeof value === 'string') return ['"', ...shortenText(value, knownPaths), '"'];
  const listed = (items: ShortenedPart[][]): ShortenedPart[] =>
    items.flatMap((item, idx) => (idx > 0 ? [',', ...item] : item));
  if (Array.isArray(value)) {
    return ['[', ...listed(value.map(item => valueParts(item, knownPaths))), ']'];
  }
  if (typeof value === 'object' && value !== null) {
    const fields = Object.entries(value).map(([key, item]) => [
      `${JSON.stringify(key)}:`,
      ...valueParts(item, knownPaths),
    ]);
    return ['{', ...listed(fields), '}'];
  }
  return [JSON.stringify(value) ?? ''];
}

/** The text `parts` show: each known path as its token. */
function shownText(parts: readonly ShortenedPart[]): string {
  return parts.map(part => (typeof part === 'string' ? part : part.token)).join('');
}

export function ToolCallItem(props: ToolCallItemProps): ReactElement {
  return props.variant === 'log' ? <LogToolCallRow {...props} /> : <ChatToolCallRow {...props} />;
}

/**
 * Tool-call row, design v3 (.log-row.tool): offset gutter · purple TOOL tag ·
 * name + args preview · duration · chevron. When there is detail to show, the
 * row is a button that toggles the args/result detail below it.
 */
function ChatToolCallRow({ call, timestamp }: ToolCallItemProps): ReactElement {
  const [expanded, setExpanded] = useState(false);
  const { runStartedAt } = useStreamContext();
  const displayed = formatRelativeToBaseline(timestamp, runStartedAt);
  const wallClock = formatClock(timestamp);
  const summary = argsSummary(call.input);
  const hasInput = summary.length > 0;
  const hasDetails = hasInput || (call.output !== undefined && call.output.length > 0);

  const row = (
    <>
      <time
        dateTime={timestamp}
        title={wallClock}
        className="w-14 shrink-0 font-mono text-console-12 tabular-nums text-text-tertiary"
      >
        {displayed}
      </time>
      <span
        className="shrink-0 rounded-sm border px-1.75 py-0.5 font-mono text-console-10 font-bold uppercase tracking-widest"
        // Inline because the console scope's wildcard border-color rule
        // repaints Tailwind border utilities (see theme.css).
        style={{
          color: 'var(--brand-violet)',
          background: 'color-mix(in oklch, var(--brand-violet), transparent 86%)',
          borderColor: 'color-mix(in oklch, var(--brand-violet), transparent 70%)',
        }}
      >
        Tool
      </span>
      <span className="flex min-w-0 flex-1 items-baseline gap-2.5">
        <span className="shrink-0 font-mono text-console-13 font-bold text-text-primary">
          {call.title ?? call.name ?? NO_START_LABEL}
        </span>
        {summary.length > 0 ? (
          <span className="min-w-0 truncate font-mono text-console-12 text-text-tertiary">
            {summary}
          </span>
        ) : null}
      </span>
      <CallOutcome call={call} />
      {call.durationMs !== undefined ? (
        <span className="shrink-0 font-mono text-console-12 tabular-nums text-text-tertiary">
          {call.durationMs.toString()}ms
        </span>
      ) : null}
      {hasDetails ? (
        <span
          aria-hidden
          className="shrink-0 font-mono text-console-11 text-text-tertiary transition-transform"
          style={{ transform: expanded ? 'rotate(90deg)' : 'rotate(0deg)' }}
        >
          ▸
        </span>
      ) : null}
    </>
  );

  return (
    <div className="flex flex-col border-b border-border/60 py-2.75">
      {hasDetails ? (
        <button
          type="button"
          aria-expanded={expanded}
          onClick={() => {
            setExpanded(v => !v);
          }}
          className="flex w-full items-center gap-4 text-left transition-colors hover:bg-surface-hover/50"
        >
          {row}
        </button>
      ) : (
        <div className="flex items-center gap-4">{row}</div>
      )}
      {expanded && hasDetails ? (
        <ToolCallDetails call={call} hasInput={hasInput} className="ml-18 mt-2" />
      ) : null}
    </div>
  );
}

function inputField(input: InlineToolCall['input'], key: string): string | null {
  if (typeof input !== 'object' || input === null || Array.isArray(input)) return null;
  const value = input[key];
  return typeof value === 'string' && value.trim().length > 0 ? value : null;
}

/** How a call ended, when it did not simply complete. */
function CallOutcome({ call }: Pick<ToolCallItemProps, 'call'>): ReactElement | null {
  if (call.status === 'failed' || call.status === 'cancelled') {
    return (
      <span className="shrink-0 font-mono text-console-12 text-error">
        {call.refused === true ? 'refused' : call.status}
        {call.exitCode !== undefined ? ` (exit ${call.exitCode.toString()})` : ''}
      </span>
    );
  }
  if (call.outcomeUnrecorded === true) {
    return (
      <span className="shrink-0 font-mono text-console-12 text-text-tertiary">
        no result recorded
      </span>
    );
  }
  return null;
}

/**
 * The run log's tool row: the tool's name, then the agent's description of the call (or the
 * provider's title, or the name) leads; the command follows on a truncated second line. Both
 * lines drop the worktree `cd` and show known paths as tokens unless `fullPaths` is set; a
 * provider's title is often the command itself. The row expands to the recorded command
 * and the call's input and result.
 */
function LogToolCallRow({
  call,
  timestamp,
  knownPaths = [],
  fullPaths = false,
}: ToolCallItemProps): ReactElement {
  const [expanded, setExpanded] = useState(false);
  const description = inputField(call.input, 'description');
  const command = inputField(call.input, 'command');
  const paths = fullPaths ? [] : knownPaths;
  const display = (text: string): ShortenedPart[] =>
    shortenText(fullPaths ? text : stripWorktreeCd(text, knownPaths).command, paths);
  const lead = display(description ?? call.title ?? call.name ?? NO_START_LABEL);
  const leadText = shownText(lead);
  const shown = command !== null ? display(command) : argParts(call.input, paths);
  const shownLine = shownText(shown);

  return (
    <div className="flex flex-col py-1.5">
      <button
        type="button"
        aria-expanded={expanded}
        title={formatClock(timestamp)}
        onClick={() => {
          setExpanded(v => !v);
        }}
        className="flex w-full items-start gap-3 rounded px-2 py-1 text-left transition-colors hover:bg-surface-hover/50"
      >
        <span className="flex min-w-0 flex-1 flex-col">
          <span className="flex min-w-0 items-baseline gap-2">
            {call.name !== undefined && leadText !== call.name ? (
              <span className="max-w-48 shrink-0 truncate font-mono text-console-11 text-text-tertiary">
                {call.name}
              </span>
            ) : null}
            <span className="min-w-0 truncate text-console-13 font-medium text-text-primary">
              <PathParts parts={lead} />
            </span>
          </span>
          {shownLine.length > 0 && shownLine !== leadText ? (
            <span className="min-w-0 truncate font-mono text-console-11 text-text-tertiary">
              <PathParts parts={shown} />
            </span>
          ) : null}
        </span>
        <CallOutcome call={call} />
        {call.durationMs !== undefined ? <CallDuration durationMs={call.durationMs} /> : null}
        <span
          aria-hidden
          className="shrink-0 font-mono text-console-11 text-text-tertiary transition-transform"
          style={{ transform: expanded ? 'rotate(90deg)' : 'rotate(0deg)' }}
        >
          ▸
        </span>
      </button>
      {expanded ? <LogCallDetails call={call} command={command} /> : null}
    </div>
  );
}

/** A call's duration, marked slow at 5 s or more. */
function CallDuration({ durationMs }: { durationMs: number }): ReactElement {
  const slow = durationMs >= SLOW_CALL_MS;
  return (
    <span
      title={slow ? 'over 5 s' : undefined}
      className={`shrink-0 font-mono text-console-12 tabular-nums ${slow ? 'text-warning' : 'text-text-tertiary'}`}
    >
      {formatCallDuration(durationMs)}
    </span>
  );
}

/** An opened log row: the recorded command first, then the input and output. */
function LogCallDetails({
  call,
  command,
}: {
  call: InlineToolCall;
  command: string | null;
}): ReactElement {
  return (
    <div className="ml-2 mt-1.5 flex flex-col gap-1.5">
      {command !== null ? (
        <pre className="overflow-x-auto whitespace-pre-wrap break-all rounded border border-border bg-surface-inset p-2 font-mono text-console-11 leading-relaxed text-text-primary">
          {command}
        </pre>
      ) : null}
      <ToolCallDetails call={call} hasInput={argsSummary(call.input).length > 0} />
    </div>
  );
}

/** Text with the run's known paths drawn as tokens, each holding its full path on hover. */
export function PathText({
  text,
  knownPaths,
}: {
  text: string;
  knownPaths: readonly KnownPath[];
}): ReactElement {
  return <PathParts parts={shortenText(text, knownPaths)} />;
}

function PathParts({ parts }: { parts: readonly ShortenedPart[] }): ReactElement {
  return (
    <>
      {parts.map((part, idx) =>
        typeof part === 'string' ? (
          part
        ) : (
          <span
            // Parts are positional and never reorder.
            key={idx}
            title={part.path}
            className="rounded-sm px-0.5 text-[color:var(--brand-magenta)]"
            style={{ background: 'color-mix(in oklch, var(--brand-magenta), transparent 88%)' }}
          >
            {part.token}
          </span>
        )
      )}
    </>
  );
}

function ToolCallDetails({
  call,
  hasInput,
  className = '',
}: Pick<ToolCallItemProps, 'call'> & {
  hasInput: boolean;
  className?: string;
}): ReactElement {
  return (
    <div className={`${className} space-y-1.5`}>
      {hasInput ? (
        <pre className="max-h-80 overflow-auto rounded border border-border bg-surface-inset p-2 font-mono text-console-11 leading-relaxed text-text-secondary">
          {JSON.stringify(call.input, null, 2)}
        </pre>
      ) : null}
      {call.output !== undefined && call.output.length > 0 ? (
        <div>
          <div className="mb-0.5 text-console-9 font-semibold uppercase tracking-wider text-text-tertiary">
            Result
          </div>
          <pre className="overflow-x-auto whitespace-pre-wrap break-words rounded border border-border bg-surface-inset p-2 font-mono text-console-11 leading-relaxed text-text-secondary">
            {call.output.length > 2000
              ? `${call.output.slice(0, 2000)}\n\n… (${(call.output.length - 2000).toString()} more chars)`
              : call.output}
          </pre>
          {call.outputTruncated === true ? (
            <div className="mt-0.5 text-console-10 text-text-tertiary">
              Output cut short by the provider.
            </div>
          ) : null}
        </div>
      ) : null}
    </div>
  );
}
