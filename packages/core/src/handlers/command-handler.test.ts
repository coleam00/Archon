// @archon-test-isolated
import { unusedOperatorDeps } from '../test/operator-deps';
import { describe, test, expect, beforeEach, afterAll } from 'bun:test';
import { CHAT_COMMANDS, handleCommand } from './command-handler';
import {
  operator,
  makeWorkflowRun,
  mockGetActiveWorkflowRun,
  restoreSpies,
  baseConversation,
  resetCommandHandlerMocks,
} from './commands/test-harness';

describe('CommandHandler', () => {
  beforeEach(resetCommandHandlerMocks);

  // Clean up spies after all tests in this file to prevent contamination
  afterAll(() => {
    restoreSpies();
  });

  test('the router accepts exactly the shipped chat commands', () => {
    // An independent baseline: adding or removing a chat command is a deliberate edit here.
    expect(CHAT_COMMANDS.map(c => c.name).sort()).toEqual([
      'detach-project',
      'help',
      'reset',
      'setproject',
      'status',
    ]);
  });

  describe('handleCommand', () => {
    describe('unknown command', () => {
      test('should return error for unknown command', async () => {
        const result = await handleCommand(
          baseConversation,
          '/unknown',
          operator,
          unusedOperatorDeps
        );
        expect(result.success).toBe(false);
        expect(result.message).toContain('Unknown command');
        expect(result.message).toContain('/help');
      });
    });

    test('/status names the CLI command that cancels the active run', async () => {
      mockGetActiveWorkflowRun.mockResolvedValueOnce(
        makeWorkflowRun({ id: 'wf-active', workflow_name: 'investigate', user_message: 'x' })
      );
      const result = await handleCommand(baseConversation, '/status', operator, unusedOperatorDeps);
      expect(result.message).toContain('`archon workflow cancel --run wf-active`');
    });
  });
});
