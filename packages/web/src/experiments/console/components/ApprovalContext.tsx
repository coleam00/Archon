import { useMemo, useState, type ReactElement } from 'react';
import { Link } from 'react-router';
import { useEntity } from '../store/cache';
import { K } from '../store/keys';
import * as skill from '../skills';
import type { RunEvent, TextEvent } from '../primitives/event';
import type { Run } from '../primitives/run';

interface ApprovalContextProps {
  run: Run;
}

interface RunDetailView {
  run: unknown;
  events: RunEvent[];
}

const PREVIEW_CHARS = 520;

function isTextEvent(e: RunEvent): e is TextEvent {
  return e.kind === 'text';
}

/** Trim markdown to a single paragraph + line-level slice under PREVIEW_CHARS. */
function previewOf(content: string): { text: string; truncated: boolean } {
  const trimmed = content.trim();
  if (trimmed.length <= PREVIEW_CHARS) return { text: trimmed, truncated: false };
  // Prefer to cut on a paragraph boundary near the end of the preview window.
  const slice = trimmed.slice(-PREVIEW_CHARS);
  const nlIdx = slice.indexOf('\n\n');
  const preview = nlIdx > 0 && nlIdx < PREVIEW_CHARS - 120 ? slice.slice(nlIdx + 2) : slice;
  return { text: preview, truncated: true };
}

/**
 * Shows the most recent AI text event for a paused run so the user can see
 * the **actual question** they're being asked to answer (the approval node's
 * own `message` is usually just "answer the questions above"). Loads lazily
 * via getRun() — the backend bundles `events` alongside the run.
 *
 * If the cache already has detail (because the user opened the run recently)
 * this is zero-cost. Otherwise: one fetch per visible paused card, which is
 * acceptable at typical cardinality (0-2 paused runs at once).
 */
export function ApprovalContext({ run }: ApprovalContextProps): ReactElement | null {
  const [expanded, setExpanded] = useState(false);
  const { data } = useEntity<RunDetailView>(K.run(run.id), () => skill.getRun(run.id));

  const lastText = useMemo<TextEvent | null>(() => {
    const events = data?.events ?? [];
    for (let i = events.length - 1; i >= 0; i--) {
      const e = events[i];
      if (e !== undefined && isTextEvent(e)) return e;
    }
    return null;
  }, [data?.events]);

  if (lastText === null) return null;

  const { text, truncated } = previewOf(lastText.content);
  const showFull = expanded ? lastText.content.trim() : text;

  return (
    <div className="mt-2 rounded border border-border bg-surface-inset/60 p-3">
      <div className="mb-1 flex items-center justify-between">
        <span className="text-console-10 font-semibold uppercase tracking-console-label-wide text-text-tertiary">
          What the agent is asking
        </span>
        {run.projectId !== null ? (
          <Link
            to={`/console/p/${run.projectId}/r/${run.id}`}
            className="text-console-11 text-text-tertiary transition-colors hover:text-text-primary"
            onClick={e => {
              e.stopPropagation();
            }}
          >
            Open full run →
          </Link>
        ) : null}
      </div>
      <div className="markdown-preview whitespace-pre-wrap break-words text-console-13 leading-relaxed text-text-primary">
        {showFull}
      </div>
      {truncated ? (
        <button
          type="button"
          onClick={e => {
            e.stopPropagation();
            setExpanded(v => !v);
          }}
          className="mt-1 font-mono text-console-11 text-text-tertiary transition-colors hover:text-text-primary"
        >
          {expanded ? '← Collapse' : 'Show full message →'}
        </button>
      ) : null}
    </div>
  );
}
