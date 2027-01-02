import { describe, expect, test } from 'bun:test';
import { mkdir, mkdtemp, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { trackTempRoots } from '@archon/paths/test-utils';
import { createFileWorkflowStore } from '@archon/workflows/file-store';
import type { IWorkflowStore } from '@archon/workflows/store';
import { ATTENTION_OUTPUT_FORMATS } from '@archon/workflows/schemas/dag-node';
import {
  attentionAnswerSchema,
  type WorkflowAttentionWaitContext,
} from '@archon/workflows/schemas/workflow-run';
import { validateStructuredOutput } from '@archon/workflows/structured-output';
import { captureWorkflowSource } from '@archon/workflows/workflow-source';
import { CallingRunUnknownError } from '../item-act';
import {
  ResumeRefusedError,
  resumeRefusalOf,
  StalePauseAnswerError,
  createWorkflowOperations,
  expectedPauseForOccurrence,
  type WorkflowOperations,
} from '../workflow-operations';

const roots = trackTempRoots();
const operator = { kind: 'operator' } as const;
const cli = { via: 'cli' } as const;
let store: IWorkflowStore;
let operations: WorkflowOperations;

async function setup(): Promise<void> {
  store = await createFileWorkflowStore({
    root: roots(await mkdtemp(join(tmpdir(), 'attention-answer-'))),
  });
  operations = createWorkflowOperations({
    getUserRole: async () => undefined,
    store,
    hostStore: {
      isolation: {
        getById: async () => null,
        findActiveByWorkflow: async () => null,
        listActive: async () => [],
        create: async () => {
          throw new Error('unused');
        },
        updateStatus: async () => {},
        readCheckoutHolder: async () => null,
        withCheckoutRemoval: async () => {
          throw new Error('Unexpected worktree removal');
        },
        updateMetadata: async () => undefined,
        countActiveByCodebase: async () => 0,
      },
    },
    requestDetachedRunStop: async () => {
      throw new Error('unused');
    },
    isRunOwnedByThisProcess: () => false,
    probeRunOwner: async () => 'absent',
    reclaimContainerEnv: async () => {},
    reclaimRunWorktree: async () => ({ warnings: [] }),
  });
}

/** A run paused at an attention wait of `form`, with options `a` and `b` where it takes options. */
async function paused(
  form: NonNullable<WorkflowAttentionWaitContext['form']> | undefined,
  pauseId: string | null = 'pause-1'
): Promise<string> {
  const run = await store.createWorkflowRun({
    workflow_name: 'ask',
    user_message: '',
    // Each paused run holds its checkout, so each works in its own.
    working_path: `/workspace/ask/${crypto.randomUUID()}`,
  });
  await store.claimPendingWorkflowRun(run.id);
  await store.pauseWorkflowRunForWait(
    run.id,
    {
      owner: 'node',
      nodeId: 'ask',
      kind: 'attention',
      waitingSince: '2026-10-14T00:00:00.000Z',
      message: 'Decide',
      ...(pauseId !== null ? { pauseId } : {}),
      ...(form !== undefined ? { form } : {}),
      ...(form === 'select' || form === 'multi_select'
        ? { options: [{ id: 'a' }, { id: 'b' }] }
        : {}),
    },
    { kind: 'started', stepName: 'ask' }
  );
  return run.id;
}

async function storedWait(id: string): Promise<Record<string, unknown>> {
  return (await store.getWorkflowRun(id))?.metadata.wait as Record<string, unknown>;
}

describe('answering an attention wait', () => {
  const cases = [
    { form: 'message', valid: { choose: [], text: 'done' }, output: { text: 'done' } },
    {
      form: 'approval',
      valid: { choose: ['reject'], text: 'no' },
      output: { decision: 'reject', text: 'no' },
    },
    { form: 'select', valid: { choose: ['b'] }, output: { decision: 'b', text: '' } },
    {
      form: 'multi_select',
      valid: { choose: ['a', 'b'] },
      output: { decisions: ['a', 'b'], text: '' },
    },
  ] as const;
  for (const { form, valid, output } of cases) {
    test(`a ${form} answer records its output shape, surface and time, and is due`, async () => {
      await setup();
      const id = await paused(form);
      const result = await operations.answerWorkflow(id, valid, operator, cli);
      expect(result.answer).toEqual(output);
      // The answer the operation builds is what the form's output contract declares,
      // and what the persisted wait accepts.
      expect(validateStructuredOutput(result.answer, ATTENTION_OUTPUT_FORMATS[form])).toEqual({
        valid: true,
      });
      expect(attentionAnswerSchema.safeParse(result.answer).success).toBe(true);
      expect(await storedWait(id)).toMatchObject({
        answer: output,
        answeredVia: 'cli',
        answeredAt: expect.any(String),
      });
      expect((await store.getWorkflowRun(id))?.status).toBe('paused');
      expect(
        (await store.listDueWorkflowContinuations(new Date(), 10)).map(run => run.id)
      ).toContain(id);
    });
  }

  const refusals = [
    ['message', { choose: ['a'] }, 'takes only text'],
    ['message', { choose: [] }, 'needs text'],
    ['message', { choose: [], text: '   ' }, 'needs text'],
    ['approval', { choose: ['maybe'] }, "does not declare option 'maybe'"],
    ['approval', { choose: [] }, 'takes exactly one option'],
    ['select', { choose: ['c'] }, "does not declare option 'c'"],
    ['select', { choose: ['a', 'b'] }, 'takes exactly one option'],
    ['multi_select', { choose: [] }, 'needs at least one option'],
    ['multi_select', { choose: ['a', 'a'] }, 'takes each option at most once'],
  ] as const;
  for (const [form, request, problem] of refusals) {
    const textLabel =
      'text' in request ? ` with text ${JSON.stringify((request as { text?: string }).text)}` : '';
    test(`a ${form} wait refuses ${JSON.stringify(request.choose)}${textLabel}`, async () => {
      await setup();
      const id = await paused(form);
      await expect(operations.answerWorkflow(id, request, operator, cli)).rejects.toThrow(problem);
      expect(await storedWait(id)).not.toHaveProperty('answer');
    });
  }

  test('a run whose captured workflow no longer loads takes no answer, and a resume says why', async () => {
    await setup();
    const id = await paused('approval');
    const sourceRoot = roots(await mkdtemp(join(tmpdir(), 'older-source-')));
    await mkdir(join(sourceRoot, '.archon', 'workflows'), { recursive: true });
    const nodes = [{ id: 'rounds', loop_group: { max_iterations: 1, nodes: [] } }];
    await writeFile(
      join(sourceRoot, '.archon', 'workflows', 'ask.yaml'),
      JSON.stringify({ name: 'ask', description: 'ask', nodes })
    );
    const captureRoot = join(sourceRoot, 'capture');
    const { manifest } = await captureWorkflowSource({ sourceRoot, captureRoot });
    await store.updateWorkflowRun(id, {
      metadata: { workflow_source: { ...manifest, root: captureRoot } },
    });

    await expect(
      operations.answerWorkflow(id, { choose: ['approve'] }, operator, cli)
    ).rejects.toThrow('no longer loads');
    expect(await storedWait(id)).not.toHaveProperty('answer');
    const refused = await operations.resumeWorkflow(id, operator).catch((error: unknown) => error);
    expect(resumeRefusalOf(refused)?.kind).toBe('workflow_not_loadable');
  });

  test('a stale occurrence is refused before the answer is judged', async () => {
    await setup();
    const id = await paused('select');
    const run = await store.getWorkflowRun(id);
    if (!run) throw new Error('missing run');
    const stale = { via: 'cli' as const, expectedPause: expectedPauseForOccurrence(run, 'old') };
    const refusal = operations.answerWorkflow(id, { choose: ['undeclared'] }, operator, stale);
    await expect(refusal).rejects.toBeInstanceOf(StalePauseAnswerError);
    await expect(refusal).rejects.toThrow("It is now awaiting occurrence 'pause-1'");
    const current = {
      via: 'cli' as const,
      expectedPause: expectedPauseForOccurrence(run, 'pause-1'),
    };
    await operations.answerWorkflow(id, { choose: ['a'] }, operator, current);
    await expect(operations.answerWorkflow(id, { choose: ['b'] }, operator, cli)).rejects.toThrow(
      'already answered'
    );
  });

  test('an answer records the name its answerer declared, and refuses a malformed one', async () => {
    await setup();
    const id = await paused('select');
    const named = (declared: string) => ({ kind: 'operator', declared }) as const;
    await expect(
      operations.answerWorkflow(id, { choose: ['a'] }, named('two\nlines'), cli)
    ).rejects.toThrow('The declared answerer name must be 1 to 64 characters on one line.');
    expect(await storedWait(id)).not.toHaveProperty('answer');
    await operations.answerWorkflow(id, { choose: ['a'] }, named('triage-agent'), cli);
    expect(await storedWait(id)).toMatchObject({
      answeredVia: 'cli',
      answeredBy: { declared: 'triage-agent' },
      answeredByProof: 'declared',
    });
  });

  test('an answer by an operator a token named records that the token proved the name', async () => {
    await setup();
    const id = await paused('select');
    const tokenActor = { kind: 'operator', declared: 'factory-agent', proof: 'token' } as const;
    await operations.answerWorkflow(id, { choose: ['a'] }, tokenActor, cli);
    expect(await storedWait(id)).toMatchObject({
      answeredBy: { declared: 'factory-agent' },
      answeredByProof: 'token',
    });
    const answered = (await store.listWorkflowEvents(id)).find(
      event => event.event_type === 'wait_answered'
    );
    expect(answered?.data).toMatchObject({ byProof: 'token' });
  });

  test('an answer given from inside a run records that run and node, and only a run the store knows', async () => {
    await setup();
    const answered = async (id: string): Promise<unknown> =>
      (await store.listWorkflowEvents(id)).find(event => event.event_type === 'wait_answered')
        ?.data;
    const outside = await paused('select');
    await operations.answerWorkflow(outside, { choose: ['a'] }, operator, cli);
    expect(await answered(outside)).not.toHaveProperty('fromRun');

    const asked = await paused('select');
    const from = (runId: string) =>
      ({ kind: 'operator', fromRun: { runId, nodePath: 'triage.decide' } }) as const;
    await expect(
      operations.answerWorkflow(asked, { choose: ['a'] }, from('no-such-run'), cli)
    ).rejects.toThrow(CallingRunUnknownError);
    expect(await storedWait(asked)).not.toHaveProperty('answer');
    await operations.answerWorkflow(asked, { choose: ['a'] }, from(outside), cli);
    expect(await answered(asked)).toMatchObject({
      fromRun: { runId: outside, nodePath: 'triage.decide' },
    });
  });

  test('a wait an older version recorded without a pause id takes only abandon: an answer names why, and changes nothing', async () => {
    await setup();
    const legacy = await paused(undefined, null);
    const before = await storedWait(legacy);
    const takesOnlyAbandon = new RegExp(
      `^Run ${legacy} takes only abandon: .*without a pause identity\\. Abandon it with runAbandon \\(on the CLI: \`archon workflow abandon --run ${legacy}\`\\)\\.$`
    );
    await expect(
      operations.answerWorkflow(legacy, { choose: [], text: 'done' }, operator, cli)
    ).rejects.toThrow(takesOnlyAbandon);
    // Its `legacy:<step>` occurrence, as older versions named it, is refused the same way.
    const run = await store.getWorkflowRun(legacy);
    if (!run) throw new Error('missing run');
    const legacyRef = {
      via: 'cli' as const,
      expectedPause: expectedPauseForOccurrence(run, 'legacy:ask'),
    };
    await expect(
      operations.answerWorkflow(legacy, { choose: [], text: 'done' }, operator, legacyRef)
    ).rejects.toThrow(takesOnlyAbandon);
    expect(await storedWait(legacy)).toEqual(before);
    expect((await store.getWorkflowRun(legacy))?.status).toBe('paused');
  });

  test('an unanswered form wait refuses resume', async () => {
    await setup();
    const refusal = operations.resumeWorkflow(await paused('select'), operator);
    await expect(refusal).rejects.toBeInstanceOf(ResumeRefusedError);
    await expect(refusal).rejects.toThrow("waiting for an answer to its 'select' attention wait");
  });
});
