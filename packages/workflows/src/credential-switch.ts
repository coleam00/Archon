/**
 * How attention tells an operator to switch a credential default: the operation
 * (`credentialUse`) and its CLI spelling. The operation's declaration lives in core, which this
 * package cannot import; core checks both names against it at compile time
 * (`operator-declarations/credential.ts`), and its refusals spell the command from here too.
 */
import type { NodeCredential } from './schemas/node-execution';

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
 * operation with its CLI spelling, then `after`, what happens once the default moves. It names
 * the project scope too: a project whose own default is the limited credential stays on it
 * until that default moves.
 */
function credentialSwitchLine(vendor: string, after: string): string {
  return `${CREDENTIAL_SWITCH_OPERATION} (on the CLI: \`${credentialUseCommand(vendor)}\`, or \`${credentialUseCommand(vendor, 'project')}\` for a project's default) sets another ${vendor} default; ${after}`;
}

/**
 * The line that comes first when the limit ran out on the provider's own `vendor` login: a
 * default can only name a stored credential, so one with usage left is stored before the
 * switch. The `ai` commands are the CLI's own; a subscription login needs a vendor that
 * offers one, and the CLI says which do when it refuses.
 */
function storeCredentialLine(vendor: string): string {
  return `it ran out on the provider's own ${vendor} login, which ${CREDENTIAL_SWITCH_OPERATION} cannot choose: first store a ${vendor} credential with usage left (on the CLI: \`echo "$KEY" | archon ai key set ${vendor} --name <name>\` for an API key, or \`archon ai login ${vendor} --name <name>\` for a subscription)`;
}

/**
 * The credential lines a usage limit shows: the one place that decides them, so every view of
 * a limited run or start says the same. None when the failure recorded no credential: a switch
 * then releases nothing (`spendsLimitedCredential` treats an unknown credential as still held),
 * so offering one would invent a way out. The store line comes first on the provider's own
 * login; then the switch, with `after` saying what follows it.
 */
export function limitCredentialLines(
  credential: NodeCredential | undefined,
  after: string
): string[] {
  if (credential === undefined) return [];
  const switchLine = credentialSwitchLine(credential.vendor, after);
  return credential.source === 'native'
    ? [storeCredentialLine(credential.vendor), switchLine]
    : [switchLine];
}
