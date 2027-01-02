// @archon-test-isolated
/** The operator operations over HTTP, read back from the status and body as a client would. */
import { beforeAll, describe, expect, spyOn, test } from 'bun:test';
import { mkdir } from 'node:fs/promises';
import { join } from 'node:path';
import { toBranchName } from '@archon/git';
import { setPlatformPolicies } from '@archon/core/platforms/registry';
import {
  CONFORMANCE_OPERATOR,
  runOperatorConformance,
  type ConformanceHost,
  type OperationSurface,
} from '@archon/core/operations/operation.conformance';
import {
  operatorOperations,
  type OperatorOperationName,
} from '@archon/core/operations/operator-operations';
import { UserLookupFailedError } from '@archon/core/operations/run-authorization';
import { CancelRefusedError } from '@archon/core/operations/workflow-operations';
import { startRunLiveOwner } from '@archon/core/services/run-live-owner';
import { operatorPause } from '@archon/workflows/schemas/operator-pause';
import { httpSurface, operatorApp } from '../test-support/operation-surface';
import { asProxyUser } from '../test-support/proxy-identity';
import { getLog } from './api-route-kit';
import { errorSchema } from './schemas/common.schemas';

/** The status of each refusal, as the API reference publishes it. */
const REFUSAL_STATUS = {
  unknown_ref: 404,
  not_permitted: 403,
  run_deleted: 409,
  item_closed: 409,
  item_moved: 409,
  takes_no_answer: 409,
  not_withdrawable: 409,
  unknown_start: 404,
  not_queued: 409,
  stops_item: 409,
  preparing: 409,
  owner_changed: 409,
  not_event_wait: 400,
  not_labelable: 409,
  already_answered: 409,
  claim_held: 409,
  answer_invalid: 400,
  input_invalid: 400,
  cursor_invalid: 400,
  not_refused: 409,
  binding_required: 400,
  no_message_fault: 400,
  not_retryable: 409,
  refused_again: 409,
  start_unreadable: 409,
  start_not_prepared: 409,
  not_grantable: 409,
  unknown_run: 404,
  unknown_scope: 404,
  unknown_project: 404,
  unknown_item: 404,
  no_item: 404,
  unknown_ruling: 404,
  unknown_start_point: 400,
  create_failed: 500,
  already_withdrawn: 409,
  self_link: 400,
  unknown_link: 404,
  outside_project: 404,
  already_ended: 409,
  item_active: 409,
  url_unresolved: 400,
  wrong_subject: 400,
  undeclared_input: 400,
  unknown_repository: 404,
  no_order_binding: 409,
  several_order_bindings: 409,
  item_open: 409,
  no_priority: 409,
  shares_place: 409,
  binding_unusable: 409,
  project_ambiguous: 400,
  item_unreadable: 409,
  no_run: 409,
  under_repair: 409,
  several_runs: 409,
  not_running: 409,
  nothing_stalled: 409,
  unreadable_attention: 409,
  stalls_changed: 409,
  step_not_running: 409,
  step_takes_no_messages: 409,
  starting: 409,
  no_owner_answered: 409,
  sub_run: 409,
  owner_unreachable: 409,
  not_stopped: 409,
  not_ended: 409,
  none_listed: 409,
  not_listed: 409,
  unreadable: 409,
  some_refused: 409,
  not_resumable: 409,
  awaiting_answer: 409,
  live_owner: 409,
  already_continuing: 409,
  resource_busy: 409,
  item_held: 409,
  checkout_held: 409,
  run_limit_full: 409,
  run_files_retired: 409,
  checkout_released: 409,
  checkout_missing: 409,
  source_unavailable: 409,
  requirement_unmet: 409,
  not_continuable_here: 409,
  not_terminal: 409,
  pr_head: 409,
  source_unreadable: 409,
  source_missing: 409,
  project_missing: 409,
  no_start_user: 409,
  refused: 409,
  unknown_workflow: 404,
  unknown_checkout: 404,
  missing_inputs: 400,
  continuation_refused: 409,
  not_a_repository: 400,
  path_missing: 400,
  path_held: 409,
  remote_held: 409,
  registration_refused: 400,
  kind_detection_failed: 500,
  name_taken: 409,
  storage_would_move: 409,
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
  store_not_postgresql: 409,
  store_absent: 409,
  copy_failed: 500,
  destination_inside_home: 400,
  destination_missing: 404,
  config_refused: 409,
  config_invalid: 400,
  backup_missing: 404,
  backup_unreadable: 400,
  backup_incomplete: 409,
  server_running: 409,
  waker_may_run: 409,
  install_held: 409,
  runs_live: 409,
  store_in_use: 409,
  allowed: 409,
  held: 409,
  not_held: 409,
  conditional: 409,
  waits_on_itself: 409,
  nothing_to_withdraw: 409,
  store_unreadable: 409,
  unknown_vendor: 404,
  unknown_credential: 404,
  other_store_history: 409,
  retention_off: 409,
  unknown_attempt: 404,
  untracked_project: 404,
  owner_running: 409,
  unknown_branch: 404,
  branch_ambiguous: 409,
  not_a_worktree: 400,
  completion_blocked: 409,
  not_removable: 409,
  removal_incomplete: 500,
  surface_unsupported: 400,
  unknown_token: 404,
  unknown_grant: 404,
};

