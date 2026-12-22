/**
 * A restart's start as a binary that predates restarts reads it, the cause the run list shows
 * for it, and the command attention prints for it. Which runs restart and what they start is
 * the operation's conformance (`run-restart.conformance.ts`) and the CLI's integration spec.
 */
import { describe, expect, test } from 'bun:test';
import { z } from 'zod';
import { runModelOverridesSchema } from '@archon/workflows/schemas/model-binding';
import { startCause, type SourceReceiptAcceptance } from '@archon/workflows/schemas/resource-start';
import { shippedIntentSchema } from '../db/shipped-intent.test-fixture';
import { storableIntent } from '../db/start-receipt-writes';
import { makePausedRun } from '../operations/workflow/test-harness';
import { restartCommandFor } from '../operations/workflow/run-actions';
import { restartOfRun, restartStart } from './run-restart';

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
  metadata: Record<string, unknown> = {}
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
  const described = restartOfRun(run);
  if (!described.ok) throw new Error(described.refusal.message);
  const written = await restartStart(
    {
      store: { getItem: async () => null, getResourceStartRequest: async () => null },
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

test('the run list reads a restart receipt as a restart of its run', async () => {
  const { receipt } = await restartReceipt();
  expect(startCause(receipt)).toEqual({ kind: 'restart', runId: RUN_ID });
});

test('attention names the restart of a run its record describes, and none for a sub-run or a run on a pull request head', () => {
  const failed = makePausedRun({ id: RUN_ID, status: 'failed', metadata: {} });
  expect(restartCommandFor(failed)).toBe(`archon workflow restart --run ${RUN_ID}`);
  expect(restartCommandFor({ ...failed, parent_run_id: 'parent' })).toBeUndefined();
  expect(
    restartCommandFor({ ...failed, metadata: { pr_head: { pr: { number: 7 } } } })
  ).toBeUndefined();
});
