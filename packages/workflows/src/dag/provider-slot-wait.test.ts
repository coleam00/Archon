// @archon-test-isolated
import { afterEach, beforeEach, describe, expect, it } from 'bun:test';
import { mkdtemp } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { removeTempTree } from '@archon/paths/test-utils';
import type { IAgentProvider } from '@archon/provider-contract';
import type { DagNode } from '../schemas';
import { executeDagWorkflow } from '../dag-executor';
import {
  createMockDeps,
  createMockPlatform,
  createMockStore,
  dagOptions,
  makeWorkflowRun,
  mockCodexCapabilities,
  persistedEvents,
} from './test-utils';

describe('provider slot wait record', () => {
  let cwd: string;
  beforeEach(async () => {
    cwd = await mkdtemp(join(tmpdir(), 'provider-slot-wait-'));
  });
  afterEach(async () => {
    await removeTempTree(cwd);
  });

  async function slotWaitEvents(kind: 'agent' | 'loop', sendQuery: IAgentProvider['sendQuery']) {
    const store = createMockStore();
    const base = { id: 'work', provider: 'codex', retry: { max_attempts: 0 } };
    const node: DagNode =
      kind === 'agent'
        ? { ...base, kind, source: { kind: 'inline', prompt: 'Work.' } }
        : {
            ...base,
            kind,
            loop: { prompt: 'Work.', until: 'COMPLETE', max_iterations: 1, fresh_context: false },
          };
    await executeDagWorkflow(
      dagOptions({
        cwd,
        deps: {
          ...createMockDeps(store),
          getAgentProvider: () => ({
            sendQuery,
            checkCredential: async () => ({ state: 'not_checked', source: 'native' }),
            listModels: async () => ({ state: 'unsupported' as const }),
            getType: () => 'codex',
            getCapabilities: mockCodexCapabilities,
          }),
        },
        platform: createMockPlatform(),
        workflow: { name: 'slot-wait', nodes: [node] },
        workflowRun: makeWorkflowRun(),
      })
    );
    expect(store.completeWorkflowRun).toHaveBeenCalled();
    return persistedEvents(store)
      .filter(event => event.event_type === 'provider_slot_wait')
      .map(event => ({ step: event.step_name, data: event.data }));
  }

  const slot = { provider: 'codex', capacity: 1 };

  for (const kind of ['agent', 'loop'] as const) {
    it(`${kind}: records the wait for a slot and its admission, in order`, async () => {
      const events = await slotWaitEvents(kind, async function* (_p, _c, _s, options) {
        options?.onAdmission?.({ ...slot, attemptId: 'a1', state: 'waiting' });
        await Bun.sleep(5);
        options?.onAdmission?.({ ...slot, attemptId: 'a1', state: 'admitted' });
        yield { type: 'result', text: 'Done. <promise>COMPLETE</promise>' };
        yield { type: 'settled' };
        options?.onAdmission?.({ ...slot, attemptId: 'a1', state: 'released' });
      });
      const iteration = kind === 'loop' ? { iteration: 1 } : {};
      expect(events).toEqual([
        {
          step: 'work',
          data: { state: 'waiting', nodeId: 'work', attemptId: 'a1', ...slot, ...iteration },
        },
        {
          step: 'work',
          data: { state: 'admitted', nodeId: 'work', attemptId: 'a1', ...slot, ...iteration },
        },
      ]);
    });

    it(`${kind}: records nothing for a slot taken without waiting`, async () => {
      const events = await slotWaitEvents(kind, async function* (_p, _c, _s, options) {
        options?.onAdmission?.({ ...slot, attemptId: 'a1', state: 'admitted' });
        yield { type: 'result', text: 'Done. <promise>COMPLETE</promise>' };
        yield { type: 'settled' };
        options?.onAdmission?.({ ...slot, attemptId: 'a1', state: 'released' });
      });
      expect(events).toEqual([]);
    });
  }
});