/**
 * The operations as the web user `name`, identified by the configured proxy header, with the
 * role `role` on their user record: the caller the CLI can never be.
 */
async function asUser(
  host: ConformanceHost,
  name: string,
  role: 'member' | 'admin'
): Promise<Pick<OperationSurface<OperatorOperationName>, 'call'>> {
  const { findOrCreateUserByPlatformIdentity, setUserRole } = await import('@archon/core/db/users');
  const user = await findOrCreateUserByPlatformIdentity('web', name, name);
  await setUserRole(user.id, role);
  const surface = httpSurface(operatorOperations, operatorApp(host.deps), REFUSAL_STATUS);
  return { call: (operation, input) => surface.callAs(name, operation, input) };
}

/**
 * Who may list and clean up worktrees, over HTTP. Each case owns its project and a worktree
 * record whose directory is missing: a sweep that runs retires or releases it, so a record
 * still active after a refusal shows nothing was removed.
 */
function isolationCallers(host: ConformanceHost): void {
  describe('who may list and clean up worktrees', () => {
    beforeAll(() => {
      // The sweeps read each record's platform policy, as a server or CLI registers them.
      setPlatformPolicies([{ id: 'cli', workspaceRetention: 'age-based' }]);
    });

    async function projectWithRecord(name: string, checkout: 'present' | 'gone') {
      const { createCodebase } = await import('@archon/core/db/codebases');
      const { create } = await import('@archon/core/db/isolation-environments');
      const path = join(host.home, 'callers', name);
      if (checkout === 'present') await mkdir(path, { recursive: true });
      const codebaseId = (await createCodebase({ name, default_cwd: path })).id;
      const env = await create({
        codebase_id: codebaseId,
        workflow_type: 'task',
        workflow_id: name,
        working_path: join(host.home, 'callers-worktrees', name),
        branch_name: toBranchName(name),
        created_by_platform: 'cli',
      });
      return { codebaseId, envId: env.id };
    }

    async function statusOf(envId: string) {
      const { getById } = await import('@archon/core/db/isolation-environments');
      return (await getById(envId))?.status;
    }

    test('a member lists worktrees', async () => {
      const { codebaseId, envId } = await projectWithRecord('callers-listed', 'present');
      const member = await asUser(host, 'member-lists', 'member');
      const listed = await member.call('isolationList', {});
      if (!listed.ok) throw new Error(`refused: ${listed.refusal.code}`);
      const { projects } = listed.result as {
        projects: { codebaseId: string; environments: { id: string }[] }[];
      };
      expect(projects.find(project => project.codebaseId === codebaseId)?.environments).toEqual([
        expect.objectContaining({ id: envId }),
      ]);
    });

    test('cleanupStale refuses a member and removes nothing; an admin sweeps', async () => {
      // The checkout is there and the worktree is not: the sweep retires the record.
      const { envId } = await projectWithRecord('callers-stale', 'present');
      const member = await asUser(host, 'member-stale', 'member');
      expect(await member.call('isolationCleanupStale', { days: 1000 })).toMatchObject({
        ok: false,
        refusal: { code: 'not_permitted' },
      });
      expect(await statusOf(envId)).toBe('active');

      const admin = await asUser(host, 'admin-stale', 'admin');
      expect(await admin.call('isolationCleanupStale', { days: 1000 })).toMatchObject({ ok: true });
      expect(await statusOf(envId)).toBe('destroyed');
    });

    test('cleanupMerged refuses a member and removes nothing; an admin sweeps', async () => {
      // The checkout is gone: only a sweep run with releaseGone releases the record.
      const { envId } = await projectWithRecord('callers-merged', 'gone');
      const member = await asUser(host, 'member-merged', 'member');
      expect(await member.call('isolationCleanupMerged', { releaseGone: true })).toMatchObject({
        ok: false,
        refusal: { code: 'not_permitted' },
      });
      expect(await statusOf(envId)).toBe('active');

      const admin = await asUser(host, 'admin-merged', 'admin');
      expect(await admin.call('isolationCleanupMerged', { releaseGone: true })).toMatchObject({
        ok: true,
      });
      expect(await statusOf(envId)).toBe('destroyed');
    });
  });
}

