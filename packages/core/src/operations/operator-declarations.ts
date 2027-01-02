/**
 * What each operator operation is, as plain data: its resource and action, who may use it,
 * its CLI address (with the help of its input flags) and its HTTP method and text. Its name,
 * route, OpenAPI type names and default CLI command are derived from the resource and action
 * (`declareOperations`), and a declaration that states one does not compile. The operator
 * table (`./operator-operations`) joins every declaration here to its implementation, and the
 * type of that join checks the declaration against the implementation's input, so the two
 * cannot drift.
 *
 * The declarations live one file per resource under `./operator-declarations/` and are joined
 * here, in the order the CLI help and the OpenAPI document list them. A new resource gets its
 * own file and one argument here.
 *
 * The CLI reads this module at startup, to parse, route and print help, before it knows
 * whether any operation is selected; the implementations load only when one is. So this
 * module, its family files and `./operation-names` import nothing at runtime:
 * `check:cli-import-boundary` allows them on the CLI's startup graph and proves they stay
 * alone there.
 */
import { joinDeclarations } from './operation-names';
import { attentionDeclarations } from './operator-declarations/attention';
import { backupDeclarations } from './operator-declarations/backup';
import { capacityDeclarations } from './operator-declarations/capacity';
import { databaseDeclarations } from './operator-declarations/database';
import { credentialDeclarations } from './operator-declarations/credential';
import { eventDeclarations } from './operator-declarations/event';
import { holdDeclarations } from './operator-declarations/hold';
import { installDeclarations } from './operator-declarations/install';
import { isolationDeclarations } from './operator-declarations/isolation';
import { itemDeclarations } from './operator-declarations/item';
import { landingDeclarations } from './operator-declarations/landing';
import { linkDeclarations } from './operator-declarations/link';
import { oauthGrantDeclarations } from './operator-declarations/oauth-grant';
import { nodeSessionDeclarations } from './operator-declarations/node-session';
import { operatorIdentityDeclarations } from './operator-declarations/operator';
import { operatorTokenDeclarations } from './operator-declarations/operator-token';
import { projectDeclarations } from './operator-declarations/project';
import { projectEnvDeclarations } from './operator-declarations/project-env';
import { rulingDeclarations } from './operator-declarations/ruling';
import { runDeclarations } from './operator-declarations/run';
import { startDeclarations } from './operator-declarations/start';
import { trackerDeclarations } from './operator-declarations/tracker';
import { triggerDeclarations } from './operator-declarations/trigger';
import { waitDeclarations } from './operator-declarations/wait';
import { workflowDeclarations } from './operator-declarations/workflow';

export const operatorDeclarations = joinDeclarations(
  attentionDeclarations,
  waitDeclarations,
  projectDeclarations,
  projectEnvDeclarations,
  workflowDeclarations,
  isolationDeclarations,
  startDeclarations,
  triggerDeclarations,
  eventDeclarations,
  runDeclarations,
  nodeSessionDeclarations,
  itemDeclarations,
  rulingDeclarations,
  landingDeclarations,
  linkDeclarations,
  capacityDeclarations,
  trackerDeclarations,
  backupDeclarations,
  databaseDeclarations,
  installDeclarations,
  holdDeclarations,
  credentialDeclarations,
  operatorIdentityDeclarations,
  operatorTokenDeclarations,
  oauthGrantDeclarations
);

export type OperatorDeclarations = typeof operatorDeclarations;
export type OperatorOperationName = keyof OperatorDeclarations;
