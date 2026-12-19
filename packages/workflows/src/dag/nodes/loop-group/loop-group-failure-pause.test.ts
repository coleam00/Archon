// @archon-test-isolated
import { resolveBashPath } from '@archon/git';
import { expect, spyOn, test } from 'bun:test';
import { mkdtemp } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { removeTempTree } from '@archon/paths/test-utils';
import { createFileWorkflowStore } from '../../../file-store/store';
import { executeDagWorkflow } from '../../../dag-executor';
import { listAttentionQueue } from '../../../attention-queue';
import { dagNodeSchema, workflowDefinitionSchema } from '../../../schemas';
import { expandWorkflowIncludes } from '../../../include-expander';
import { createMockDeps, createMockPlatform, dagOptions, mockSendQueryDag } from '../../test-utils';
import { skipFsyncInThisFile } from '../../../file-store/test-utils';

skipFsyncInThisFile();

// Every wait kind takes the same `kind === 'wait'` suspension path, so one stands for all.
// The wait is the body's sole terminal sink, the one place a loop body may pause.
const suspension = { wait: { attention: 'Please decide' } } as const;
for (const failed of [true, false]) {
  const brokenScript = failed ? 'exit 7' : 'echo success';
  test(`attention: ${failed ? 'body failure prevents suspension' : 'clean body still pauses'} without losing cleanup or usage`, async () => {
    const root = await mkdtemp(join(tmpdir(), 'archon-loop-failure-pause-'));
    try {
      mockSendQueryDag.mockImplementation(async function* () {
        yield { type: 'agent_message_chunk', text: 'work done' };
        yield {
          type: 'result',
          sessionId: 'work',
          cost: 0.02,
          tokens: { input: 20, output: 3 },
        };
      });
      const store = await createFileWorkflowStore({ root });
      const pauseWait = spyOn(store, 'pauseWorkflowRunForWait');
      const created = await store.createWorkflowRun({
        workflow_name: 'failed-pause',
        user_message: '',
      });
      const run = await store.claimPendingWorkflowRun(created.id, root);
      if (!run) throw new Error('Claim failed');
      const options = dagOptions({
        deps: createMockDeps(store),
        platform: createMockPlatform(),
        cwd: root,
        workflowRun: run,
        workflow: {
          name: 'failed-pause',
          nodes: [
            dagNodeSchema.parse({ id: 'outer', bash: 'exit 8' }),
            dagNodeSchema.parse({
              id: 'cycle',
              depends_on: ['outer'],
              trigger_rule: 'all_done',
              loop_group: {
                max_iterations: 2,
                until_bash: 'exit 1',
                nodes: [
                  { id: 'work', prompt: 'Work' },
                  {
                    id: 'broken',
                    bash: brokenScript,
                    depends_on: ['work'],
                  },
                  {
                    id: 'cleanup',
                    bash: 'echo cleaned',
                    depends_on: ['broken'],
                    trigger_rule: 'all_done',
                  },
                  {
                    id: 'pause',
                    ...suspension,
                    depends_on: ['cleanup'],
                    trigger_rule: 'all_done',
                  },
                ],
              },
            }),
          ],
        },
      });
      await executeDagWorkflow(options);
      const persisted = await store.getWorkflowRun(run.id);
      const events = await store.listWorkflowEvents(run.id);
      const bodyError = events.find(
        event => event.event_type === 'node_failed' && event.step_name === 'cycle.broken'
      )?.data.error;
      const groupFailure = events.find(
        event => event.event_type === 'node_failed' && event.step_name === 'cycle'
      );
      if (failed) {
        expect(bodyError).toBe(
          `Bash node 'broken' failed [exit 7] running '${resolveBashPath()}': no diagnostic output`
        );
        expect(groupFailure?.data.error).toBe(
          `Loop-group node 'cycle' failed at iteration 1: 'broken': ${String(bodyError)}`
        );
        expect(groupFailure?.data.cost_usd).toBe(0.02);
        expect(persisted?.status).toBe('failed');
        expect(persisted?.metadata.wait).toBeUndefined();
        expect(await listAttentionQueue({ store, branchOf: async () => null })).toEqual([]);
        expect(
          events.some(
            event =>
              event.step_name?.startsWith('cycle.pause') && event.event_type === 'node_failed'
          )
        ).toBe(false);
        expect(pauseWait).not.toHaveBeenCalled();
        expect(events.some(event => event.event_type === 'workflow_failed')).toBe(true);
      } else {
        expect(bodyError).toBeUndefined();
        expect(groupFailure).toBeUndefined();
        expect(persisted?.status).toBe('paused');
        expect(pauseWait).toHaveBeenCalledTimes(1);
      }
      expect(persisted?.metadata).toMatchObject({
        total_cost_usd: 0.02,
        total_tokens_in: 20,
        total_tokens_out: 3,
      });
      expect(
        events.some(
          event => event.step_name === 'cycle.cleanup' && event.event_type === 'node_completed'
        )
      ).toBe(true);
      expect(
        events.filter(
          event => event.event_type === 'loop_iteration_started' && event.step_name === 'cycle'
        )
      ).toHaveLength(1);
    } finally {
      await removeTempTree(root);
    }
  });
}

