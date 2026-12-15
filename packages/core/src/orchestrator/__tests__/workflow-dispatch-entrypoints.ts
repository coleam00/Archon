import { unusedOperatorDeps } from '../../test/operator-deps';
import { beforeEach, describe, expect, mock, test } from 'bun:test';
import { makeTestResolvedWorkflow } from '@archon/workflows/test-utils';
import type { ResolvedWorkflow } from '@archon/workflows/schemas/workflow';
import {
  makeCodebaseForSync,
  makeConversation,
  makePlatform,
  mockLaunchRun,
  mockExecuteWorkflow,
  mockGetCodebase,
  mockGetOrCreateConversation,
  mockHandleCommand,
  mockListCodebases,
  mockSelectConversationProject,
  operator,
} from '../../test/orchestrator-agent-harness';
import { handleMessage } from '../orchestrator-agent';

export function registerNoProjectTests() {
  // ─── handleWorkflowRunCommand — no project attached ──────────────────────────

  describe('handleWorkflowRunCommand — no project attached', () => {
    const assistWorkflow = makeTestResolvedWorkflow({ name: 'assist' });

    beforeEach(() => {
      mockGetOrCreateConversation.mockReset();
      mockListCodebases.mockReset();
      mockHandleCommand.mockReset();
      mockSelectConversationProject.mockClear();
      mockLaunchRun.mockClear();
      mockExecuteWorkflow.mockClear();

      mockGetOrCreateConversation.mockImplementation(() =>
        Promise.resolve(makeConversation({ codebase_id: null }))
      );
      mockListCodebases.mockImplementation(() => Promise.resolve([makeCodebaseForSync()]));
    });

    test('asks for a project even when only one is registered', async () => {
      mockHandleCommand.mockReturnValueOnce(
        Promise.resolve({
          success: true,
          message: 'Running workflow assist...',
          workflow: { kind: 'start', definition: assistWorkflow, args: 'test prompt' },
        })
      );

      const platform = makePlatform();
      await handleMessage(platform, 'conv-1', '/workflow run assist test prompt', {
        operatorDeps: unusedOperatorDeps,
        actor: operator,
      });

      expect(mockSelectConversationProject).not.toHaveBeenCalled();
      expect(mockLaunchRun).not.toHaveBeenCalled();
      expect(mockExecuteWorkflow).not.toHaveBeenCalled();
      expect(platform.sendMessage).toHaveBeenCalledWith(
        'conv-1',
        'Which project should this workflow run on?\n\n- test-repo\n\n' +
          'Reply with the project name, or choose one with `/setproject <name>` and then use: /workflow run assist "test prompt"'
      );
    });
  });
}

