/**
 * Retiring worktree records whose own directory is missing on disk ("ghosts").
 */
import { tellOperator } from '@archon/paths/operator-warning';
import type { IsolationEnvironmentRow } from '@archon/isolation';
import { holderLogFields, retireMissingCheckout } from '@archon/isolation/types';
import { unknownPlatformReason } from '../../platforms/registry';
import * as isolationDb from '../../db/isolation-environments';
import { checkoutExists } from './checkout-presence';
import { getLog } from './log';

/**
 * Reconcile DB state with filesystem — mark environments as destroyed
 * if their worktree path no longer exists on disk. Returns the ids it retired.
 *
 * Retirement goes through the checkout lease, so an env something holds is left active
 * even with its directory gone: marking it destroyed invalidates a run's resume handle.
 * A failed run holds here too: no outcome is judged here, and the per-item sweeps
 * release its hold once they settle one. The env stays visible in `isolation list` with
 * its missing path, which is the operator's signal to act.
 */
export async function reconcileGhosts(
  envs: readonly IsolationEnvironmentRow[]
): Promise<Set<string>> {
  const reconciled = new Set<string>();
  for (const env of envs) {
    if (env.provider !== 'worktree') continue;
    const reason = unknownPlatformReason(env.created_by_platform);
    if (reason) {
      getLog().warn({ envId: env.id, reason }, 'isolation.cleanup_skipped');
      tellOperator(`Environment ${env.id} is not cleaned up: ${reason}`);
      continue;
    }
    try {
      if (await checkoutExists(env.working_path)) continue;
      const removal = await retireMissingCheckout(isolationDb, env);
      if (removal.kind === 'held') {
        getLog().info(
          { envId: env.id, path: env.working_path, ...holderLogFields(removal.holder) },
          'isolation.ghost_kept_for_holder'
        );
      } else {
        getLog().info({ envId: env.id, path: env.working_path }, 'isolation.ghost_reconciled');
        reconciled.add(env.id);
      }
    } catch (error) {
      const err = error as Error;
      getLog().warn(
        { err, envId: env.id, path: env.working_path },
        'isolation.ghost_reconciliation_failed'
      );
      tellOperator(
        `The missing checkout ${env.working_path} could not be recorded as gone: ${err.message}`
      );
    }
  }
  return reconciled;
}
