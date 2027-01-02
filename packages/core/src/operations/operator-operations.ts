/**
 * The operator operations: every operation an operator (a person or their agent) runs on
 * the install, on one table. Each entry is the implementation of its declaration in
 * `./operator-declarations`, which holds its name and its CLI and HTTP address as plain data.
 * The CLI dispatch, the HTTP API and the conformance suite serve every entry from these two,
 * so a new operation joins by declaring it and adding its implementation here: it gets its
 * `archon` command and, unless it declares none, its `/api` route with its OpenAPI, from its
 * own data. Only how its result reads as text on the CLI is written apart, in the CLI's
 * `OPERATOR_TEXT`, which does not compile while an entry has none.
 */
import { attentionOperationEntries } from './attention-operations';
import { attentionClaimOperationEntries } from './attention-claim-operations';
import { eventOperationEntries } from './event-operations';
import { eventWaitOperationEntries } from './event-wait-operations';
import { projectOperationEntries } from './project-operations';
import { projectEnvOperationEntries } from './project-env-operations';
import { capacityOperationEntries } from './capacity-operations';
import { isolationOperationEntries } from './isolation-operations';
import { homeBackupOperationEntries } from './home-backup';
import { homeRestoreOperationEntries } from './home-restore';
import { homeCompactOperationEntries } from './home-compact';
import { databaseOperationEntries } from './database-operations';
import { installHealthOperationEntries } from './install-health-operation';
import { itemConfigOperationEntries } from './item-config-operations';
import { itemOperationEntries } from './item-operations';
import { itemRecordOperationEntries } from './item-record-operations';
import { itemEndOperationEntries } from './item-end-operations';
import { itemGetOperationEntries } from './item-get-operation';
import { itemListOperationEntries } from './item-list-operations';
import { rulingOperationEntries } from './ruling-operations';
import { landingOperationEntries } from './landing-operations';
import { linkOperationEntries } from './link-operations';
import { holdOperationEntries } from './hold-operations';
import { credentialOperationEntries } from './credential-operations';
import { nodeSessionOperationEntries } from './node-session-operations';
import { operatorTokenOperationEntries } from './operator-token-operations';
import { oauthGrantOperationEntries } from './oauth-grant-operations';
import { whoamiOperationEntries } from './whoami-operation';
import type { WorkflowGithubDeps } from '@archon/workflows/run-credential-env';
import type { AnyOperation, TableDeps } from './operation';
import type { OperatorDeclarations, OperatorOperationName } from './operator-declarations';
import type { WorkflowOperations } from './workflow-operations';
import { trackerOperationEntries } from './tracker-operations';
import { startOperationEntries } from './start-operations';
import { triggerOperationEntries } from './trigger-operations';
import { runOperationEntries } from './run-operations';
import { runEndProcessesOperationEntries } from './run-end-processes-operation';
import { runGetOperationEntries } from './run-get-operation';
import { runListEndedOperationEntries } from './run-list-ended-operation';
import { runListLimitWaitsOperationEntries } from './run-list-limit-waits-operation';
import { runListOperationEntries } from './run-list-operation';
import { runCleanupOperationEntries } from './run-cleanup-operations';
import { workflowValidateOperationEntries } from './workflow-validate-operation';

export type { OperatorOperationName } from './operator-declarations';

/**
 * Every declared operation joined to its implementation, and nothing undeclared. An entry
 * carries its declaration's own name and addresses, so the two cannot drift.
 */
function operatorTable<
  const T extends {
    readonly [K in OperatorOperationName]: AnyOperation & OperatorDeclarations[K];
  },
>(table: T & { readonly [K in Exclude<keyof T, OperatorOperationName>]: never }): T {
  return table;
}

export const operatorOperations = operatorTable({
  ...attentionOperationEntries,
  ...attentionClaimOperationEntries,
  ...eventWaitOperationEntries,
  ...projectOperationEntries,
  ...projectEnvOperationEntries,
  ...workflowValidateOperationEntries,
  ...startOperationEntries,
  ...triggerOperationEntries,
  ...eventOperationEntries,
  ...runOperationEntries,
  ...runEndProcessesOperationEntries,
  ...runGetOperationEntries,
  ...runListOperationEntries,
  ...runListEndedOperationEntries,
  ...runListLimitWaitsOperationEntries,
  ...runCleanupOperationEntries,
  ...nodeSessionOperationEntries,
  ...itemConfigOperationEntries,
  ...itemOperationEntries,
  ...itemRecordOperationEntries,
  ...itemEndOperationEntries,
  ...itemGetOperationEntries,
  ...itemListOperationEntries,
  ...rulingOperationEntries,
  ...landingOperationEntries,
  ...linkOperationEntries,
  ...capacityOperationEntries,
  ...trackerOperationEntries,
  ...isolationOperationEntries,
  ...homeBackupOperationEntries,
  ...homeRestoreOperationEntries,
  ...homeCompactOperationEntries,
  ...databaseOperationEntries,
  ...installHealthOperationEntries,
  ...holdOperationEntries,
  ...credentialOperationEntries,
  ...whoamiOperationEntries,
  ...operatorTokenOperationEntries,
  ...oauthGrantOperationEntries,
});
export type OperatorOperations = typeof operatorOperations;
/**
 * What a host hands the table and chat: what the table's operations read, all together, and
 * two things chat reads that are no operation of their own. `/reset` abandons a conversation's
 * runs, and a turn resolves its GitHub access with `turnGithub`, as the host's runs do.
 */
export type OperatorDeps = TableDeps<OperatorOperations> & {
  operations: Pick<WorkflowOperations, 'abandonResumableRunsForConversation'>;
  turnGithub: WorkflowGithubDeps;
};
