/**
 * The one action on a stall: ask the run's owner to end every stalled turn of the run. The run
 * page and the Needs you card both use it. Doing nothing is waiting on.
 */
import { useState, type ReactElement } from 'react';
import type { Run } from '../primitives/run';
import { HttpError, errorDetail } from '../lib/http';
import { isStalled } from '../lib/run-status';
import * as skill from '../skills';
import { invalidate } from '../store/cache';
import { K } from '../store/keys';

type StalledCalls = NonNullable<Run['toolCallAttention']>;

export function EndStalledTurns({
  runId,
  stalled,
  readRun,
}: {
  runId: string;
  /** False once the stall cleared: only the server's account of a request is left to show. */
  stalled: boolean;
  /** The run as it stands when the confirmation opens, with the overdue calls of all its streams. */
  readRun: () => Promise<Run>;
}): ReactElement | null {
  // The calls the confirmation named. A refetch that swaps them goes to the server as a
  // changed confirmation, not as a request for whatever is there now.
  const [confirmed, setConfirmed] = useState<StalledCalls | null>(null);
  const [busy, setBusy] = useState(false);
  const [notice, setNotice] = useState<string | null>(null);

  const refresh = (): void => {
    invalidate('runs');
    invalidate(K.run(runId));
  };
  const attempt = async (action: () => Promise<void>): Promise<void> => {
    setBusy(true);
    setNotice(null);
    try {
      await action();
    } catch (error) {
      setNotice(errorDetail(error));
      // Any server refusal ends this confirmation. Keep the message, refresh the rows,
      // and require a fresh snapshot instead of resubmitting the rejected one.
      if (error instanceof HttpError) {
        setConfirmed(null);
        refresh();
      }
    } finally {
      setBusy(false);
    }
  };
  const open = async (): Promise<void> => {
    const run = await readRun();
    if (isStalled(run)) {
      setConfirmed(run.toolCallAttention ?? []);
      return;
    }
    setNotice(
      run.status === 'running' && run.ownerObservation === 'unreachable'
        ? "The run's owner is gone, so no process can end the turn. Nothing was sent."
        : 'The stall cleared. There is no turn to end.'
    );
    refresh();
  };
  const request = async (calls: StalledCalls): Promise<void> => {
    setNotice(
      await skill.endTurnRequest(
        runId,
        calls.map(({ streamId, toolCallId, raisedAt }) => ({ streamId, toolCallId, raisedAt }))
      )
    );
    setConfirmed(null);
    refresh();
  };

  // Announced on its own: the result is not beside the rows once they clear.
  const shown = notice === null ? null : <p role="status">{notice}</p>;
  if (!stalled) return shown;
  return (
    <div className="mt-1 flex flex-col items-start gap-1 text-xs">
      {confirmed === null ? (
        <button
          type="button"
          disabled={busy}
          onClick={() => void attempt(open)}
          className="rounded border border-border px-2 py-0.5 text-text-primary hover:bg-surface-hover disabled:opacity-50"
        >
          End the run&apos;s stalled turns…
        </button>
      ) : (
        <div className="flex flex-wrap items-center gap-2 text-warning">
          <span>
            Record a request to end all stalled turns of this run (
            {[...new Set(confirmed.map(call => call.nodeId))].join(', ')}) and their commands? The
            run itself keeps running.
          </span>
          <button
            type="button"
            disabled={busy}
            onClick={() => void attempt(() => request(confirmed))}
            className="rounded border border-warning/50 px-2 py-0.5 font-semibold hover:bg-warning/10 disabled:opacity-50"
          >
            Record end-turn request
          </button>
          <button
            type="button"
            disabled={busy}
            onClick={() => {
              setConfirmed(null);
            }}
            className="rounded border border-border px-2 py-0.5 hover:bg-surface-hover disabled:opacity-50"
          >
            Keep waiting
          </button>
        </div>
      )}
      {shown}
    </div>
  );
}
