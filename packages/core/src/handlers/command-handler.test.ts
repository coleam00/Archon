// @archon-test-isolated
import { unusedOperatorDeps } from '../test/operator-deps';
import { describe, test, expect, beforeEach, afterAll } from 'bun:test';
import { CHAT_COMMANDS, handleCommand } from './command-handler';
import {
  operator,
  makeConversation,
  makeWorkflowRun,
  mockGetActiveWorkflowRun,
  spyDiscoverWorkflows,
  restoreSpies,
  stubWorkflowCodebase,
  baseConversation,
  resetCommandHandlerMocks,
  replyText,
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
      'commands',
      'detach-project',
      'help',
      'init',
      'reset',
      'setproject',
      'status',
      'workflow',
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

    describe('removed commands', () => {
      // Every removed name, listed here and not read from `removed.ts`, so a dropped row or
      // a name turned back into an alias fails. `webUi`: the run page has a control for it.
      for (const { command, cli, webUi, assistant } of [
        { command: '/worktree list', cli: 'archon isolation list', webUi: false },
        { command: '/workflow status', cli: 'archon workflow status', webUi: false },
        { command: '/workflow get abc', cli: 'archon workflow get <run-id>', webUi: false },
        {
          command: '/workflow cancel abc',
          cli: 'archon workflow cancel --run <run-id>',
          webUi: true,
        },
        {
          command: '/workflow resume abc',
          cli: 'archon workflow resume --run <run-id>',
          webUi: true,
        },
        {
          command: '/workflow abandon --run abc',
          cli: 'archon workflow abandon --run <run-id>',
          webUi: true,
        },
        {
          command: '/workflow approve abc ok',
          cli: 'archon workflow answer --ref <ref>',
          webUi: true,
        },
        {
          command: '/workflow reject abc no',
          cli: 'archon workflow answer --ref <ref>',
          webUi: true,
        },
        {
          command: '/workflow respond abc ship',
          cli: 'archon workflow answer --ref <ref>',
          webUi: true,
        },
        {
          command: '/workflow reset-sessions deploy',
          // The reply names the conversation it was typed in, so the command runs as shown.
          cli: 'archon workflow reset-sessions --workflow <name> --scope conv-123',
          webUi: false,
          assistant: 'Ask the assistant',
        },
        {
          command: '/remove-project my-app',
          cli: 'archon project remove --project <id|name|key>',
          webUi: false,
          assistant: 'Ask the assistant',
        },
      ]) {
        test(`${command} is unknown and names ${cli}`, async () => {
          const result = await handleCommand(
            makeConversation({ ...baseConversation, codebase_id: 'codebase-123' }),
            command,
            operator,
            // Any operation a removed command reached would throw.
            unusedOperatorDeps
          );
          expect(result.success).toBe(false);
          expect(result.message).toContain(cli);
          expect(replyText(result).includes('Web UI')).toBe(webUi);
          if (assistant !== undefined) expect(result.message).toContain(assistant);
          expect(result.workflow).toBeUndefined();
        });
      }
    });

    describe('command suggestions use the surface spelling', () => {
      // Mirrors the Slack plugin: its registered slash command is `/archon-workflow`.
      const slack = {
        formatWorkflowChatCommand: (command: string) => `/archon-workflow ${command}`,
      };
      const projectConversation = makeConversation({
        ...baseConversation,
        codebase_id: 'codebase-123',
      });

      /** Every chat command is spelled for Slack; none is the bare chat grammar. */
      function expectSlackSpelling(message: string): void {
        expect(message).toContain('/archon-workflow ');
        expect(message.replaceAll('/archon-workflow ', '')).not.toContain('/workflow ');
      }

      beforeEach(() => {
        stubWorkflowCodebase();
      });

      for (const command of [
        '/help',
        '/workflow invalid',
        '/workflow run',
        '/workflow reset-sessions',
      ]) {
        test(`${command} reply`, async () => {
          const result = await handleCommand(
            projectConversation,
            command,
            operator,
            unusedOperatorDeps,
            slack
          );
          expectSlackSpelling(replyText(result));
        });
      }

      test('/workflow run with an unknown workflow', async () => {
        spyDiscoverWorkflows?.mockResolvedValue({ workflows: [], errors: [] });
        const result = await handleCommand(
          projectConversation,
          '/workflow run nope',
          operator,
          unusedOperatorDeps,
          slack
        );
        expectSlackSpelling(replyText(result));
      });

      test('a removed verb names its chat spelling and the CLI command', async () => {
        const result = await handleCommand(
          projectConversation,
          '/workflow resume abc',
          operator,
          unusedOperatorDeps,
          slack
        );
        expect(result.message).toContain('Unknown command: /archon-workflow resume');
        expect(result.message).toContain('archon workflow resume --run <run-id>');
      });

      test('/status names the CLI command that cancels the active run', async () => {
        mockGetActiveWorkflowRun.mockResolvedValueOnce(
          makeWorkflowRun({ id: 'wf-active', workflow_name: 'investigate', user_message: 'x' })
        );
        const result = await handleCommand(
          baseConversation,
          '/status',
          operator,
          unusedOperatorDeps,
          slack
        );
        expect(result.message).toContain('`archon workflow cancel --run wf-active`');
        expect(result.message).not.toContain('/archon-workflow cancel');
      });

      test('a surface without its own spelling keeps /workflow', async () => {
        const result = await handleCommand(
          projectConversation,
          '/workflow invalid',
          operator,
          unusedOperatorDeps,
          {}
        );
        expect(result.message).toContain('/workflow list');
        expect(result.message).not.toContain('/archon-workflow');
      });
    });
  });
});
