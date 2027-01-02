// @archon-test-isolated
/**
 * A restart's start as a binary that predates restarts reads it, the cause the run list shows
 * for it, and that the advice for a run agrees with its restart. Which runs restart and what they start is
 * the operation's conformance (`run-restart.conformance.ts`) and the CLI's integration spec.
 */
import { describe, expect, test } from 'bun:test';
import { z } from 'zod';
import { runModelOverridesSchema } from '@archon/workflows/schemas/model-binding';
import {
  OPERATOR_START_BINDING_ID,
  startCause,
  type SourceReceiptAcceptance,
} from '@archon/workflows/schemas/resource-start';
import type { WorkflowRun } from '@archon/workflows/schemas/workflow-run';
import { checkoutGoneAdvice, type IWorkflowStore } from '@archon/workflows/store';
import { shippedIntentSchema } from '../db/shipped-intent.test-fixture';
import { storableIntent } from '../db/start-receipt-writes';
import { makePausedRun } from '../operations/workflow/test-harness';
import { restartCommandFor } from '../operations/workflow/run-actions';
import { restartOfRun, restartStart, type RestartRefusal } from './run-restart';

/**
 * `startOverridesSchema` as releases before restarts shipped it: what an older binary parses a
 * stored `start_overrides` with. Frozen here on purpose; it must not follow the live schema.
 */
const startOverridesBeforeRestart = z.object({
  config: z.object({ path: z.string().min(1) }).optional(),
  models: runModelOverridesSchema.optional(),
});

const RUN_ID = '0b1ee8da-1111-2222-3333-444455556666';
const HANDOFF = {
  runId: '1c2ff9eb-1111-2222-3333-444455556666',
  branch: 'archon/task-landed',
  commit: 'a'.repeat(40),
  lane: 'copy',
};

/** The receipt a restart of a failed run with a copy hand-off and typed inputs writes. */
async function restartReceipt(
  metadata: Record<string, unknown> = {},
  request: Awaited<ReturnType<IWorkflowStore['getResourceStartRequest']>> = null
): Promise<SourceReceiptAcceptance> {
  const run = makePausedRun({
    id: RUN_ID,
    status: 'failed',
    user_message: 'the message',
    user_id: 'user-1',
    item_id: null,
    metadata: {
      inputs: { count: '7' },
      inputs_values: { count: 7 },
      checkout_handoff: HANDOFF,
      ...metadata,
    },
  });
  const described = restartOfRun(run, undefined);
  if (!described.ok) throw new Error(described.refusal.message);
  const written = await restartStart(
    {
      store: { getItem: async () => null, getResourceStartRequest: async () => request },
      codebases: {
        getCodebase: async () => ({
          id: 'cb-1',
          name: 'demo',
          default_cwd: '/repo',
          storage_key: null,
          default_branch: null,
          repository_url: null,
          ai_assistant_type: 'claude',
          commands: {},
          kind: 'repo',
          created_at: new Date(),
          updated_at: new Date(),
        }),
      },
    },
    described.restart,
    { hostId: 'host-1', runAsUserId: 'user-1' }
  );
  if (!written.ok) throw new Error(written.refusal.message);
  return written.acceptance;
}

describe('a restart start read by a binary that predates restarts', () => {
  test("its intent column parses under the shipped intent schema, without the restart's choices", async () => {
    const [binding] = (await restartReceipt()).bindings;
    if (binding === undefined) throw new Error('The restart wrote no binding');
    const [intent] = storableIntent(binding);
    // `capacity` is the one key the frozen reader needs that the restart leaves out: since
    // 0.15.0 (#5596) a binding without one takes its workflow's declared capacity, as every
    // binding start written without it does, so older readers since then take it optional.
    const parsed = shippedIntentSchema
      .extend({ capacity: shippedIntentSchema.shape.capacity.optional() })
      .parse(JSON.parse(intent));
    expect(parsed).not.toHaveProperty('startOverrides');
    expect(parsed.launch).toMatchObject({ workflowName: 'test-workflow', inputs: { count: 7 } });
  });

  test('its start_overrides parse under the older schema, which drops the restart', async () => {
    const [binding] = (await restartReceipt()).bindings;
    const stored = JSON.parse(JSON.stringify(binding?.startOverrides));
    expect(stored).toEqual({
      restart: { runId: RUN_ID },
      message: 'the message',
      continuation: { runId: RUN_ID, mode: 'supersede' },
    });
    expect(startOverridesBeforeRestart.parse(stored)).toEqual({});
  });
});

test('a restart of a container run starts in a container again', async () => {
  const [binding] = (await restartReceipt({ isolation: 'container' })).bindings;
  expect(binding?.startOverrides?.container).toBe(true);
});

