import { parseArgs } from 'util';
import { cliArgOptions } from '../args';

/**
 * Whether this invocation must leave ARCHON_HOME exactly as it found it: `home status`
 * inspects the home, so it writes neither the usage-telemetry marker nor the compiled
 * binary's install manifest, even when its arguments are rejected. Read from the raw
 * arguments, leniently, because the writers run before and after the strict parse.
 */
export function leavesHomeUntouched(args: readonly string[]): boolean {
  const { positionals } = parseArgs({
    args: [...args],
    options: cliArgOptions,
    allowPositionals: true,
    strict: false,
  });
  return positionals[0] === 'home' && positionals[1] === 'status';
}
