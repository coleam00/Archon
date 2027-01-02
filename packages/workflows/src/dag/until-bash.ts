import type { ExecutionContext } from '@archon/provider-contract';
import { formatSubprocessFailure } from '../executor-shared';
import type { LoopNode } from '../schemas';
import { hostSpawnFailure, isSubprocessTimeout, type RawSubprocessRejection } from '../subprocess';
import { getLog } from './log';

/** What one `until_bash` check decided. A cancelled run stops the loop through its caller. */
export type UntilBashOutcome =
  | { kind: 'completed' }
  /** The check exited with a number other than 0; `rejection` holds that exit and its output. */
  | { kind: 'not_completed'; rejection: RawSubprocessRejection & { code: number } }
  | { kind: 'cancelled'; message: string };

/**
 * Decide what one `until_bash` check says, in a run and in a dry run: exit 0 completes the
 * iteration, any other exit code keeps looping. An unreachable bash binary, a killed or
 * timed-out check and a fault without an exit code (such as a substitution error) throw out
 * of the node instead of looping again.
 */
export async function settleUntilBash(
  check: {
    node: LoopNode;
    iteration: number;
    bashPath: string;
    execContext: ExecutionContext;
  },
  /** Prepares and runs the check. */
  run: () => Promise<unknown>
): Promise<UntilBashOutcome> {
  const { node, iteration, bashPath, execContext } = check;
  try {
    await run();
    return { kind: 'completed' };
  } catch (e) {
    const err = e as RawSubprocessRejection;
    if (err.cancelled) return { kind: 'cancelled', message: err.message };
    const logContext = { err, nodeId: node.id, iteration };
    const label = `Loop node '${node.id}' until_bash`;
    if (hostSpawnFailure(execContext, err) !== undefined) {
      getLog().error(logContext, 'loop.until_bash_failed');
      throw new Error(
        `${label} failed: ` +
          `cannot execute bash at '${bashPath}' (${err.code}). Set ARCHON_BASH_PATH if Git ` +
          'Bash is installed elsewhere.'
      );
    }
    const { code } = err;
    if (typeof code !== 'number') {
      getLog().error(logContext, 'loop.until_bash_unexpected_error');
      throw checkFailure(err, label, execContext.kind === 'host' ? bashPath : undefined);
    }
    return { kind: 'not_completed', rejection: Object.assign(err, { code }) };
  }
}

/** A killed check's own message quotes Archon's bash wrapper, so name the signal and output instead. */
function checkFailure(err: RawSubprocessRejection, label: string, command?: string): Error {
  if (!err.commandFailed || isSubprocessTimeout(err)) return err;
  return new Error(formatSubprocessFailure(err, label, command).userMessage);
}
