/** The `credential` operator operations, joined into the one table in `../operator-declarations`. */
import { declareOperations } from '../operation-names';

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
