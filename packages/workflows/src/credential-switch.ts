/**
 * How attention tells an operator to switch a credential default: the operation
 * (`credentialUse`) and its CLI spelling. The operation's declaration lives in core, which this
 * package cannot import; core checks both names against it at compile time
 * (`operator-declarations/credential.ts`), and its refusals spell the command from here too.
 */

/** The operation that sets a vendor's credential default. */
export const CREDENTIAL_SWITCH_OPERATION = 'credentialUse';

/** The CLI words of `CREDENTIAL_SWITCH_OPERATION`. */
export const CREDENTIAL_SWITCH_CLI_COMMAND = ['credential', 'use'] as const;

/**
 * The CLI command that sets `vendor`'s default in `scope`, so no message quotes a command that
 * drifted from the one the CLI takes. A message any surface may show names the operation and
 * labels this as its CLI spelling.
 */
export function credentialUseCommand(
  vendor: string,
  scope: 'project' | 'install' = 'install'
): string {
  const project = scope === 'project' ? ' --project <id|name|key>' : '';
  return `archon ${CREDENTIAL_SWITCH_CLI_COMMAND.join(' ')} --vendor ${vendor} --name <name>${project}`;
}

/**
 * The line that tells an operator how to move work off a limited `vendor` credential: the
 * operation with its CLI spelling, then `after`, what happens once the default moves.
 */
export function credentialSwitchLine(vendor: string, after: string): string {
  return `${CREDENTIAL_SWITCH_OPERATION} (on the CLI: \`${credentialUseCommand(vendor)}\`) sets another ${vendor} default; ${after}`;
}