test('an outer failure sharing the terminal wait id does not suppress a clean body pause', async () => {
  const root = await mkdtemp(join(tmpdir(), 'archon-loop-scoped-failure-'));
  try {
    const store = await createFileWorkflowStore({ root });
    const created = await store.createWorkflowRun({
      workflow_name: 'scoped-failure',
      user_message: '',
    });
    const run = await store.claimPendingWorkflowRun(created.id, root);
    if (!run) throw new Error('Claim failed');
    await executeDagWorkflow(
      dagOptions({
        deps: createMockDeps(store),
        platform: createMockPlatform(),
        cwd: root,
        workflowRun: run,
        workflow: {
          name: 'scoped-failure',
          nodes: [
            dagNodeSchema.parse({ id: 'pause', bash: 'exit 7' }),
            dagNodeSchema.parse({
              id: 'cycle',
              depends_on: ['pause'],
              trigger_rule: 'all_done',
              loop_group: {
                max_iterations: 1,
                until_bash: 'exit 1',
                nodes: [{ id: 'pause', wait: { attention: 'Please decide' } }],
              },
            }),
          ],
        },
      })
    );
    const persisted = await store.getWorkflowRun(run.id);
    expect(persisted?.status).toBe('paused');
    expect(persisted?.metadata.wait).toMatchObject({ nodeId: 'cycle', bodyWaitId: 'pause' });
    const events = await store.listWorkflowEvents(run.id);
    expect(
      events.some(event => event.event_type === 'node_failed' && event.step_name === 'cycle')
    ).toBe(false);
  } finally {
    await removeTempTree(root);
  }
});

test('included cleanup failure fails the run and group before included attention can start', async () => {
  const root = await mkdtemp(join(tmpdir(), 'archon-loop-include-failure-'));
  try {
    const stage = workflowDefinitionSchema.parse({
      name: 'review-block',
      description: 'Review with cleanup',
      returns: 'result',
      nodes: [
        { id: 'review', bash: 'echo reviewed' },
        { id: 'result', bash: 'echo ready', depends_on: ['review'] },
        { id: 'prune-scratch', bash: 'exit 7', depends_on: ['review'], trigger_rule: 'all_done' },
      ],
    });
    const attention = workflowDefinitionSchema.parse({
      name: 'attention-block',
      description: 'Terminal attention',
      nodes: [{ id: 'ask', wait: { attention: 'Please decide' } }],
    });
    const entry = workflowDefinitionSchema.parse({
      name: 'included-review',
      description: 'Included stage then attention',
      nodes: [
        {
          id: 'cycle',
          loop_group: {
            max_iterations: 1,
            until_bash: 'exit 1',
            nodes: [
              { id: 'stage', include: stage.name },
              {
                id: 'attend',
                include: attention.name,
                depends_on: ['stage'],
                trigger_rule: 'all_done',
              },
            ],
          },
        },
      ],
    });
    const { workflows, errors } = expandWorkflowIncludes(
      new Map([
        [stage.name, stage],
        [attention.name, attention],
        [entry.name, entry],
      ])
    );
    expect(errors).toEqual([]);
    const workflow = workflows.get(entry.name);
    if (!workflow) throw new Error('Include expansion failed');
    const store = await createFileWorkflowStore({ root });
    const created = await store.createWorkflowRun({ workflow_name: entry.name, user_message: '' });
    const run = await store.claimPendingWorkflowRun(created.id, root);
    if (!run) throw new Error('Claim failed');
    await executeDagWorkflow(
      dagOptions({
        deps: createMockDeps(store),
        platform: createMockPlatform(),
        cwd: root,
        workflowRun: run,
        workflow,
      })
    );
    const persisted = await store.getWorkflowRun(run.id);
    const events = await store.listWorkflowEvents(run.id);
    expect(persisted?.status).toBe('failed');
    expect(persisted?.metadata.wait).toBeUndefined();
    expect(await listAttentionQueue({ store, branchOf: async () => null })).toEqual([]);
    expect(
      events.find(event => event.event_type === 'node_failed' && event.step_name === 'cycle')?.data
        .error
    ).toBe(
      `Loop-group node 'cycle' failed at iteration 1: 'stage__prune-scratch': Bash node 'stage__prune-scratch' failed [exit 7] running '${resolveBashPath()}': no diagnostic output`
    );
    expect(events.find(event => event.step_name === 'cycle.attend__ask')?.event_type).toBe(
      'node_skipped'
    );
    expect(events.some(event => event.event_type === 'workflow_failed')).toBe(true);
  } finally {
    await removeTempTree(root);
  }
});
