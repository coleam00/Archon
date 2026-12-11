// @archon-test-isolated
/** The operator operations over HTTP, read back from the status and body as a client would. */
import { runOperatorConformance } from '@archon/core/operations/operation.conformance';
import { operatorOperations } from '@archon/core/operations/operator-operations';
import { httpSurface } from '../test-support/operation-surface';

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
  unknown_run: 404,
  unknown_project: 404,
  unknown_item: 404,
  project_ambiguous: 400,
  item_unreadable: 409,
  no_run: 409,
  several_runs: 409,
  not_running: 409,
  starting: 409,
  no_owner_answered: 409,
  not_stopped: 409,
  some_refused: 409,
};

runOperatorConformance('HTTP', ({ deps }) => httpSurface(operatorOperations, deps, REFUSAL_STATUS));
