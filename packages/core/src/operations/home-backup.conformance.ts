/**
 * The backup operations' conformance fixtures: every surface (core called directly, the CLI,
 * HTTP) runs them through its own transport, from `runOperatorConformance`, and must return
 * the same result, or the same refusal, for the same input.
 */
import { describe, expect, test } from 'bun:test';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { removeServerRecord, writeServerRecord } from '@archon/paths/server-discovery';
import { trackTempRoots } from '@archon/paths/test-utils';
import type { BackupHomeResult, ListBackupsResult } from './home-backup';
import type { ConformanceHost } from './operation.conformance';

/** The backup operations' fixtures, over the install `host` opens. */
export function homeBackupConformance(host: ConformanceHost): void {
  describe('backup operations', () => {
    const { call } = host;
    const track = trackTempRoots();
    const destination = async (): Promise<string> =>
      track(await mkdtemp(join(tmpdir(), 'archon-backup-conformance-')));

    test('backs up the database and the operator files outside the home, and lists the backup', async () => {
      await writeFile(join(host.home, 'config.yaml'), 'defaultAssistant: claude\n');
      await writeFile(join(host.home, 'credential-key'), 'conformance-key', { mode: 0o600 });
      const to = await destination();
      const backedUp = await call('backupCreate', { to });
      expect(backedUp.ok).toBe(true);
      const result = (backedUp as { result: BackupHomeResult }).result;
      expect(result.database.quickCheck).toBe('ok');
      expect(result.files.map(file => file.name)).toEqual(
        expect.arrayContaining(['config.yaml', 'credential-key'])
      );

      const listed = await call('backupList', { from: to });
      expect(listed.ok).toBe(true);
      const { backups, unreadable } = (listed as { result: ListBackupsResult }).result;
      expect(unreadable).toEqual([]);
      expect(backups.map(backup => backup.path)).toEqual([result.path]);
      expect(backups[0]?.files).toEqual(result.files.map(file => ({ ...file, present: true })));
    });

    test('refuses a destination inside the home unless the caller says so on purpose', async () => {
      const to = join(host.home, 'backups');
      expect(await call('backupCreate', { to })).toMatchObject({
        ok: false,
        refusal: { code: 'destination_inside_home' },
      });
      expect(await call('backupCreate', { to, insideHome: true })).toMatchObject({ ok: true });
    });

    test('refuses a relative destination', async () => {
      expect(await call('backupCreate', { to: 'backups' })).toMatchObject({
        ok: false,
        refusal: { code: 'input_invalid' },
      });
    });

    test('refuses to list a directory that does not exist', async () => {
      expect(
        await call('backupList', { from: join(await destination(), 'missing') })
      ).toMatchObject({ ok: false, refusal: { code: 'destination_missing' } });
    });
  });

  // Refusals only: a restore that runs swaps the store this suite's connection holds.
  describe('restore refusals', () => {
    const { call } = host;
    const track = trackTempRoots();
    const refusal = async (backup: string) => {
      const outcome = await call('backupRestore', { backup });
      return outcome.ok ? undefined : outcome.refusal.code;
    };

    test('refuses a relative backup path', async () => {
      expect(await refusal('archon-backup-x')).toBe('input_invalid');
    });

    test('refuses a backup that is not there, does not read, or is missing a file', async () => {
      const from = track(await mkdtemp(join(tmpdir(), 'archon-restore-conformance-')));
      expect(await refusal(join(from, 'archon-backup-missing'))).toBe('backup_missing');
      const unreadable = join(from, 'archon-backup-unreadable');
      await mkdir(unreadable);
      await writeFile(join(unreadable, 'manifest.json'), '{ not json');
      expect(await refusal(unreadable)).toBe('backup_unreadable');

      const backedUp = await call('backupCreate', { to: from });
      if (!backedUp.ok) throw new Error(backedUp.refusal.message);
      const { path } = backedUp.result as BackupHomeResult;
      await rm(join(path, 'archon.db'));
      expect(await call('backupRestore', { backup: path })).toMatchObject({
        ok: false,
        refusal: { code: 'backup_incomplete', missing: ['archon.db'] },
      });
    });

    test('refuses while a server holds the store, naming the server, then the runs its store records', async () => {
      const backedUp = await call('backupCreate', {
        to: track(await mkdtemp(join(tmpdir(), 'archon-restore-conformance-'))),
      });
      if (!backedUp.ok) throw new Error(backedUp.refusal.message);
      const { path } = backedUp.result as BackupHomeResult;
      // This process stands for the server: over HTTP it is the one serving the call.
      writeServerRecord(
        {
          pid: process.pid,
          port: 3090,
          host: '127.0.0.1',
          version: 'conformance',
          startedAt: new Date().toISOString(),
          storeId: 'conformance',
        },
        host.home
      );
      try {
        expect(await call('backupRestore', { backup: path })).toMatchObject({
          ok: false,
          refusal: { code: 'server_running', pid: process.pid, port: 3090 },
        });
      } finally {
        removeServerRecord(process.pid, host.home);
      }
      // With no record, restore reads the runs through the connection the surface holds open,
      // names the live one, and leaves that connection open.
      const run = await host.store.createWorkflowRun({
        workflow_name: 'restore-conformance',
        user_message: '',
      });
      try {
        const outcome = await call('backupRestore', { backup: path });
        expect(outcome.ok).toBe(false);
        expect(!outcome.ok && outcome.refusal).toMatchObject({
          code: 'runs_live',
          runs: expect.arrayContaining([{ runId: run.id, state: 'live' }]),
        });
        expect((await host.store.getWorkflowRun(run.id))?.status).toBe('pending');
      } finally {
        await host.store.claimPendingWorkflowRun(run.id);
        await host.store.completeWorkflowRun(run.id, { duration_ms: 1 });
      }
    });
  });

  // Refusals only, as for restore: this suite's own connection holds the store.
  describe('compact refusals', () => {
    const { call } = host;

    test('refuses while a server holds the store, naming the server, then the runs its store records', async () => {
      writeServerRecord(
        {
          pid: process.pid,
          port: 3090,
          host: '127.0.0.1',
          version: 'conformance',
          startedAt: new Date().toISOString(),
          storeId: 'conformance',
        },
        host.home
      );
      try {
        expect(await call('backupCompact', {})).toMatchObject({
          ok: false,
          refusal: { code: 'server_running', pid: process.pid, port: 3090 },
        });
      } finally {
        removeServerRecord(process.pid, host.home);
      }
      const run = await host.store.createWorkflowRun({
        workflow_name: 'compact-conformance',
        user_message: '',
      });
      try {
        const outcome = await call('backupCompact', {});
        expect(outcome.ok).toBe(false);
        expect(!outcome.ok && outcome.refusal).toMatchObject({
          code: 'runs_live',
          runs: expect.arrayContaining([{ runId: run.id, state: 'live' }]),
        });
        expect((await host.store.getWorkflowRun(run.id))?.status).toBe('pending');
      } finally {
        await host.store.claimPendingWorkflowRun(run.id);
        await host.store.completeWorkflowRun(run.id, { duration_ms: 1 });
      }
    });
  });
}
