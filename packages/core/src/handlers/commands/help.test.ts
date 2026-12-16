// @archon-test-isolated
import { describe, test, expect, beforeEach, afterAll } from 'bun:test';
import { CHAT_COMMANDS, handleCommand } from '../command-handler';
import { WORKFLOW_SUBCOMMANDS } from './workflow';
import { REMOVED_CHAT_COMMANDS, REMOVED_WORKFLOW_SUBCOMMANDS } from './removed';
import { helpCommand } from './help';
import { CLI_WORKFLOW_SURFACE } from '@archon/workflows/deps';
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
        expect(result.message).toContain('/status');
      });

      test('lists no removed command, and names the CLI and Web UI for run control', async () => {
        const { message } = await handleCommand(baseConversation, '/help', operator);

        for (const removed of REMOVED_WORKFLOW_SUBCOMMANDS) {
          expect(message).not.toContain(`/workflow ${removed.name}`);
        }
        for (const removed of REMOVED_CHAT_COMMANDS) {
          expect(message).not.toContain(`/${removed.name}`);
        }
        expect(message).toContain('`archon workflow cancel --run <run-id>`');
        expect(message).toContain('`archon isolation list`');
        // A command that takes the conversation's id names this conversation's.
        expect(message).toContain(
          '`archon workflow reset-sessions --workflow <name> --scope conv-123`'
        );
        expect(message).toContain('Web UI');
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
          '`/workflow run <name> [message]`',
          '`/update-project <id|name> <new-path>`',
          '`/init`',
          '`/commands`',
        ]) {
          expect(message).toContain(syntax);
        }
      });

      test('in CLI chat, lists chat commands in the chat grammar archon chat accepts', async () => {
        const { message } = await handleCommand(
          baseConversation,
          '/help',
          operator,
          CLI_WORKFLOW_SURFACE
        );

        expect(message).toContain('`/workflow reload`');
        expect(message).toContain('`/workflow list` or `/workflow ls`');
      });

      test('shows a command in the workflows group under its own name', () => {
        const { message } = helpCommand(
          { formatWorkflowChatCommand: c => `/archon-workflow ${c}` },
          [{ name: 'workflow-catalog', args: '<name>', summary: 'Browse', group: 'workflows' }],
          'conv-123'
        );

        expect(message).toContain('`/workflow-catalog <name>` — Browse');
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
