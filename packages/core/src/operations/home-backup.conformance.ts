/**
 * The backup operations' conformance fixtures: every surface (core called directly, the CLI,
 * HTTP) runs them through its own transport, from `runOperatorConformance`, and must return
 * the same result, or the same refusal, for the same input.
 */
import { describe, expect, test } from 'bun:test';
import { mkdtemp, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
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
      const backedUp = await call('backup', { to });
      expect(backedUp.ok).toBe(true);
      const result = (backedUp as { result: BackupHomeResult }).result;
      expect(result.database.quickCheck).toBe('ok');
      expect(result.files.map(file => file.name)).toEqual(
        expect.arrayContaining(['config.yaml', 'credential-key'])
      );

      const listed = await call('listBackups', { from: to });
      expect(listed.ok).toBe(true);
      const { backups, unreadable } = (listed as { result: ListBackupsResult }).result;
      expect(unreadable).toEqual([]);
      expect(backups.map(backup => backup.path)).toEqual([result.path]);
      expect(backups[0]?.files).toEqual(result.files.map(file => ({ ...file, present: true })));
    });

    test('refuses a destination inside the home unless the caller says so on purpose', async () => {
      const to = join(host.home, 'backups');
      expect(await call('backup', { to })).toMatchObject({
        ok: false,
        refusal: { code: 'destination_inside_home' },
      });
      expect(await call('backup', { to, 'inside-home': true })).toMatchObject({ ok: true });
    });

    test('refuses a relative destination', async () => {
      expect(await call('backup', { to: 'backups' })).toMatchObject({
        ok: false,
        refusal: { code: 'input_invalid' },
      });
    });

    test('refuses to list a directory that does not exist', async () => {
      expect(
        await call('listBackups', { from: join(await destination(), 'missing') })
      ).toMatchObject({ ok: false, refusal: { code: 'destination_missing' } });
    });
  });
}
