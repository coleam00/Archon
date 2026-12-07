/**
 * What waits on the operator: the one count every surface shows (`waitingCount`), a project's
 * list as the server selects it (`useProjectAttention`), and what the all-projects runs page
 * pins above its feed (`usePendingInput`).
 */
import { useEffect, useMemo, useState } from 'react';
import { useItemAsks, type ItemAsks } from '../components/ItemAsksSection';
import type { OwnerLostHolder, Run, RunsAttention } from '../primitives/run';
import * as skill from '../skills';
import { useEntity, type EntityView } from '../store/cache';
import { K } from '../store/keys';
import { matchesItemFilter } from './item-key';

function attentionKey(run: Run): string {
  const attention = run.attention;
  return `${run.id}:${attention?.kind === 'awaiting_response' || attention?.kind === 'attention' ? attention.occurrence : ''}`;
}

/** What waits on the operator, by kind. */
type Waiting = Pick<RunsAttention, 'runs' | 'ownerLost' | 'entries' | 'asks'>;

/**
 * How many things wait on the operator in a list: what both Needs you pages, the project tab's
 * badge, the Overview, a board card's link and the rail show, so all count the same kinds.
 */
export function waitingCount(waiting: Waiting): number {
  return (
    waiting.runs.length + waiting.ownerLost.length + waiting.entries.length + waiting.asks.length
  );
}

/** What of `attention` waits on the items `wanted` names; all of it when it names none. */
export function waitingOn<List extends Waiting>(attention: List, wanted: readonly string[]): List {
  if (wanted.length === 0) return attention;
  const matches = (of: { item?: { key: string } }): boolean =>
    wanted.some(value => matchesItemFilter(of, value));
  const holds = ({ itemKey }: { itemKey?: string | null }): boolean =>
    itemKey != null && matches({ item: { key: itemKey } });
  return {
    ...attention,
    runs: attention.runs.filter(holds),
    ownerLost: attention.ownerLost.filter(holds),
    entries: attention.entries.filter(matches),
    asks: attention.asks.filter(matches),
  };
}

/**
 * A project's attention list, selected by the server with the rule `archon workflow attention
 * --project` uses, so the console never decides a second time which items are the project's.
 */
export function useProjectAttention(projectId: string): EntityView<RunsAttention> {
  return useEntity<RunsAttention>(K.projectAttention(projectId), () =>
    skill.listRunsNeedingAttention(projectId)
  );
}

export interface PendingInput {
  degraded: skill.RunsAttention['degraded'];
  /** Pending-input runs the banner shows: the ones not dismissed. */
  visible: Run[];
  /** Runs holding their item while their owner is gone. */
  ownerLost: OwnerLostHolder[];
  promotedRunIds: ReadonlySet<string>;
  error: Error | undefined;
  dismiss: (runId: string) => void;
  itemAsks: ItemAsks;
}

/** Runs waiting on the user, for the pending-input banner, minus the ones dismissed this session. */
export function usePendingInput(): PendingInput {
  // Pending-input runs the user has dismissed from the banner this session.
  // Not persisted — the run is still paused, so it re-surfaces on reload.
  const [dismissed, setDismissed] = useState<ReadonlySet<string>>(() => new Set());
  const { data: attentionRuns, error } = useEntity<skill.RunsAttention>(
    K.runsAttention,
    skill.listRunsNeedingAttention
  );
  const pendingRuns = useMemo(() => attentionRuns?.runs ?? [], [attentionRuns]);

  // Drop dismissed ids that are no longer pending so a run that pauses again
  // (a later approval node, or a repeating interactive loop gate) re-surfaces
  // instead of staying suppressed for the rest of the session.
  useEffect(() => {
    setDismissed(prev => {
      if (prev.size === 0) return prev;
      const pendingIds = new Set(pendingRuns.map(r => attentionKey(r)));
      let changed = false;
      const next = new Set<string>();
      for (const id of prev) {
        if (pendingIds.has(id)) next.add(id);
        else changed = true;
      }
      return changed ? next : prev;
    });
  }, [pendingRuns]);

  const visible = useMemo(
    () => pendingRuns.filter(r => !dismissed.has(attentionKey(r))),
    [pendingRuns, dismissed]
  );
  const promotedRunIds = useMemo(() => new Set(visible.map(r => r.id)), [visible]);
  const dismiss = (runId: string): void => {
    setDismissed(prev => {
      const next = new Set(prev);
      const run = pendingRuns.find(run => run.id === runId);
      if (run !== undefined) next.add(attentionKey(run));
      return next;
    });
  };
  const itemAsks = useItemAsks(attentionRuns);
  return {
    visible,
    ownerLost: attentionRuns?.ownerLost ?? [],
    promotedRunIds,
    degraded: attentionRuns?.degraded ?? [],
    error,
    dismiss,
    itemAsks,
  };
}
