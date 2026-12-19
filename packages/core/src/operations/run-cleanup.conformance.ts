/**
 * The run cleanup operations' conformance fixtures: every surface (core called directly, the
 * CLI, HTTP, chat) lists without `yes` and removes nothing, removes with it, and returns the
 * same typed refusal. What each mode selects is the operations' unit tests' and the stores'
 * conformance to prove; these prove the surfaces carry it.
 */
import { describe, expect, test } from 'bun:test';
import { existsSync } from 'node:fs';
import { readFile, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import type { ConformanceHost } from './operation.conformance';

/** Far past any run another fixture writes, so a delete at this window removes only ours. */
const DAYS = 3650;

export function runCleanupConformance(host: ConformanceHost): void {
  describe('run cleanup operations', () => {
    /** A run that ended long before `DAYS` ago. */
    async function oldEndedRun(): Promise<string> {
      const run = await host.store.createWorkflowRun({
        workflow_name: 'cleanup-old',
        user_message: '',
        codebase_id: host.codebaseId,
      });
      await host.store.claimPendingWorkflowRun(run.id);
      await host.store.completeWorkflowRun(run.id, { duration_ms: 1 });
      const { getDatabaseType, pool } = await import('../db/connection');
      const old =
        getDatabaseType() === 'sqlite' ? '2000-01-01 00:00:00.000' : '2000-01-01T00:00:00.000Z';
      await pool.query(
        'UPDATE remote_agent_workflow_runs SET started_at = $2, active_phase_started_at = NULL, completed_at = $2 WHERE id = $1',
        [run.id, old]
      );
      return run.id;
    }

    test('runDeleteOld lists an old run without yes, and deletes it with yes', async () => {
      const runId = await oldEndedRun();
      const listed = await host.call('runDeleteOld', { days: DAYS });
      expect(listed).toMatchObject({
        ok: true,
        result: { days: DAYS, applied: false, runs: [{ id: runId, codebaseId: host.codebaseId }] },
      });
      expect(await host.store.getWorkflowRun(runId)).not.toBeNull();

      const deleted = await host.call('runDeleteOld', { days: DAYS, yes: true });
      expect(deleted).toMatchObject({
        ok: true,
        result: { applied: true, runs: [{ id: runId }], files: { failed: [] } },
      });
      expect(await host.store.getWorkflowRun(runId)).toBeNull();
    });

    test('runRemoveOrphanFiles lists without yes and removes nothing', async () => {
      expect(await host.call('runRemoveOrphanFiles', {})).toMatchObject({
        ok: true,
        result: { applied: false, scan: { orphans: [] } },
      });
    });

    test('runRetireFiles refuses retention_off while retention.days is false', async () => {
      const config = join(host.home, 'config.yaml');
      const before = existsSync(config) ? await readFile(config, 'utf8') : undefined;
      await writeFile(config, 'retention:\n  days: false\n');
      try {
        for (const input of [{}, { yes: true }]) {
          const outcome = await host.call('runRetireFiles', input);
          expect(outcome).toMatchObject({ ok: false, refusal: { code: 'retention_off' } });
        }
      } finally {
        if (before === undefined) await rm(config);
        else await writeFile(config, before);
      }
      // With retention on, the same call lists the pass.
      expect(await host.call('runRetireFiles', {})).toMatchObject({
        ok: true,
        result: { applied: false },
      });
    });
  });
}
