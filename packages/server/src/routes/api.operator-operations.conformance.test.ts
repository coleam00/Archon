// @archon-test-isolated
/**
 * The operator operations over HTTP, served by the server's own registration and read back
 * from the status and body as a client would.
 */
import { OpenAPIHono } from '@hono/zod-openapi';
import { runOperatorConformance } from '@archon/core/operations/operation.conformance';
import { operatorOperations } from '@archon/core/operations/operator-operations';
import { httpSurface } from '../test-support/operation-surface';
import { registerOperatorOperationRoutes } from './api.operator-operations';
import { validationErrorHook } from './openapi-defaults';

/** The status of each refusal, as the API reference publishes it. */
const REFUSAL_STATUS = {
  unknown_ref: 404,
  not_permitted: 403,
  run_deleted: 409,
  item_closed: 409,
  item_moved: 409,
  takes_no_answer: 409,
  not_withdrawable: 409,
  not_labelable: 409,
  already_answered: 409,
  answer_invalid: 400,
  input_invalid: 400,
  store_not_copyable: 409,
  store_absent: 409,
  copy_failed: 409,
  destination_inside_home: 400,
  destination_missing: 404,
};

runOperatorConformance('HTTP', ({ deps }) => {
  const app = new OpenAPIHono({ defaultHook: validationErrorHook });
  registerOperatorOperationRoutes(app, deps);
  return httpSurface(operatorOperations, app, REFUSAL_STATUS);
});
