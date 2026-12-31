import { beforeEach, describe, expect, mock, test } from 'bun:test';
import { makeTestResolvedWorkflow } from '@archon/workflows/test-utils';
import type { ResolvedWorkflow } from '@archon/workflows/schemas/workflow';
import {
  makeCodebaseForSync,
  makeConversation,
  makePlatform,
  mockGetCodebase,
  mockGetOrCreateConversation,
  mockHandleCommand,
  mockListCodebaseClaims,
  mockSelectConversationProject,
  operator,
} from '../../test/orchestrator-agent-harness';
import { startOperatorDeps } from '../../test/start-operator-deps';
import { handleMessage } from '../orchestrator-agent';

export function registerNoProjectTests() {
  // ─── handleWorkflowRunCommand — no project attached ──────────────────────────

  describe('handleWorkflowRunCommand — no project attached', () => {
    const assistWorkflow = makeTestResolvedWorkflow({ name: 'assist' });

    beforeEach(() => {
      mockGetOrCreateConversation.mockReset();
      mockListCodebaseClaims.mockReset();
      mockHandleCommand.mockReset();
      mockSelectConversationProject.mockClear();

      mockGetOrCreateConversation.mockImplementation(() =>
        Promise.resolve(makeConversation({ codebase_id: null }))
      );
      mockListCodebaseClaims.mockImplementation(() => Promise.resolve([makeCodebaseForSync()]));
    });

    test('asks for a project even when only one is registered', async () => {
      mockHandleCommand.mockReturnValueOnce(
        Promise.resolve({
          workflow: { kind: 'start', definition: assistWorkflow, args: 'test prompt' },
        })
      );

      const start = startOperatorDeps(makeCodebaseForSync(), makeConversation());
      const platform = makePlatform();
      await handleMessage(platform, 'conv-1', '/workflow run assist test prompt', {
        operatorDeps: start.deps,
        actor: operator,
      });

      expect(mockSelectConversationProject).not.toHaveBeenCalled();
      expect(start.written).toHaveLength(0);
      // The question is the only line: nothing says the workflow is starting before it.
      expect(platform.sendMessage).toHaveBeenCalledTimes(1);
      expect(platform.sendMessage).toHaveBeenCalledWith(
        'conv-1',
        'Which project should this workflow run on?\n\n- test-repo\n\n' +
          'Reply with the project name, or choose one with `/setproject <name>` and then use: /workflow run assist "test prompt"'
      );
    });
  });
}

export function registerStartNoticesTests() {
  // ─── dispatchWorkflowRequest — run-start notices ─────────────────────────────

  // #2213 — every chat and console run starts through startInConversation, so this
  // is the one place that covers them all. The console's Start button
  // synthesizes `/workflow run <name>` into exactly this path, which is why a picker
  // badge alone was not enough.
  describe('dispatchWorkflowRequest — run-start notices', () => {
    beforeEach(() => {
      mockGetOrCreateConversation.mockReset();
      mockGetCodebase.mockReset();
      mockHandleCommand.mockReset();

      mockGetOrCreateConversation.mockImplementation(() =>
        Promise.resolve(makeConversation({ codebase_id: 'codebase-1' }))
      );
      mockGetCodebase.mockImplementation(() => Promise.resolve(makeCodebaseForSync()));
    });

    /** Run `/workflow run assist` in the conversation, returning the starts it wrote. */
    async function runAssist(platform: ReturnType<typeof makePlatform>) {
      const start = startOperatorDeps(
        makeCodebaseForSync(),
        makeConversation({ codebase_id: 'codebase-1' })
      );
      await handleMessage(platform, 'conv-1', '/workflow run assist test prompt', {
        operatorDeps: start.deps,
        actor: operator,
      });
      return start.written;
    }

    function runsWorkflow(definition: ResolvedWorkflow, parseWarnings?: string[]): void {
      mockHandleCommand.mockReturnValueOnce(
        Promise.resolve({
          workflow: { kind: 'start', definition, args: 'test prompt', parseWarnings },
        })
      );
    }

    test('mirrors parse warnings into the conversation before the run starts', async () => {
      runsWorkflow(makeTestResolvedWorkflow({ name: 'assist' }), [
        "Node 'plan': unknown key 'interactive' will be ignored.",
      ]);

      const platform = makePlatform();
      const written = await runAssist(platform);

      expect(platform.sendMessage).toHaveBeenCalledWith(
        'conv-1',
        expect.stringContaining("unknown key 'interactive' will be ignored"),
        { category: 'workflow_dispatch_status', segment: 'new' }
      );
      // The warning must not replace the run — it precedes it.
      expect(written).toHaveLength(1);
    });

    // A failed chat delivery (a rate limit, an over-length message) must not stop the start.
    test('an undeliverable parse warning does not stop the start', async () => {
      runsWorkflow(makeTestResolvedWorkflow({ name: 'assist' }), [
        "Node 'plan': unknown key 'interactive' will be ignored.",
      ]);

      const platform = makePlatform();
      // Fail ONLY the warning delivery, so no unrelated send earlier in the turn throws.
      (platform.sendMessage as ReturnType<typeof mock>).mockImplementation(
        (_id: string, text: string) =>
          text.includes('declares keys the engine ignores')
            ? Promise.reject(new Error('rate limited'))
            : Promise.resolve()
      );

      expect(await runAssist(platform)).toHaveLength(1);
    });

    test('sends no parse-warning message for a clean workflow', async () => {
      runsWorkflow(makeTestResolvedWorkflow({ name: 'assist' }));

      const platform = makePlatform();
      const written = await runAssist(platform);

      expect(platform.sendMessage).not.toHaveBeenCalledWith(
        'conv-1',
        expect.stringContaining('declares keys the engine ignores')
      );
      expect(written).toHaveLength(1);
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
      const written = await runAssist(platform);

      expect(platform.sendMessage).toHaveBeenCalledWith(
        'conv-1',
        '⚠️ `assist` is deprecated and will be removed in an upcoming release. ' +
          'Switch to the sdlc pack instead. ' +
          'To keep using this workflow after removal, copy the workflow file into your project ' +
          '`.archon/workflows/` or your global `~/.archon/workflows/`.',
        { category: 'workflow_dispatch_status', segment: 'new' }
      );
      // The notice must not replace the run — it precedes it.
      expect(written).toHaveLength(1);
    });

    test('sends no deprecation notice for a clean workflow', async () => {
      runsWorkflow(makeTestResolvedWorkflow({ name: 'assist' }));

      const platform = makePlatform();
      await runAssist(platform);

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

      expect(await runAssist(platform)).toHaveLength(1);
    });
  });
}