describe('the base a restart of a run that read its definitions from a base branch asks for', () => {
  const readFromOld = {
    stop_reason: { reason: 'launch_failed', preflight_refusal: true },
    workflow_source: {
      version: 1,
      root: '/capture',
      origin: '/repo',
      captured_at: '2026-01-01T00:00:00.000Z',
      digest: 'd',
      file_count: 1,
      byte_count: 1,
      definitions: {
        from: 'base',
        remote: 'origin',
        branch: 'feat/old',
        commit: 'c'.repeat(40),
        merge_base: 'c'.repeat(40),
        checkout: '/repo',
        local_files: [],
      },
    },
  };
  const isolationOf = async (
    metadata: Record<string, unknown>,
    lane: { baseOverride?: string; landing?: string }
  ) => {
    const [binding] = (
      await restartReceipt(
        { ...readFromOld, ...metadata },
        {
          id: RUN_ID,
          status: 'admitted',
          runStatus: 'failed',
          blocker: null,
          blockerRunStatus: null,
          resource: 'demo',
          overlap: 'queue',
          hostId: 'host-1',
          launch: {
            version: 2,
            run: {
              id: RUN_ID,
              workflow_name: 'test-workflow',
              codebase_id: 'cb-1',
              user_message: '',
              metadata: {},
            },
            execution: {
              cwd: '/repo',
              conversationId: 'conversation-1',
              isolation: { kind: 'worktree', ...lane },
            },
          },
        }
      )
    ).bindings;
    return binding?.launch.isolation;
  };

  test('is the branch it read, when it was not refused for a changed base', async () => {
    expect(await isolationOf({}, { baseOverride: 'dev' })).toEqual({
      kind: 'worktree',
      baseOverride: 'feat/old',
    });
  });

  test("is its own start's base, when it was refused for a changed base", async () => {
    const lane = { baseOverride: 'dev', landing: 'feat/old' };
    expect(await isolationOf({ base_changed: true }, lane)).toEqual({
      kind: 'worktree',
      baseOverride: 'dev',
    });
  });

  test('is none, when it was refused for a changed base and its start named none', async () => {
    expect(await isolationOf({ base_changed: true }, { landing: 'feat/old' })).toEqual({
      kind: 'worktree',
    });
  });
});

test('the run list reads a restart receipt as a restart of its run', async () => {
  const { receipt } = await restartReceipt();
  expect(startCause(receipt)).toEqual({ kind: 'restart', runId: RUN_ID });
});

/**
 * Every refusal the record alone can cause, with the run the advice may name a restart of. The
 * codes are `runRestart`'s, stated by hand.
 */
describe('the advice names a restart exactly when the record of the named run allows it', () => {
  const PARENT_ID = '2d30a0fc-1111-2222-3333-444455556666';
  const HEAD = { pr_head: { pr: { number: 7 } } };
  const BY_OPERATOR = {
    resource_start: {
      receiptId: '0b6f3c1e-4a5d-4f6e-9a7b-1c2d3e4f5a6b',
      bindingId: OPERATOR_START_BINDING_ID,
    },
  };
  const UNREADABLE = { workflow_source: 'not a record' };
  const SUB_RUN = { parent_node_id: 'build' };
  const run = (id: string, metadata: Record<string, unknown>, parent: string | null = null) =>
    makePausedRun({ id, status: 'failed', parent_run_id: parent, metadata });
  const top = (metadata: Record<string, unknown>) => ({ run: run(RUN_ID, metadata) });
  const under = (metadata: Record<string, unknown>, grandparent: string | null = null) => ({
    run: run(RUN_ID, SUB_RUN, PARENT_ID),
    parent: run(PARENT_ID, metadata, grandparent),
  });

  test.each<
    [
      string,
      { run: WorkflowRun; parent?: WorkflowRun },
      RestartRefusal['code'] | 'ok',
      string | null,
    ]
  >([
    ['a plain run', top({}), 'ok', RUN_ID],
    ['a head a binding started', top(HEAD), 'pr_head', null],
    ['a head an operator started', top({ ...HEAD, ...BY_OPERATOR }), 'pr_head', null],
    ['an unreadable head', top({ pr_head: 'unreadable' }), 'pr_head', null],
    ['an unreadable source', top(UNREADABLE), 'source_unreadable', null],
    ['a head with an unreadable source', top({ ...HEAD, ...UNREADABLE }), 'pr_head', null],
    ['a sub-run of a plain run', under({}), 'sub_run', PARENT_ID],
    ['a sub-run of a run on a head', under(HEAD), 'sub_run', null],
    ['a sub-run of a run with an unreadable source', under(UNREADABLE), 'sub_run', null],
    ['a sub-run of a sub-run', under(SUB_RUN, 'top-run'), 'sub_run', null],
    ['a sub-run whose parent was not read', { run: run(RUN_ID, {}, PARENT_ID) }, 'sub_run', null],
    ['a sub-run whose parent was deleted', top(SUB_RUN), 'sub_run', null],
  ])('%s', (_, { run, parent }, code, named) => {
    const restart = restartOfRun(run, parent);
    expect(restart.ok ? 'ok' : restart.refusal.code).toBe(code);
    expect(restartCommandFor(run) !== undefined).toBe(code === 'ok');

    const command = named === null ? undefined : `archon workflow restart --run ${named}`;
    const advice = checkoutGoneAdvice(run, parent);
    expect(advice.restartCommand).toBe(command);
    const texts = [advice.text, ...(restart.ok ? [] : [restart.refusal.message])];
    for (const text of texts) {
      if (command === undefined) expect(text).not.toContain('workflow restart');
      else expect(text).toContain(command);
    }
    if (parent !== undefined && named === parent.id)
      expect(restartOfRun(parent, undefined).ok).toBe(true);
  });
});
