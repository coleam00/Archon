// @archon-test-isolated
import { describe, test, expect, beforeEach, afterAll } from 'bun:test';
import { CHAT_COMMANDS, handleCommand } from '../command-handler';
import { WORKFLOW_SUBCOMMANDS, usageOf } from './workflow';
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

      test('lists every routed command and every /workflow subcommand with its usage', async () => {
        const { message } = await handleCommand(baseConversation, '/help', operator);

        // `/workflow` is shown through its subcommands, checked below.
        for (const command of CHAT_COMMANDS.filter(c => c.name !== 'workflow')) {
          const usage = 'args' in command ? `/${command.name} ${command.args}` : `/${command.name}`;
          expect(message).toContain(`\`${usage}\` — ${command.summary}`);
        }
        for (const subcommand of WORKFLOW_SUBCOMMANDS) {
          expect(message).toContain(`\`/workflow ${usageOf(subcommand)}\` — ${subcommand.summary}`);
        }
        for (const shown of [
          '/workflow respond <id> <decision> [text]',
          '/workflow reload',
          '/worktree',
          '/init',
          '/commands',
        ]) {
          expect(message).toContain(shown);
        }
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
