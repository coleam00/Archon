/**
 * Commands that must leave ARCHON_HOME exactly as they found it: `home status` inspects the
 * home, so the invocation writes neither the usage-telemetry marker nor the compiled
 * binary's install manifest. Both writers read this one rule.
 */
export function leavesHomeUntouched(
  command: string | undefined,
  subcommand: string | undefined
): boolean {
  return command === 'home' && subcommand === 'status';
}