/**
 * The caller of an HTTP request is who its identity names, resolved by the route, never the
 * operator: a cancel, abandon or pause by someone who neither started the run nor is an admin
 * is refused by the engine's own check, and the one who started it may act on it.
 */
function callerOnTheRequest(host: ConformanceHost): void {
  /** A pending run that `owner` started, on `item` when given. */
  async function runOf(owner: string, item?: string): Promise<string> {
    const { findOrCreateUserByPlatformIdentity } = await import('@archon/core/db/users');
    const user = await findOrCreateUserByPlatformIdentity('web', owner, owner);
    const run = await host.store.createWorkflowRun({
      workflow_name: 'build',
      user_message: '',
      codebase_id: host.codebaseId,
      origin: { userId: user.id },
      ...(item === undefined ? {} : { item_key: item }),
    });
    return run.id;
  }
  async function postAs(
    verb: 'cancel' | 'abandon' | 'pause' | 'end-turn',
    caller: string,
    body: object
  ) {
    return asProxyUser(caller, async identity =>
      operatorApp(host.deps).request(`/api/run/${verb}`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', ...identity },
        body: JSON.stringify(body),
      })
    );
  }
  const cancelAs = (caller: string, body: object) => postAs('cancel', caller, body);
  const statusOf = async (runId: string) => (await host.store.getWorkflowRun(runId))?.status;

  test('a cancel names its caller on the request: a non-owner is refused 403 not_permitted, the starter is not', async () => {
    const runId = await runOf('starter');

    const refused = await cancelAs('someone-else', { run: runId });
    expect(refused.status).toBe(403);
    expect(await refused.json()).toMatchObject({ refusal: { code: 'not_permitted' } });
    expect(await statusOf(runId)).toBe('pending');

    const cancelled = await cancelAs('starter', { run: runId });
    expect(cancelled.status).toBe(200);
    expect(await statusOf(runId)).toBe('cancelled');
  });

  for (const verb of ['cancel', 'end-turn'] as const) {
    test(`${verb} reports a caller lookup failure as 503 without changing the run`, async () => {
      const runId = await runOf('starter');
      const users = await import('@archon/core/db/users');
      const lookup = spyOn(users, 'findOrCreateUserByPlatformIdentity');
      lookup.mockRejectedValueOnce(new Error('synthetic lookup unavailable'));
      try {
        const result = await postAs(verb, 'caller-unavailable', { run: runId });
        expect(result.status).toBe(503);
        const body = await result.json();
        expect(body).not.toHaveProperty('refusal');
        expect(await statusOf(runId)).toBe('pending');
      } finally {
        lookup.mockRestore();
      }
    });
  }

  test('cancel reports a role lookup failure as 503 but still refuses an absent role', async () => {
    const runId = await runOf('starter');
    const users = await import('@archon/core/db/users');
    const caller = await users.findOrCreateUserByPlatformIdentity('web', 'caller-role-test');
    const lookup = spyOn(users, 'getUserById');
    const cause = new Error('synthetic role lookup unavailable');
    const logError = spyOn(getLog(), 'error').mockImplementation(() => {});
    try {
      lookup.mockResolvedValueOnce(caller); // The request identifies the caller first.
      lookup.mockRejectedValueOnce(cause);
      const failed = await cancelAs('caller-role-test', { run: runId });
      expect(lookup).toHaveBeenCalledTimes(2);
      expect(logError).toHaveBeenCalledWith(
        { err: cause, operation: 'runCancel' },
        'api.operator_operation_failed'
      );
      expect(failed.status).toBe(503);
      expect(await failed.json()).not.toHaveProperty('refusal');
      lookup.mockResolvedValueOnce(caller).mockResolvedValueOnce(null);
      const refused = await cancelAs('caller-role-test', { run: runId });
      expect(refused.status).toBe(403);
      expect(await refused.json()).toMatchObject({ refusal: { code: 'not_permitted' } });
      expect(await statusOf(runId)).toBe('pending');
    } finally {
      logError.mockRestore();
      lookup.mockRestore();
    }
  });

  test("a cancel by item acts for the request's caller: a non-owner is refused, the starter is not", async () => {
    const item = { project: 'conformance', item: 'caller-item' };
    const runId = await runOf('starter', item.item);

    const refused = await cancelAs('someone-else', item);
    expect(refused.status).toBe(403);
    expect(await refused.json()).toMatchObject({ refusal: { code: 'not_permitted' } });
    expect(await statusOf(runId)).toBe('pending');

    const cancelled = await cancelAs('starter', item);
    expect(cancelled.status).toBe(200);
    expect(await statusOf(runId)).toBe('cancelled');
  });

  test('an abandon names its caller on the request: a non-owner is refused 403 not_permitted, the starter is not', async () => {
    const runId = await runOf('starter');

    const refused = await postAs('abandon', 'someone-else', { run: runId });
    expect(refused.status).toBe(403);
    expect(await refused.json()).toMatchObject({ refusal: { code: 'not_permitted' } });
    expect(await statusOf(runId)).toBe('pending');

    const abandoned = await postAs('abandon', 'starter', { run: runId });
    expect(abandoned.status).toBe(200);
    expect(await statusOf(runId)).toBe('cancelled');
  });

  test("a cancel of each of an item's runs cancels the caller's and refuses another user's as not_permitted", async () => {
    const item = 'caller-shared-item';
    const theirs = await runOf('another-user', item);
    const mine = await runOf('starter', item);

    const response = await cancelAs('starter', { project: 'conformance', item, all: true });
    expect(response.status).toBe(409);
    expect(await response.json()).toMatchObject({
      refusal: {
        code: 'some_refused',
        cancelled: [{ runId: mine }],
        refused: [{ runId: theirs, refusal: { code: 'not_permitted' } }],
      },
    });
    expect(await statusOf(mine)).toBe('cancelled');
    expect(await statusOf(theirs)).toBe('pending');
  });

  test('an item-wide cancel reports progress when a later caller role lookup fails', async () => {
    const item = 'caller-role-batch';
    const owner = 'batch-starter';
    const runIds = [await runOf(owner, item), await runOf(owner, item), await runOf(owner, item)];
    const users = await import('@archon/core/db/users');
    const user = await users.findOrCreateUserByPlatformIdentity('web', owner);
    const cause = new Error('synthetic role lookup interruption');
    const lookup = spyOn(users, 'getUserById')
      .mockResolvedValueOnce(user)
      .mockResolvedValueOnce(user)
      .mockRejectedValueOnce(cause);
    try {
      const result = await cancelAs(owner, { project: 'conformance', item, all: true });
      expect(result.status).toBe(503);
      expect(lookup).toHaveBeenCalledTimes(3);
      const statuses = await Promise.all(runIds.map(statusOf));
      expect(statuses.filter(status => status === 'cancelled')).toHaveLength(1);
      expect(statuses.filter(status => status === 'pending')).toHaveLength(2);
      const body = (await result.json()) as {
        outcomes?: { runId: string; outcome: string; result?: unknown }[];
      };
      expect(body).not.toHaveProperty('refusal');
      const { error } = errorSchema.parse(body);
      expect(error).toContain('already applied');
      expect(error).toContain(runIds[statuses.indexOf('cancelled')]);
      for (const [index, id] of runIds.entries()) {
        if (statuses[index] === 'pending') expect(error).not.toContain(id);
      }
      expect(error).not.toContain(cause.message);
      const outcomes = body.outcomes as { runId: string; outcome: string; result?: unknown }[];
      expect(outcomes.map(outcome => outcome.runId)).toEqual(runIds);
      for (const [index, runId] of runIds.entries()) {
        if (statuses[index] === 'cancelled') {
          expect(outcomes[index]).toEqual({
            runId,
            outcome: 'applied',
            result: expect.objectContaining({ runId, stop: 'pending' }),
          });
        } else {
          expect(outcomes[index]).toEqual({ runId, outcome: 'not_attempted' });
        }
      }
    } finally {
      lookup.mockRestore();
    }
  });

  test('an item-wide cancel retains an earlier refusal message when a later lookup fails', async () => {
    const item = 'caller-role-batch-refusal';
    const owner = 'batch-refusal-starter';
    const runIds = [await runOf(owner, item), await runOf(owner, item), await runOf(owner, item)];
    const detail = 'synthetic container diagnostic';
    const cancel = spyOn(host.deps.operations, 'cancelWorkflow')
      .mockRejectedValueOnce(new CancelRefusedError('not_stopped', detail, 'abandon'))
      .mockRejectedValueOnce(
        new UserLookupFailedError(new Error('synthetic role lookup interruption'))
      );
    try {
      const result = await cancelAs(owner, { project: 'conformance', item, all: true });
      expect(result.status).toBe(503);
      expect(cancel).toHaveBeenCalledTimes(2);
      const body = (await result.json()) as { outcomes?: unknown[] };
      const { error } = errorSchema.parse(body);
      expect(error).toContain(
        `Run ${cancel.mock.calls[0][0]} was refused (not_stopped): ${detail}`
      );
      expect(error).not.toContain('nothing was started');
      const refusedRun = cancel.mock.calls[0][0];
      expect(body.outcomes as unknown[]).toEqual(
        runIds.map(runId =>
          runId === refusedRun
            ? {
                runId,
                outcome: 'refused',
                refusal: {
                  code: 'not_stopped',
                  message: detail,
                  runId,
                  next: 'abandon',
                },
              }
            : { runId, outcome: 'not_attempted' }
        )
      );
      expect(await Promise.all(runIds.map(statusOf))).toEqual(['pending', 'pending', 'pending']);
    } finally {
      cancel.mockRestore();
    }
  });

  test('a pause names its caller on the request: a non-owner is refused 403 not_permitted, the starter is not', async () => {
    const runId = await runOf('starter');
    await host.store.claimPendingWorkflowRun(runId);
    const owner = await startRunLiveOwner(runId);
    const pauseAs = (caller: string) => postAs('pause', caller, { run: runId });
    const pauseOf = async () => {
      const run = await host.store.getWorkflowRun(runId);
      return run === null ? null : operatorPause(run);
    };
    try {
      const refused = await pauseAs('someone-else');
      expect(refused.status).toBe(403);
      expect(await refused.json()).toMatchObject({ refusal: { code: 'not_permitted' } });
      expect(await pauseOf()).toBeNull();

      const requested = await pauseAs('starter');
      expect(requested.status).toBe(200);
      expect((await pauseOf())?.state).toBe('requested');
    } finally {
      await owner.close();
    }
  });
}

