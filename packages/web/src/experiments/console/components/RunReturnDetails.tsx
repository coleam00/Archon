import { useId, type ReactElement } from 'react';
import type { Run } from '../primitives/run';

type StructuredEntry = [string, readonly unknown[] | Record<string, unknown>];

/** Live labels stay distinct from the authored return keys shown beside them. */
const LIVE_QUESTIONS = 'live_open_questions';
const LIVE_WAITS = 'live_open_waits';

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function isArtifactPointer(value: Record<string, unknown>): boolean {
  return (
    value.type === 'archon_artifact' &&
    typeof value.run_id === 'string' &&
    typeof value.path === 'string'
  );
}

function isDisplayableStructuredValue(
  value: unknown
): value is readonly unknown[] | Record<string, unknown> {
  if (Array.isArray(value)) return value.length > 0;
  if (!isPlainRecord(value) || isArtifactPointer(value)) return false;
  return Object.keys(value).length > 0;
}

export function extractStructuredReturnEntries(
  terminalRecord: Run['terminalRecord'] | undefined
): StructuredEntry[] {
  const returns = terminalRecord?.returns;
  if (returns?.availability !== 'available') return [];
  const value = returns.value;
  if (!isPlainRecord(value)) return [];
  return Object.entries(value).filter((entry): entry is StructuredEntry =>
    isDisplayableStructuredValue(entry[1])
  );
}

function formatStructuredItem(item: unknown): string {
  if (typeof item === 'string') return item;
  if (item === null || item === undefined) return '';
  if (typeof item === 'number' || typeof item === 'boolean') return String(item);
  return JSON.stringify(item, null, 2);
}

/**
 * Renders the terminal record's non-empty structured non-string fields (such as array
 * return fields like `open_questions`) verbatim in authored order, and the item's live
 * attention separately. Authored fields are the run's own record; a live item read is
 * current state, so neither channel suppresses the other.
 */
export function RunReturnDetails({
  terminalRecord,
  currentItem,
}: {
  terminalRecord?: Run['terminalRecord'];
  currentItem?: Run['currentItem'];
}): ReactElement | null {
  const authored = extractStructuredReturnEntries(terminalRecord);
  const live = currentItemEntries(currentItem);
  if (authored.length === 0 && live.length === 0) return null;

  return (
    <>
      {authored.length > 0 ? (
        <ReturnEntries label="Structured workflow output" entries={authored} />
      ) : null}
      {live.length > 0 ? <ReturnEntries label="Live item attention" entries={live} /> : null}
    </>
  );
}

function ReturnEntries({
  label,
  entries,
}: {
  label: string;
  entries: StructuredEntry[];
}): ReactElement {
  // The two sections carry the same field names (`open_questions` beside
  // `live_open_questions`), so the visible title is what tells an operator which record
  // they are reading.
  const headingId = useId();
  return (
    <section
      aria-labelledby={headingId}
      className="mt-3 space-y-3 rounded-lg border border-border bg-surface-elevated px-4 py-3"
    >
      <h2
        id={headingId}
        className="font-mono text-console-11 font-semibold uppercase tracking-console-label text-text-secondary"
      >
        {label}
      </h2>
      {entries.map(([key, value]) => (
        <div key={key} className="space-y-1.5">
          <h3 className="font-mono text-console-10 font-semibold uppercase tracking-console-label text-text-tertiary">
            {key}
          </h3>
          {Array.isArray(value) ? (
            <ol className="list-decimal space-y-2 pl-5 text-console-12 text-text-primary">
              {value.map((item, idx) => (
                <li
                  key={`${key}:${idx.toString()}`}
                  className="whitespace-pre-wrap leading-relaxed [overflow-wrap:anywhere]"
                >
                  {formatStructuredItem(item)}
                </li>
              ))}
            </ol>
          ) : (
            <dl className="grid grid-cols-[auto_minmax(0,1fr)] gap-x-3 gap-y-1.5 text-console-12">
              {Object.entries(value).map(([subKey, subVal]) => (
                <div key={subKey} className="contents">
                  <dt className="font-mono text-text-tertiary [overflow-wrap:anywhere]">
                    {subKey}
                  </dt>
                  <dd className="whitespace-pre-wrap text-text-primary [overflow-wrap:anywhere]">
                    {formatStructuredItem(subVal)}
                  </dd>
                </div>
              ))}
            </dl>
          )}
        </div>
      ))}
    </section>
  );
}

function currentItemEntries(currentItem: Run['currentItem']): StructuredEntry[] {
  if (currentItem === null || currentItem === undefined) return [];
  const questions = currentItem.questions.map(question => question.message);
  const waits = currentItem.waits.map(wait => ({
    event: wait.event,
    // A wait about a branch reads as the server's text forms do: `branch <name>`.
    about: typeof wait.about === 'string' ? wait.about : `branch ${wait.about.branch}`,
    workflow: wait.workflow,
    deadline: wait.deadline,
    overdue: wait.overdue,
  }));
  return [
    ...(questions.length > 0 ? ([[LIVE_QUESTIONS, questions]] as StructuredEntry[]) : []),
    ...(waits.length > 0 ? ([[LIVE_WAITS, waits]] as StructuredEntry[]) : []),
  ];
}