export function registerStartNoticesTests() {
  // ─── dispatchOrchestratorWorkflow — run-start notices ────────────────────────

  // #2213 — every chat and console run funnels through dispatchOrchestratorWorkflow,
  // so this is the one place that covers them all. The console's Start button
  // synthesizes `/workflow run <name>` into exactly this path, which is why a picker
  // badge alone was not enough.
  describe('dispatchOrchestratorWorkflow — run-start notices', () => {
    beforeEach(() => {
      mockGetOrCreateConversation.mockReset();
      mockGetCodebase.mockReset();
      mockHandleCommand.mockReset();
      mockLaunchRun.mockClear();

      mockGetOrCreateConversation.mockImplementation(() =>
        Promise.resolve(makeConversation({ codebase_id: 'codebase-1' }))
      );
      mockGetCodebase.mockImplementation(() => Promise.resolve(makeCodebaseForSync()));
    });

    function runsWorkflow(definition: ResolvedWorkflow, parseWarnings?: string[]): void {
      mockHandleCommand.mockReturnValueOnce(
        Promise.resolve({
          success: true,
          message: `Running workflow ${definition.name}...`,
          workflow: { kind: 'start', definition, args: 'test prompt', parseWarnings },
        })
      );
    }

    test('mirrors parse warnings into the conversation before the run starts', async () => {
      runsWorkflow(makeTestResolvedWorkflow({ name: 'assist' }), [
        "Node 'plan': unknown key 'interactive' will be ignored.",
      ]);

      const platform = makePlatform();
      await handleMessage(platform, 'conv-1', '/workflow run assist test prompt', {
        operatorDeps: unusedOperatorDeps,
        actor: operator,
      });

      expect(platform.sendMessage).toHaveBeenCalledWith(
        'conv-1',
        expect.stringContaining("unknown key 'interactive' will be ignored")
      );
      // The warning must not replace the run — it precedes it.
      expect(mockLaunchRun).toHaveBeenCalled();
    });

    // The contract behind persisting warnings on the run: a failed chat delivery
    // must not take the record with it. If this ever regresses, a Slack hiccup at
    // dispatch reproduces #2213 exactly — a dropped `interactive:` gate with
    // nothing anywhere to show for it.
    test('still hands warnings to the executor when sendMessage throws', async () => {
      runsWorkflow(makeTestResolvedWorkflow({ name: 'assist' }), [
        "Node 'plan': unknown key 'interactive' will be ignored.",
      ]);

      const platform = makePlatform();
      // Fail ONLY the warning delivery — a rate limit or over-length message on
      // that one call. Failing every send instead would throw out of an unrelated,
      // pre-existing `sendMessage` earlier in the turn and never reach this code.
      (platform.sendMessage as ReturnType<typeof mock>).mockImplementation(
        (_id: string, text: string) =>
          text.includes('declares keys the engine ignores')
            ? Promise.reject(new Error('rate limited'))
            : Promise.resolve()
      );

      // Must not throw: an undeliverable warning cannot fail the run.
      await handleMessage(platform, 'conv-1', '/workflow run assist test prompt', {
        operatorDeps: unusedOperatorDeps,
        actor: operator,
      });

      // The run still started, and it carries the warnings — so the executor
      // records them as a `workflow_parse_warnings` event regardless of delivery.
      expect(mockLaunchRun).toHaveBeenCalled();
      const ctx = (mockLaunchRun as ReturnType<typeof mock>).mock.calls[0][0] as {
        parseWarnings?: readonly string[];
      };
      expect(ctx.parseWarnings).toEqual([
        "Node 'plan': unknown key 'interactive' will be ignored.",
      ]);
    });

    test('sends no parse-warning message for a clean workflow', async () => {
      runsWorkflow(makeTestResolvedWorkflow({ name: 'assist' }));

      const platform = makePlatform();
      await handleMessage(platform, 'conv-1', '/workflow run assist test prompt', {
        operatorDeps: unusedOperatorDeps,
        actor: operator,
      });

      expect(platform.sendMessage).not.toHaveBeenCalledWith(
        'conv-1',
        expect.stringContaining('declares keys the engine ignores')
      );
      expect(mockLaunchRun).toHaveBeenCalled();
    });

    // #2781 — a deprecated bundled default announces its removal on the surface
    // the run reports to, before the run launches.
    test('sends the deprecation notice at run start for a workflow declaring deprecated:', async () => {
      runsWorkflow(
        makeTestResolvedWorkflow({
          name: 'assist',
          deprecated: { message: 'Switch to the sdlc pack instead.' },
        })
      );

      const platform = makePlatform();
      await handleMessage(platform, 'conv-1', '/workflow run assist test prompt', {
        operatorDeps: unusedOperatorDeps,
        actor: operator,
      });

      expect(platform.sendMessage).toHaveBeenCalledWith(
        'conv-1',
        '⚠️ `assist` is deprecated and will be removed in an upcoming release. ' +
          'Switch to the sdlc pack instead. ' +
          'To keep using this workflow after removal, copy the workflow file into your project ' +
          '`.archon/workflows/` or your global `~/.archon/workflows/`.'
      );
      // The notice must not replace the run — it precedes it.
      expect(mockLaunchRun).toHaveBeenCalled();
    });

    test('sends no deprecation notice for a clean workflow', async () => {
      runsWorkflow(makeTestResolvedWorkflow({ name: 'assist' }));

      const platform = makePlatform();
      await handleMessage(platform, 'conv-1', '/workflow run assist test prompt', {
        operatorDeps: unusedOperatorDeps,
        actor: operator,
      });

      expect(platform.sendMessage).not.toHaveBeenCalledWith(
        'conv-1',
        expect.stringContaining('will be removed in an upcoming release')
      );
    });

    test('a failed deprecation delivery does not stop the run', async () => {
      runsWorkflow(
        makeTestResolvedWorkflow({ name: 'assist', deprecated: { message: 'Switch instead.' } })
      );

      const platform = makePlatform();
      (platform.sendMessage as ReturnType<typeof mock>).mockImplementation(
        (_id: string, text: string) =>
          text.includes('will be removed in an upcoming release')
            ? Promise.reject(new Error('rate limited'))
            : Promise.resolve()
      );

      await handleMessage(platform, 'conv-1', '/workflow run assist test prompt', {
        operatorDeps: unusedOperatorDeps,
        actor: operator,
      });
      expect(mockLaunchRun).toHaveBeenCalled();
    });
  });
}