/**
 * An operator token names its caller over HTTP, through the server's gate: an item ended with a
 * token records the token's name, and a revoked token is refused on its next request before
 * anything is written.
 */
function operatorTokenRequests(host: ConformanceHost): void {
  async function failedStep(key: string): Promise<string> {
    const run = await host.store.createWorkflowRun({
      workflow_name: 'build',
      user_message: '',
      codebase_id: host.codebaseId,
      item_key: key,
    });
    await host.store.failWorkflowRun(run.id, 'failed');
    return run.item_id ?? '';
  }
  const endWith = (authorization: string, item: string) =>
    operatorApp(host.deps).request('/api/item/end', {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization },
      body: JSON.stringify({ project: 'conformance', item, reason: 'Done.' }),
    });

  test('an item ended with a token named factory-agent records factory-agent, proved by the token', async () => {
    const { createOperatorToken } = await import('@archon/core/db/operator-tokens');
    const { token } = await createOperatorToken('factory-agent');
    const itemId = await failedStep('token-end');
    const response = await endWith(`Bearer ${token}`, 'token-end');
    expect(response.status).toBe(200);
    expect(await host.store.getHoldingItemEnd(itemId)).toMatchObject({
      by: { declared: 'factory-agent' },
      byProof: 'token',
      via: 'api',
    });
  });

  test('a revoked token is refused 401 on its next request, and nothing is written', async () => {
    const { createOperatorToken, revokeOperatorToken } = await import(
      '@archon/core/db/operator-tokens'
    );
    const { id, token } = await createOperatorToken('revoked-agent');
    await revokeOperatorToken(id);
    const itemId = await failedStep('token-revoked');
    const response = await endWith(`Bearer ${token}`, 'token-revoked');
    expect(response.status).toBe(401);
    expect(await host.store.getHoldingItemEnd(itemId)).toBeNull();
  });

  test('an Authorization value that is not an operator token is not ours: the request acts as the install operator', async () => {
    const itemId = await failedStep('token-foreign');
    const response = await endWith('Bearer some-proxy-credential', 'token-foreign');
    expect(response.status).toBe(200);
    expect(await host.store.getHoldingItemEnd(itemId)).toMatchObject({
      by: { declared: CONFORMANCE_OPERATOR },
      byProof: 'declared',
    });
  });

  test("a chat turn's credential is not an operator token over HTTP: it proves no name", async () => {
    const { mintTurnCredential } = await import('@archon/core/db/operator-tokens');
    const { token } = await mintTurnCredential(null);
    const itemId = await failedStep('token-turn');
    const response = await endWith(`Bearer ${token}`, 'token-turn');
    expect(response.status).toBe(200);
    expect(await host.store.getHoldingItemEnd(itemId)).toMatchObject({
      by: { declared: CONFORMANCE_OPERATOR },
      byProof: 'declared',
    });
  });
}

// Through the server's own registrar, so an entry it leaves out fails here.
runOperatorConformance(
  'HTTP',
  ({ deps }) => httpSurface(operatorOperations, operatorApp(deps), REFUSAL_STATUS),
  [isolationCallers, callerOnTheRequest, operatorTokenRequests],
  { signsIn: true, namesOperator: true }
);
