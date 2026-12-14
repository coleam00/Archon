import type { ReactElement } from 'react';
import type { Run } from '../primitives/run';
import { durationWords } from '../factory/lib/duration';
import { elapsedSince } from '../lib/format';
import { isStalled } from '../lib/run-status';

/** How long ago `iso` was, with its units. */
export const ago = (iso: string): string => durationWords(elapsedSince(iso) * 1000);

/** What an open call runs: its tool, and the title the provider gave it, such as the command. */
export function callText({ name, title }: { name: string; title?: string }): string {
  return title === undefined || title === '' || title === name ? name : `${name}: ${title}`;
}

/** A stalled run's overdue calls, on the run page and the run cards. The owning view's clock moves the times. */
export function ToolCallAttentionSection({ run }: { run: Run }): ReactElement | null {
  if (!isStalled(run)) return null;
  return (
    <div className="w-full px-4 py-2 text-xs text-warning">
      {/* The static notice is live; the moving rows are not, so they never re-announce. */}
      <p role="status">
        Stalled: no progress on the open tool calls. This is not proof the run is hung.
      </p>
      <p className="text-text-secondary">
        {run.lastActivityAt == null
          ? 'No run activity recorded.'
          : `Run last active ${ago(run.lastActivityAt)} ago.`}
      </p>
      {(run.toolCallAttention ?? []).map(call => (
        <p key={JSON.stringify([call.streamId, call.toolCallId])} className="break-words font-mono">
          {call.nodeId} · {call.provider} · {callText(call)} (running {ago(call.startedAt)}; no
          progress {ago(call.lastProgressAt)})
        </p>
      ))}
    </div>
  );
}
