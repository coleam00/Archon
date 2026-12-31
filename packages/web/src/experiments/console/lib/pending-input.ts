/**
 * What waits on the operator: the one count every surface shows (`waitingCount`), the install's
 * list (`useInstallAttention`), a project's list as the server selects it (`useProjectAttention`).
 */
import type { RunsAttention } from '../primitives/run';
import * as skill from '../skills';
import { useEntity, type EntityView } from '../store/cache';
import { K } from '../store/keys';
import { inItemFilter } from './item-key';

/** What waits on the operator, by kind. */
type Waiting = Pick<RunsAttention, 'runs' | 'stuck' | 'entries' | 'asks'>;

/**
 * How many things wait on the operator in a list: what both Needs you pages, the project tab's
 * badge, the Overview, the all-projects runs page, a board card's link and the rail show, so all count the same kinds.
 */
export function waitingCount(waiting: Waiting): number {
  return waiting.runs.length + waiting.stuck.length + waiting.entries.length + waiting.asks.length;
}

/** What of `attention` waits on the items `wanted` names; all of it when it names none. */
export function waitingOn<List extends Waiting>(attention: List, wanted: readonly string[]): List {
  const matches = (of: { item?: { key: string } }): boolean => inItemFilter(of, wanted);
  const holds = ({ itemKey }: { itemKey?: string | null }): boolean =>
    matches(itemKey == null ? {} : { item: { key: itemKey } });
  return {
    ...attention,
    runs: attention.runs.filter(holds),
    stuck: attention.stuck.filter(holds),
    entries: attention.entries.filter(matches),
    asks: attention.asks.filter(matches),
  };
}

/**
 * The install's attention list. The rail reads it on every page, so another reader costs no
 * request of its own.
 */
export function useInstallAttention(): EntityView<RunsAttention> {
  return useEntity<RunsAttention>(K.attention, () => skill.listRunsNeedingAttention());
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
