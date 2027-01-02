/**
 * How the operations on the install's home (`archon home backup`, `backups`, `restore`, `compact`,
 * `recreate-tables` and `doctor`) read as CLI text. The commands are the operator table's
 * (`./operator-operations`).
 */
import type { databaseOperationEntries } from '@archon/core/operations/database-operations';
import type {
  BackupHomeResult,
  homeBackupOperationEntries,
  ListBackupsResult,
} from '@archon/core/operations/home-backup';
import type { homeCompactOperationEntries } from '@archon/core/operations/home-compact';
import type {
  homeRestoreOperationEntries,
  RestoreHomeResult,
} from '@archon/core/operations/home-restore';
import type { installHealthOperationEntries } from '@archon/core/operations/install-health-operation';
import { OPERATION_EXITS } from '../utils/exit-codes';
import { doctorText } from './doctor-text';
import type { OperationText } from './operator-operations';
import { formatBytes } from './run-cleanup-operation-text';

/** What the home holds that a backup of it does not: files it could not copy, and unknown entries. */
function notCopiedLines({
  notHeld,
  unclassified,
}: Pick<BackupHomeResult, 'notHeld' | 'unclassified'>): string[] {
  return [
    ...notHeld.map(({ path, reason }) => `  ${path}: ${reason}`),
    ...(unclassified.length === 0
      ? []
      : [`Not copied, because Archon does not know them: ${unclassified.join(', ')}`]),
  ];
}

function createText(result: BackupHomeResult): string {
  const { path, database, files, notHeld } = result;
  return [
    ...(notHeld.length === 0
      ? []
      : [`The backup is incomplete: it does not hold ${String(notHeld.length)} file(s).`]),
    ...notCopiedLines(result),
    `Backup: ${path}`,
    `Holds the database (${formatBytes(database.bytes)}) and ${String(files.length)} file(s) and folder(s) of the home.`,
  ].join('\n');
}

function listedLines(backup: ListBackupsResult['backups'][number]): string[] {
  const { path, takenAt, engineVersion, database, files, notHeld } = backup;
  const missing = [
    ...(database.present ? [] : ['the database']),
    ...files.filter(file => !file.present).map(file => file.name),
  ];
  const bytes = files.reduce((total, file) => total + file.bytes, database.bytes);
  const complete = missing.length === 0 && notHeld.length === 0;
  return [
    path,
    `Taken ${takenAt} by Archon ${engineVersion}, ${formatBytes(bytes)}, ${complete ? 'complete' : 'incomplete'}`,
    ...(missing.length === 0 ? [] : [`Missing or changed since: ${missing.join(', ')}`]),
    ...(notHeld.length === 0 ? [] : ['Could not be copied when it was taken:']),
    ...notCopiedLines(backup),
  ].map((line, index) => (index === 0 ? line : `  ${line}`));
}

function listText({ backups, unreadable }: ListBackupsResult): string {
  return [
    ...(backups.length === 0 ? ['No backup found.'] : backups.flatMap(listedLines)),
    ...(unreadable.length === 0 ? [] : ['Not a backup that can be read:']),
    ...unreadable.map(({ name, reason }) => `  ${name}: ${reason}`),
  ].join('\n');
}

/** What the restored store records that the operator must settle before work goes on. */
function restoredStoreLines({ hold, runs }: RestoreHomeResult['restoredStore']): string[] {
  return [
    ...(runs.live.length === 0
      ? []
      : [
          'The restored store records these runs as live, but their processes are gone. End each one, which also deletes uncommitted files in its worktree:',
          ...runs.live.map(id => `  archon workflow abandon --run ${id}`),
        ]),
    ...(runs.paused === 0
      ? []
      : [
          `${String(runs.paused)} paused run(s) stay paused, as when the backup was taken. See them with: archon workflow status --all`,
        ]),
    ...(hold === null
      ? []
      : [
          `The backup carried an install hold, set by ${hold.setBy} at ${hold.setAt}, so no new run starts. Withdraw it with: archon hold withdraw --install`,
        ]),
  ];
}

function restoreText(result: RestoreHomeResult): string {
  const { backup, takenAt, fromHome, database, files, external, replaced, restoredStore } = result;
  return [
    `Restored ${backup}, taken ${takenAt} from ${fromHome}.`,
    `Put back the database (${formatBytes(database.bytes)})${files.length === 0 ? '.' : ' and:'}`,
    ...files.map(({ path }) => `  ${path}`),
    ...external.map(({ name, path, restored, reason }) =>
      restored
        ? `Put back ${name} outside the home: ${path}`
        : `Did not put back ${name} (${path})${reason === undefined ? '' : `: ${reason}`}`
    ),
    replaced === null
      ? 'It replaced nothing.'
      : `What it replaced is kept, not deleted: ${replaced}`,
    ...restoredStoreLines(restoredStore),
  ].join('\n');
}

type HomeEntries = typeof homeBackupOperationEntries &
  typeof homeRestoreOperationEntries &
  typeof homeCompactOperationEntries &
  typeof databaseOperationEntries &
  typeof installHealthOperationEntries;

/** What each home operation prints. */
export const HOME_OPERATION_TEXT: {
  [Name in keyof HomeEntries]: OperationText<HomeEntries[Name], Name>;
} = {
  backupCreate: { text: async result => createText(result) },
  backupList: { text: async result => listText(result) },
  backupRestore: { text: async result => restoreText(result) },
  backupCompact: {
    text: async ({ database, before, after }) =>
      `Compacted ${database}: ${formatBytes(before.bytes)} before, ${formatBytes(after.bytes)} after.`,
  },
  databaseRecreateTables: { text: async ({ message }) => message },
  installHealth: {
    text: async report => `Archon ${report.version}\n\n${doctorText(report)}`,
    exitCode: ({ healthy }) => (healthy ? 0 : OPERATION_EXITS.installHealth.unhealthy.code),
  },
};
