/**
 * The rules a binding must pass before it can start, asked by `trigger check`, a fire, source
 * admission and preparation, so a check and a start never disagree. Each refusal carries its
 * own remedy.
 */
import { existsSync } from 'node:fs';
import type { ResourceStartBindingIntent } from '@archon/workflows/schemas/resource-start';
import type { IWorkflowHostStore } from './host-store';
import type { OnBindingFile, StartFile } from './trigger-files';
import { missingDirectoryFix, runAsUserFix } from './trigger-fixes';

/** Why a start of a binding is refused, and what repairs it. */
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
 * Whether a delivery is already recorded and, for a new one, which of its bindings are refused and
 * why. A redelivery keeps the binding snapshot of its first acceptance, so today's users
 * must not turn a recorded delivery into a failure; the store answers replay or conflict for
 * it. This lookup is the only run-as gate before persistence. It holds because receipts are
 * never deleted: retention would let a vanished receipt pass here as an unvalidated first
 * acceptance.
 */
export async function judgeDelivery<
  Binding extends Pick<ResourceStartBindingIntent, 'runAsUserId'>,
>(
  { sourceInstanceId, deliveryId }: { sourceInstanceId: string; deliveryId: string | null },
  bindings: readonly Binding[],
  checks: DeliveryChecks
): Promise<{ recorded: boolean; refused: { binding: Binding; refusal: BindingRefusal }[] }> {
  if (deliveryId !== null && (await checks.hasDeliveryReceipt(sourceInstanceId, deliveryId)))
    return { recorded: true, refused: [] };
  const refused = [];
  for (const binding of bindings) {
    const refusal = await bindingRefusal(binding, checks.isKnownUser);
    if (refusal !== null) refused.push({ binding, refusal });
  }
  return { recorded: false, refused };
}

/**
 * What a check found wrong with one binding, as `trigger check` prints it: each problem, and,
 * when there is one, each different fix once, in that order, one per line.
 */
export function checkReport(refusals: readonly BindingRefusal[]): {
  problems: string[];
  fix?: string;
} {
  const problems = refusals.map(({ problem }) => problem);
  if (problems.length === 0) return { problems };
  return { problems, fix: [...new Set(refusals.map(({ fix }) => fix))].join('\n') };
}

/** A refusal as the one message a start throws; without a last period, which reports add. */
export function refusalText({ problem, fix }: BindingRefusal): string {
  return `${problem}. Fix: ${fix}`;
}

/**
 * The refusals of a binding whose `launch.cwd` is gone, or null when it is there. No definitions
 * can be read for such a binding, so this also says when its run-as user is refused.
 */
export async function missingCheckout(
  file: StartFile,
  isKnownUser: IsKnownUser
): Promise<BindingRefusal[] | null> {
  const { cwd } = file.binding.launch;
  if (existsSync(cwd)) return null;
  const refusal = await bindingRefusal(file.binding, isKnownUser, file);
  return [
    ...(refusal === null ? [] : [refusal]),
    {
      problem: `binding.launch.cwd '${cwd}' does not exist, so this binding never starts`,
      fix: missingDirectoryFix(file, cwd),
    },
  ];
}
