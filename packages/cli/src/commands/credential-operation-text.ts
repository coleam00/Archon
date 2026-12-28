/**
 * How the credential operations (`archon credential use|list`) read as CLI text. The commands
 * are the operator table's (`./operator-operations`).
 */
import type { credentialOperationEntries } from '@archon/core/operations/credential-operations';
import type { OperationText } from './operator-operations';

type CredentialEntries = typeof credentialOperationEntries;

function scopeOf(projectKey: string | null, projectName: string | null): string {
  if (projectKey === null) return 'the install';
  return `project ${projectName ?? projectKey}`;
}

/** What each credential operation prints. */
export const CREDENTIAL_OPERATION_TEXT: {
  [Name in keyof CredentialEntries]: OperationText<CredentialEntries[Name]>;
} = {
  credentialUse: {
    text: async (result, store) => {
      const project =
        result.projectKey === null ? null : await store.getProjectByKey(result.projectKey);
      const scope = scopeOf(result.projectKey, project?.name ?? null);
      const was = result.previous === null ? '' : ` (was '${result.previous}')`;
      if (result.default === null) {
        return result.previous === null
          ? `${scope} had no default ${result.vendor} credential; nothing changed.`
          : `Cleared the default ${result.vendor} credential of ${scope}${was}.`;
      }
      return `${scope} now spends the ${result.vendor} credential '${result.default.name}'${was}. Runs, resumes and chats started from now on use it.`;
    },
  },
  credentialList: {
    text: async ({ credentials, defaults }) =>
      [
        ...(credentials.length === 0
          ? ['No AI credential is stored. Add one with: archon ai key set <vendor> --name <name>']
          : credentials.map(entry => `${entry.vendor}/${entry.name} (${entry.kind})`)),
        ...(defaults.length === 0
          ? ['No default is set: a vendor with stored credentials refuses until one is chosen.']
          : defaults.map(
              entry =>
                `Default for ${entry.vendor} on ${scopeOf(entry.projectKey, entry.projectName)}: ${entry.name}${entry.missing ? ' (removed: its runs refuse)' : ''}`
            )),
      ].join('\n'),
  },
};
