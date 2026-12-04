import { useEffect, useState, type ReactElement } from 'react';
import type { Run } from '../primitives/run';
import { elapsedSince, formatElapsed } from '../lib/format';
import { HttpError, errorDetail } from '../lib/http';
import { toolCallSilenceIsInformational } from '../lib/run-status';
import * as skill from '../skills';
import { invalidate } from '../store/cache';
import { K } from '../store/keys';

export function ToolCallAttentionSection({
  run,
  allowEndTurn = false,
}: {
  run: Run;
  allowEndTurn?: boolean;
}): ReactElement | null {
  const [, tick] = useState(0);
  const [confirming, setConfirming] = useState(false);
  // The identities the operator saw when confirmation opened. A refetch that swaps them goes
  // to the server as a changed confirmation, not as a request for whatever is there now.
  const [confirmed, setConfirmed] = useState<
    { streamId: string; toolCallId: string; raisedAt: string }[]
  >([]);
  const [busy, setBusy] = useState(false);
  // Kept per run so a stale notice never appears on another run, and so the
  // server's account survives the refetch that clears the stall list.
  const [notice, setNotice] = useState<{ runId: string; text: string } | null>(null);
  const calls = run.status === 'running' ? (run.toolCallAttention ?? []) : [];
  const shown = notice?.runId === run.id ? notice.text : null;
  useEffect(() => {
    if (calls.length === 0) return;
    const timer = setInterval(() => {
      tick(n => n + 1);
    }, 1000);
    return (): void => {
      clearInterval(timer);
    };
  }, [calls.length]);
  if (calls.length === 0)
    return shown === null ? null : (
      <div className="w-full px-4 py-2 text-xs text-text-secondary">
        {/* Announced on its own: the result is not beside the rows once they clear. */}
        <p role="status">{shown}</p>
      </div>
    );
  const activityAfterProgress = toolCallSilenceIsInformational(run);
  const endTurn = async (): Promise<void> => {
    setBusy(true);
    setNotice(null);
    try {
      setNotice({
        runId: run.id,
        text: await skill.endTurnRequest(run.id, confirmed),
      });
      setConfirming(false);
      invalidate('runs');
      invalidate(K.run(run.id));
    } catch (error) {
      setNotice({
        runId: run.id,
        text: errorDetail(error),
      });
      // The server refused this snapshot because the stalls changed. Keep the refusal,
      // refresh the rows, and close the confirmation so the rejected snapshot cannot be
      // submitted again without a fresh look at what is stalled now.
      if (error instanceof HttpError && error.status === 409) {
        setConfirming(false);
        setConfirmed([]);
        invalidate('runs');
        invalidate(K.run(run.id));
      }
    } finally {
      setBusy(false);
    }
  };
  return (
    <div
      className={`w-full px-4 py-2 text-xs ${
        activityAfterProgress ? 'text-text-secondary' : 'text-warning'
      }`}
    >
      {/* The static notice is live; the ticking rows are not, so they never re-announce. */}
      <p role="status">
        {activityAfterProgress
          ? 'Tool calls are silent, but the run recorded activity more recently. This notice is informational and is not in Needs you.'
          : 'Tool calls have not reported progress. This is not proof the run is hung; it is informational and is not in Needs you.'}
      </p>
      <p className="text-text-secondary">
        {run.lastActivityAt == null
          ? 'No run activity recorded.'
          : `Run last active ${formatElapsed(elapsedSince(run.lastActivityAt))} ago.`}
      </p>
      {calls.map(call => (
        <p key={JSON.stringify([call.streamId, call.toolCallId])} className="break-words font-mono">
          {call.nodeId} · {call.provider} · {call.name}: {call.title || call.name} (running{' '}
          {formatElapsed(elapsedSince(call.startedAt))}; no progress{' '}
          {formatElapsed(elapsedSince(call.lastProgressAt))})
        </p>
      ))}
      {allowEndTurn ? (
        <div className="mt-1">
          {confirming ? (
            <div className="flex flex-wrap items-center gap-2">
              <span>
                Record a request to end all stalled turns and their commands? The run itself keeps
                running.
              </span>
              <button
                type="button"
                disabled={busy}
                onClick={() => void endTurn()}
                className="rounded border border-warning/50 px-2 py-0.5 font-semibold hover:bg-warning/10 disabled:opacity-50"
              >
                Record end-turn request
              </button>
              <button
                type="button"
                disabled={busy}
                onClick={() => setConfirming(false)}
                className="rounded border border-border px-2 py-0.5 hover:bg-surface-hover disabled:opacity-50"
              >
                Keep waiting
              </button>
            </div>
          ) : (
            <button
              type="button"
              onClick={() => {
                setConfirmed(
                  calls.map(({ streamId, toolCallId, raisedAt }) => ({
                    streamId,
                    toolCallId,
                    raisedAt,
                  }))
                );
                setConfirming(true);
              }}
              className="rounded border border-border px-2 py-0.5 hover:bg-surface-hover"
            >
              End stalled turn…
            </button>
          )}
          {shown === null ? null : (
            <p role="status" className="mt-1">
              {shown}
            </p>
          )}
        </div>
      ) : null}
    </div>
  );
}
