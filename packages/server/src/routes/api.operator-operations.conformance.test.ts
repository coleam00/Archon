// @archon-test-isolated
/** The operator operations over HTTP, read back from the status and body as a client would. */
import { runOperatorConformance } from '@archon/core/operations/operation.conformance';
import { operatorOperations } from '@archon/core/operations/operator-operations';
import { httpSurface } from '../test-support/operation-surface';

/** The status of each attention refusal, as the API reference publishes it. */
const ATTENTION_STATUS = {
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
};

/** The status of each hold refusal, as the API reference publishes it. */
const HOLD_STATUS = {
  unknown_project: 404,
  project_ambiguous: 400,
  not_permitted: 403,
  allowed: 409,
  held: 409,
  not_held: 409,
  nothing_to_lift: 409,
  input_invalid: 400,
};

runOperatorConformance('HTTP', ({ deps }) =>
  httpSurface(operatorOperations, deps, { ...ATTENTION_STATUS, ...HOLD_STATUS })
);
