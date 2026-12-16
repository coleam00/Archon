/** The `credential` operator operations, joined into the one table in `../operator-declarations`. */
import { declareOperations } from '../operation-names';
import type { CREDENTIAL_SWITCH_OPERATION } from '@archon/workflows/attention-queue';

/** Why `--chat-project-id` does not apply to a credential operation. */
const CREDENTIAL_SCOPE = 'a credential default: its scope is its --project.';

export const credentialDeclarations = declareOperations({
  credentialUse: {
    resource: 'credential',
    action: 'use',
    // A default reaches every run in its scope, whoever starts it.
    permission: 'admin',
    cli: {
      input: {
        vendor: {
          kind: 'string',
          required: true,
          value: '<vendor>',
          description: 'The AI vendor, such as anthropic or openai',
        },
        name: {
          kind: 'string',
          value: '<name>',
          description: 'The stored credential the scope spends for the vendor',
        },
        project: {
          kind: 'string',
          value: '<id|name|key>',
          description:
            "The registered project whose default this is; without it, the install's.\nA project's default never falls back to the install's",
        },
        clear: {
          kind: 'boolean',
          description: 'Clear the default instead of setting one',
        },
      },
      noProjectScope: CREDENTIAL_SCOPE,
    },
    http: {
      method: 'post',
      summary: 'Set or clear the credential the install or a project spends for a vendor',
      failure: 'Failed to set the credential default',
    },
  },
  credentialList: {
    resource: 'credential',
    action: 'list',
    permission: 'anyone',
    cli: {
      input: {},
      noProjectScope: CREDENTIAL_SCOPE,
    },
    http: {
      method: 'get',
      summary:
        "The stored AI credentials, never a value, with the install's and each project's defaults",
      failure: 'Failed to read the credentials',
    },
  },
});

// Attention on a usage limit names the operation that switches a default by this constant:
// a rename here fails the build rather than leaving attention naming an operation that is gone.
const switchOperationDeclared: typeof CREDENTIAL_SWITCH_OPERATION extends keyof typeof credentialDeclarations
  ? true
  : never = true;
void switchOperationDeclared;

/**
 * The command that sets `vendor`'s default, from `credentialUse`'s own declaration, so a
 * refusal never quotes a command that drifted from the one the CLI takes. A refusal any surface
 * may show names the operation and labels this as its CLI spelling.
 */
export function credentialUseCommand(vendor: string, scope: 'project' | 'install'): string {
  const { command } = credentialDeclarations.credentialUse.cli;
  const project = scope === 'project' ? ' --project <id|name|key>' : '';
  return `archon ${command.join(' ')} --vendor ${vendor} --name <name>${project}`;
}
