// @archon-test-isolated
import { describe, test, expect, beforeEach, afterAll } from 'bun:test';
import { CHAT_COMMANDS, handleCommand } from './command-handler';
import {
  operator,
  EMPTY_DASHBOARD_COUNTS,
  makeConversation,
  makeWorkflowRun,
  makeDashboardRun,
  mockGetActiveWorkflowRun,
  mockListDashboardRuns,
  mockGetWorkflowRun,
  mockFindWorkflowRunsByIdPrefix,
  spyDiscoverWorkflows,
  restoreSpies,
  stubWorkflowCodebase,
  baseConversation,
  approveConversation,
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
      'commands',
      'detach-project',
      'help',
      'init',
      'register-project',
      'remove-project',
      'reset',
      'setproject',
      'status',
      'update-project',
      'workflow',
      'worktree',
    ]);
  });

  describe('handleCommand', () => {
    describe('unknown command', () => {
      test('should return error for unknown command', async () => {
        const result = await handleCommand(baseConversation, '/unknown', operator);
        expect(result.success).toBe(false);
        expect(result.message).toContain('Unknown command');
        expect(result.message).toContain('/help');
      });
    });

    describe('command suggestions use the surface spelling', () => {
      // Mirrors the Slack adapter: its registered slash command is `/archon-workflow`.
      const slack = { formatWorkflowCommand: (command: string) => `/archon-workflow ${command}` };
      const projectConversation = makeConversation({
        ...baseConversation,
        codebase_id: 'codebase-123',
      });

      /** Every suggestion is spelled for Slack; none is the bare chat grammar. */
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
        '/workflow resume',
        '/workflow abandon',
        '/workflow approve',
        '/workflow reject',
        '/workflow respond',
        '/workflow reset-sessions',
      ]) {
        test(`${command} reply`, async () => {
          const result = await handleCommand(projectConversation, command, operator, slack);
          expectSlackSpelling(result.message);
        });
      }

      test('/workflow run with an unknown workflow', async () => {
        spyDiscoverWorkflows?.mockResolvedValue({ workflows: [], errors: [] });
        const result = await handleCommand(
          projectConversation,
          '/workflow run nope',
          operator,
          slack
        );
        expectSlackSpelling(result.message);
      });

      test('/status with an active workflow', async () => {
        mockGetActiveWorkflowRun.mockResolvedValueOnce(
          makeWorkflowRun({ id: 'wf-active', workflow_name: 'investigate', user_message: 'x' })
        );
        const result = await handleCommand(baseConversation, '/status', operator, slack);
        expectSlackSpelling(result.message);
      });

      test('/workflow status with runs needing action', async () => {
        mockListDashboardRuns.mockResolvedValueOnce({
          runs: [
            makeDashboardRun({ id: 'run-live', status: 'running' }),
            makeDashboardRun({
              id: 'run-attention',
              status: 'paused',
              metadata: {
                wait: {
                  owner: 'node',
                  nodeId: 'rerun-ci',
                  kind: 'attention',
                  waitingSince: '2026-08-31T10:00:00.000Z',
                  message: 'Re-run the check.',
                },
              },
            }),
            makeDashboardRun({
              id: 'run-approval',
              status: 'paused',
              metadata: { approval: { nodeId: 'gate', message: 'Approve?' } },
            }),
          ],
          total: 3,
          counts: { ...EMPTY_DASHBOARD_COUNTS, all: 3, running: 1, paused: 2 },
        });
        const result = await handleCommand(baseConversation, '/workflow status', operator, slack);
        expectSlackSpelling(result.message);
        expect(result.message).toContain('/archon-workflow resume run-attention');
        expect(result.message).toContain('/archon-workflow approve run-approval');
        expect(result.message).toContain('/archon-workflow cancel <id>');
      });

      test('/workflow cancel refused with no owner answering', async () => {
        const orphan = makeWorkflowRun({
          id: 'wf-orphan',
          status: 'running' as const,
          user_message: 'x',
          last_activity_at: new Date(),
        });
        mockGetActiveWorkflowRun.mockResolvedValueOnce(orphan);
        mockGetWorkflowRun.mockResolvedValueOnce(orphan);
        const result = await handleCommand(
          projectConversation,
          '/workflow cancel',
          operator,
          slack
        );
        expect(result.success).toBe(false);
        expect(result.message).toContain('Abandon it: `/archon-workflow abandon wf-orphan`');
        expectSlackSpelling(result.message);
      });

      test('an approval whose continuation cannot be resolved', async () => {
        const run = makeWorkflowRun({
          id: 'run-gate',
          workflow_name: 'gated-wf',
          status: 'paused' as const,
          user_message: 'x',
          metadata: { approval: { type: 'approval', nodeId: 'review', message: 'Approve?' } },
          last_activity_at: new Date(),
        });
        mockGetWorkflowRun.mockResolvedValueOnce(run).mockResolvedValueOnce(null);
        const result = await handleCommand(
          approveConversation,
          '/workflow approve run-gate',
          operator,
          slack
        );
        expect(result.message).toContain('could not be continued');
        expect(result.message).toContain('/archon-workflow resume run-gate');
        expectSlackSpelling(result.message);
      });

      // The child-run redirect is built by core, which has no surface. #3488: it used
      // to reach Slack as the raw chat grammar the operations wrote.
      // Each verb reports through its own catch block, so each is asserted.
      for (const { args, redirect } of [
        { args: 'approve parent-stuck', redirect: 'approve child-77' },
        { args: 'reject parent-stuck', redirect: 'reject child-77' },
        { args: 'respond parent-stuck approve', redirect: 'approve child-77' },
      ]) {
        test(`/workflow ${args} on a parent blocked on a sub-run`, async () => {
          const parent = makeWorkflowRun({
            id: 'parent-stuck',
            codebase_id: projectConversation.codebase_id,
            status: 'paused' as const,
            user_message: 'x',
            metadata: {
              approval: {
                nodeId: 'sub',
                message: 'waiting on sub-run',
                type: 'child_workflow',
                childRunId: 'child-77',
              },
            },
          });
          mockFindWorkflowRunsByIdPrefix.mockResolvedValueOnce([parent]);
          mockGetWorkflowRun.mockResolvedValueOnce(parent);
          const result = await handleCommand(
            projectConversation,
            `/workflow ${args}`,
            operator,
            slack
          );
          expect(result.success).toBe(false);
          expect(mockFindWorkflowRunsByIdPrefix).toHaveBeenCalledWith(
            parent.id,
            projectConversation.codebase_id
          );
          expect(result.message).toContain(`/archon-workflow ${redirect}`);
          expectSlackSpelling(result.message);
        });
      }

      test('a surface without its own spelling keeps /workflow', async () => {
        const result = await handleCommand(projectConversation, '/workflow invalid', operator, {});
        expect(result.message).toContain('/workflow status');
        expect(result.message).not.toContain('/archon-workflow');
      });
    });
  });
});
