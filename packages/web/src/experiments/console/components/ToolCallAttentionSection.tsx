import { useEffect, useState, type ReactElement } from 'react';
import type { Run } from '../primitives/run';
import { elapsedSince, formatElapsed } from '../lib/format';
import * as skill from '../skills';
import { invalidate } from '../store/cache';
import { K } from '../store/keys';

function latestProgress(calls: NonNullable<Run['toolCallAttention']>): string | undefined {
  return calls.map(call => call.lastProgressAt).sort((a, b) => Date.parse(b) - Date.parse(a))[0];
}

export function ToolCallAttentionSection({
  run,
  allowEndTurn = false,
}: {
  run: Run;
  allowEndTurn?: boolean;
}): ReactElement | null {
  const [, tick] = useState(0);
  const [confirming, setConfirming] = useState(false);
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
        <p>{shown}</p>
      </div>
    );
  const progressAt = latestProgress(calls);
  const activityAfterProgress =
    progressAt !== undefined &&
    run.lastActivityAt != null &&
    Date.parse(run.lastActivityAt) > Date.parse(progressAt);
  const endTurn = async (): Promise<void> => {
    setBusy(true);
    setNotice(null);
    try {
      setNotice({
        runId: run.id,
        text: await skill.endTurnRequest(
          run.id,
          calls.map(({ streamId, toolCallId, raisedAt }) => ({ streamId, toolCallId, raisedAt }))
        ),
      });
      setConfirming(false);
      invalidate('runs');
      invalidate(K.run(run.id));
    } catch (error) {
      setNotice({
        runId: run.id,
        text: error instanceof Error ? error.message : 'Could not record the request.',
      });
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
      {/* Only the static notice is live; the ticking rows would re-announce every second. */}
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
              onClick={() => setConfirming(true)}
              className="rounded border border-border px-2 py-0.5 hover:bg-surface-hover"
            >
              End stalled turn…
            </button>
          )}
          {shown === null ? null : <p className="mt-1">{shown}</p>}
        </div>
      ) : null}
    </div>
  );
}
