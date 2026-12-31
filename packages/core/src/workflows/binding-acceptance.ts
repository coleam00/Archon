/**
 * The rules a binding must pass before it can start, asked by `trigger check`, a fire, source
 * admission and preparation, so a check and a start never disagree. Each refusal carries its
 * own remedy.
 */
import { existsSync } from 'node:fs';
import type { ResourceStartBindingIntent } from '@archon/workflows/schemas/resource-start';
import type { IWorkflowHostStore } from './host-store';
import { type OnBindingFile, runAsUserFix } from './trigger-files';

/** What a check found wrong with one binding. */
export interface BindingCheck {
  problems: string[];
  /** Set when a problem has a remedy of its own: it replaces the fix the lister would give. */
  fix?: string;
}

/** Why no new start of a binding is accepted, and what repairs it. */
export interface BindingRefusal {
  problem: string;
  fix: string;
}

/** Whether this install knows a user id. */
export type IsKnownUser = (id: string) => Promise<boolean>;

/** The one meaning of a known user: the store holds a row for the id. It creates none. */
export function knownUserIn(users: Pick<IWorkflowHostStore['users'], 'getUserById'>): IsKnownUser {
  return async id => (await users.getUserById(id)) !== null;
}

/**
 * Why this install refuses every new start of a binding, or null when it does not. The remedy is
 * for `file`, which every check passes; a start may know only the binding.
 */
export async function bindingRefusal(
  { runAsUserId }: Pick<ResourceStartBindingIntent, 'runAsUserId'>,
  isKnownUser: IsKnownUser,
  file?: Pick<OnBindingFile, 'file' | 'pack'>
): Promise<BindingRefusal | null> {
  if (await isKnownUser(runAsUserId)) return null;
  return {
    problem: `the binding names unknown run-as user '${runAsUserId}', so this install refuses every new start of it`,
    fix: runAsUserFix(file),
  };
}

/** What admission asks of the install before it records a delivery. */
export interface DeliveryChecks {
  isKnownUser: IsKnownUser;
  hasDeliveryReceipt: (sourceInstanceId: string, deliveryId: string) => Promise<boolean>;
}

/**
 * Whether a delivery is already recorded and, for a new one, why its first refused binding is
 * refused. A redelivery keeps the binding snapshot of its first acceptance, so today's users
 * must not turn a recorded delivery into a failure; the store answers replay or conflict for
 * it. This lookup is the only run-as gate before persistence. It holds because receipts are
 * never deleted: retention would let a vanished receipt pass here as an unvalidated first
 * acceptance.
 */
export async function judgeDelivery(
  { sourceInstanceId, deliveryId }: { sourceInstanceId: string; deliveryId: string | null },
  bindings: readonly Pick<ResourceStartBindingIntent, 'runAsUserId'>[],
  checks: DeliveryChecks
): Promise<{ recorded: boolean; refusal: BindingRefusal | null }> {
  if (deliveryId !== null && (await checks.hasDeliveryReceipt(sourceInstanceId, deliveryId)))
    return { recorded: true, refusal: null };
  for (const binding of bindings) {
    const refusal = await bindingRefusal(binding, checks.isKnownUser);
    if (refusal !== null) return { recorded: false, refusal };
  }
  return { recorded: false, refusal: null };
}

/** A refusal as the one message a start throws; without a last period, which reports add. */
export function refusalText({ problem, fix }: BindingRefusal): string {
  return `${problem}. Fix: ${fix}`;
}

/**
 * The check of a binding whose `launch.cwd` is gone, or null when it is there. No definitions
 * can be read for such a binding, so this also says when its run-as user is refused.
 */
export async function missingCheckout(
  file: Pick<OnBindingFile, 'file' | 'pack' | 'binding'>,
  isKnownUser: IsKnownUser
): Promise<BindingCheck | null> {
  const { cwd } = file.binding.launch;
  if (existsSync(cwd)) return null;
  const missing = `binding.launch.cwd '${cwd}' does not exist, so this binding never starts; fix the path or remove the file`;
  const refusal = await bindingRefusal(file.binding, isKnownUser, file);
  return refusal === null
    ? { problems: [missing] }
    : { problems: [refusal.problem, missing], fix: refusal.fix };
}
