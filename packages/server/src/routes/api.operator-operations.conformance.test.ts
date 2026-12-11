// @archon-test-isolated
/** The operator operations over HTTP, read back from the status and body as a client would. */
import { expect, test } from 'bun:test';
import {
  runOperatorConformance,
  type ConformanceHost,
} from '@archon/core/operations/operation.conformance';
import { operatorOperations } from '@archon/core/operations/operator-operations';
import { DEFAULT_WEB_AUTH_HEADER } from '../auth/config';
import { httpSurface, operationApp } from '../test-support/operation-surface';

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

/**
 * The caller of an HTTP request is who its identity names, resolved by the route, never the
 * operator: a cancel by someone who neither started the run nor is an admin is refused by the
 * engine's own check, and the one who started it may cancel it.
 */
function callerOnTheRequest(host: ConformanceHost): void {
  test('a cancel names its caller on the request: a non-owner is refused 403 not_permitted, the starter is not', async () => {
    const { findOrCreateUserByPlatformIdentity } = await import('@archon/core/db/users');
    const starter = await findOrCreateUserByPlatformIdentity('web', 'starter', 'starter');
    const run = await host.store.createWorkflowRun({
      workflow_name: 'build',
      user_message: '',
      codebase_id: host.codebaseId,
      origin: { userId: starter.id },
    });
    const app = operationApp(operatorOperations, host.deps);
    const cancelAs = (caller: string) =>
      app.request('/api/workflows/runs/cancel', {
        method: 'POST',
        headers: { 'content-type': 'application/json', [DEFAULT_WEB_AUTH_HEADER]: caller },
        body: JSON.stringify({ run: run.id }),
      });

    const refused = await cancelAs('someone-else');
    expect(refused.status).toBe(403);
    expect(await refused.json()).toMatchObject({ refusal: { code: 'not_permitted' } });
    expect((await host.store.getWorkflowRun(run.id))?.status).toBe('pending');

    const cancelled = await cancelAs('starter');
    expect(cancelled.status).toBe(200);
    expect((await host.store.getWorkflowRun(run.id))?.status).toBe('cancelled');
  });
}

runOperatorConformance(
  'HTTP',
  ({ deps }) => httpSurface(operatorOperations, deps, REFUSAL_STATUS),
  [callerOnTheRequest]
);
