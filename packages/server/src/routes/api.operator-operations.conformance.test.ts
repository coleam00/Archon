// @archon-test-isolated
/** The operator operations over HTTP, read back from the status and body as a client would. */
import { runOperatorConformance } from '@archon/core/operations/operation.conformance';
import { operatorOperations } from '@archon/core/operations/operator-operations';
import { httpSurface, operatorApp } from '../test-support/operation-surface';

/** The status of each refusal, as the API reference publishes it. */
const REFUSAL_STATUS = {
  unknown_ref: 404,
  not_permitted: 403,
  run_deleted: 409,
  item_closed: 409,
  item_moved: 409,
  takes_no_answer: 409,
  not_withdrawable: 409,
  already_answered: 409,
  answer_invalid: 400,
  input_invalid: 400,
  unknown_project: 404,
  ambiguous_project: 400,
  base_branch_invalid: 400,
  base_branch_not_found: 400,
  checkouts_held: 409,
  clone_holds_other_checkouts: 409,
  clone_path_unreadable: 409,
  active_containers: 409,
  active_worktrees: 409,
  registration_changed: 409,
  worktree_cleanup_failed: 500,
  workspace_retained: 500,
  store_not_copyable: 409,
  store_absent: 409,
  copy_failed: 409,
  destination_inside_home: 400,
  destination_missing: 404,
  config_refused: 409,
};

// Through the server's own registrar, so an entry it leaves out fails here.
runOperatorConformance(
  'HTTP',
  ({ deps }) => httpSurface(operatorOperations, operatorApp(deps), REFUSAL_STATUS),
  { signsIn: true }
);
