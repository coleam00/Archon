// @archon-test-isolated
import { afterEach, beforeEach, describe, expect, it, mock } from 'bun:test';
import { mkdtemp } from 'fs/promises';
import { tmpdir } from 'os';
import { join } from 'path';
import { removeTempTree } from '@archon/paths/test-utils';

// Dispatch must refuse on its own: a node can reach it without the run-start preflight
// having seen it, so the preflight is taken away here to prove the dispatch check alone.
const actualPreflight = await import('../../capability-preflight');
mock.module('../../capability-preflight', () => ({
  ...actualPreflight,
  assertRunCapabilities: () => undefined,
}));

const { executeDagWorkflow } = await import('../../../dag-executor');
const {
  createMockDeps,
  createMockStore,
  dagOptions,
  makeWorkflowRun,
  mockClaudeCapabilities,
  mockGetAgentProviderDag,
  mockProviderRegistry,
  persistedEvents,
  withProviderCapabilities,
} = await import('../../test-utils');

describe('agent dispatch refuses a session its resolved provider cannot resume', () => {
  let cwd: string;

  beforeEach(async () => {
    cwd = await mkdtemp(join(tmpdir(), 'session-dispatch-guard-'));
    mockGetAgentProviderDag.mockClear();
  });

  afterEach(async () => {
    await removeTempTree(cwd);
  });

  for (const session of [{ persist_session: true }, { context: 'same' as const }]) {
    it(`fails the node before invoking the provider (${JSON.stringify(session)})`, async () => {
      const store = createMockStore();
      const deps = createMockDeps(
        store,
        withProviderCapabilities(mockProviderRegistry, 'claude', {
          ...mockClaudeCapabilities(),
          sessionResume: false,
          sessionFork: false,
        })
      );

      await executeDagWorkflow(
        dagOptions({
          deps,
          cwd,
          workflow: {
            name: 'guard',
            nodes: [
              {
                id: 'planner',
                kind: 'agent',
                source: { kind: 'inline', prompt: 'plan' },
                ...session,
              },
            ],
          },
          workflowRun: makeWorkflowRun(),
        })
      );

      expect(
        persistedEvents(store).some(
          event => event.event_type === 'node_failed' && event.step_name === 'planner'
        )
      ).toBe(true);
      expect(mockGetAgentProviderDag).not.toHaveBeenCalled();
    });
  }
});
