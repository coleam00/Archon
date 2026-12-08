// @archon-test-isolated
import { describe, test, expect, beforeEach, afterAll } from 'bun:test';
import { CHAT_COMMANDS, handleCommand } from '../command-handler';
import { WORKFLOW_SUBCOMMANDS } from './workflow';
import {
  operator,
  mockGetCodebaseCommands,
  restoreSpies,
  baseConversation,
  resetCommandHandlerMocks,
} from './test-harness';

describe('CommandHandler', () => {
  beforeEach(resetCommandHandlerMocks);

  // Clean up spies after all tests in this file to prevent contamination
  afterAll(() => {
    restoreSpies();
  });

  describe('handleCommand', () => {
    describe('/help', () => {
      test('should return help message', async () => {
        const result = await handleCommand(baseConversation, '/help', operator);
        expect(result.success).toBe(true);
        expect(result.message).toContain('Archon Orchestrator');
        expect(result.message).toContain('/workflow list');
        expect(result.message).toContain(
          '/workflow resume <id>` — Resume a failed, paused or killed run'
        );
        expect(result.message).toContain('/status');
      });

      test('names every routed command and every /workflow verb', async () => {
        const { message } = await handleCommand(baseConversation, '/help', operator);

        for (const command of CHAT_COMMANDS) {
          expect(message).toContain(`\`/${command.name}`);
        }
        for (const subcommand of WORKFLOW_SUBCOMMANDS) {
          for (const verb of [subcommand.name, ...(subcommand.aliases ?? [])]) {
            expect(message).toContain(`\`/workflow ${verb}`);
          }
        }
      });

      test('shows each command with the arguments it takes', async () => {
        const { message } = await handleCommand(baseConversation, '/help', operator);

        for (const syntax of [
          '`/workflow <subcommand>`',
          '`/workflow list` or `/workflow ls`',
          '`/workflow reload`',
          '`/workflow cancel [id]`',
          '`/workflow respond <id> <decision> [text]`',
          '`/register-project <name> <path>`',
          '`/worktree <create|list|remove|cleanup|orphans>`',
          '`/init`',
          '`/commands`',
        ]) {
          expect(message).toContain(syntax);
        }
      });

      test('in CLI chat, spells only the verbs the CLI routes as `archon workflow`', async () => {
        const cli = {
          formatWorkflowCommand: (command: string) =>
            command.startsWith('reload') || command.startsWith('ls')
              ? undefined
              : `archon workflow ${command}`,
        };
        const { message } = await handleCommand(baseConversation, '/help', operator, cli);

        expect(message).toContain('`archon workflow cancel [id]`');
        expect(message).toContain('`archon workflow list` or `/workflow ls`');
        expect(message).toContain('`/workflow reload`');
        expect(message).not.toContain('archon workflow reload');
      });
    });

    describe('/commands', () => {
      test('should return error without codebase', async () => {
        const result = await handleCommand(baseConversation, '/commands', operator);
        expect(result.success).toBe(false);
        expect(result.message).toContain('No codebase');
      });

      test('should list registered commands', async () => {
        const conversation = { ...baseConversation, codebase_id: 'cb-123' };
        mockGetCodebaseCommands.mockResolvedValue({
          plan: { path: '.claude/commands/plan.md', description: 'Plan command' },
          execute: { path: '.claude/commands/execute.md', description: 'Execute command' },
        });

        const result = await handleCommand(conversation, '/commands', operator);
        expect(result.success).toBe(true);
        expect(result.message).toContain('plan');
        expect(result.message).toContain('execute');
      });

      test('should show message when no commands registered', async () => {
        const conversation = { ...baseConversation, codebase_id: 'cb-123' };
        mockGetCodebaseCommands.mockResolvedValue({});

        const result = await handleCommand(conversation, '/commands', operator);
        expect(result.success).toBe(true);
        expect(result.message).toContain('No commands registered');
      });

      test('should handle commands as JSON string from SQLite', async () => {
        const conversation = { ...baseConversation, codebase_id: 'cb-123' };
        mockGetCodebaseCommands.mockResolvedValue({
          plan: { path: '.claude/commands/plan.md', description: 'Plan command' },
        });

        const result = await handleCommand(conversation, '/commands', operator);
        expect(result.success).toBe(true);
        expect(result.message).toContain('plan');
        expect(result.message).not.toContain('undefined');
      });
    });
  });
});
