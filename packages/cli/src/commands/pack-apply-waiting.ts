/**
 * The starts that wait under a rule `archon pack bindings --apply` replaces because the
 * repository was renamed. Such a start runs only while the file that made it is registered
 * (`startFile` in core), so the next drain refuses it. The apply names each one, so that its
 * work is not lost without a word.
 */
import { isRecord } from '@archon/paths/record';
import type { WorkflowStoreReader } from '@archon/workflows/store-reader';
import { type ApplyPlan, ownName, removals } from './pack-apply-plan';

/** A waiting start whose rule the apply replaces. */
export interface WaitingUnderOldRule {
  startId: string | null;
  workflow: string | null;
  /** The key of the item it is on; null when it names none. */
  item: string | null;
  /** The rule file that made it. */
  rule: string;
}

/** A rule with `on`, by what a start it made records, and the name of its file. */
export interface FormerRule {
  hostId: unknown;
  bindingId: unknown;
  rule: string;
}

/** The rules from before a rename that `plan` deletes. */
export function formerRules(plan: ApplyPlan): FormerRule[] {
  return removals(plan).flatMap(file => {
    const { value, former } = file;
    if (former === undefined || !isRecord(value) || value.on === undefined) return [];
    const { hostId, bindingId } = isRecord(value.binding) ? value.binding : {};
    return [{ hostId, bindingId, rule: ownName(file) }];
  });
}

export async function waitingUnder(
  rules: readonly FormerRule[],
  store: Pick<
    WorkflowStoreReader,
    'listHeldStarts' | 'listPreparingStarts' | 'findStart' | 'getStartReceipt'
  >
): Promise<WaitingUnderOldRule[]> {
  const waiting: WaitingUnderOldRule[] = [];
  const ruleOf = (hostId: string | null, bindingId: string | undefined) =>
    rules.find(rule => rule.hostId === hostId && rule.bindingId === bindingId)?.rule;
  const held = await store.listHeldStarts();
  const unprepared = held.filter(start => start.kind === 'trigger');
  for (const start of [...unprepared, ...(await store.listPreparingStarts())]) {
    const { startId, workflow, itemKey: item } = start;
    const rule = ruleOf(start.hostId, start.bindingId);
    if (rule !== undefined) waiting.push({ startId, workflow, item, rule });
  }
  for (const start of held) {
    if (start.kind !== 'queued') continue;
    const { startId, workflow, hostId } = start;
    const origin = await store.findStart(startId);
    const rule = ruleOf(hostId, origin?.bindingId);
    if (origin === null || rule === undefined) continue;
    const item = (await store.getStartReceipt(origin.receiptId))?.itemKey ?? null;
    waiting.push({ startId, workflow, item, rule });
  }
  return waiting;
}
