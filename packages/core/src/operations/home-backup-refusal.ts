/**
 * Why a home backup, restore or compact was refused. A module of its own, so the CLI's help can
 * print the two its backup schedule shares without loading an operation.
 */
import { z } from 'zod';
import { inputInvalidRefusalSchema, refusalSet } from './operation';
import { notPermittedRefusalSchema, notPermittedRefusals } from './run-authorization';

export const homeBackupRefusalSchema = z.discriminatedUnion('code', [
  /** Only the operator or an admin may: a backup copies the install's secrets. */
  notPermittedRefusalSchema,
  z.object({
    code: z.literal('store_not_copyable'),
    message: z.string(),
    store: z.enum(['postgresql', 'files']),
  }),
  z.object({ code: z.literal('store_absent'), message: z.string() }),
  z.object({ code: z.literal('destination_inside_home'), message: z.string() }),
  z.object({ code: z.literal('destination_missing'), message: z.string() }),
  z.object({ code: z.literal('copy_failed'), message: z.string(), verdict: z.string().optional() }),
  z.object({ code: z.literal('backup_missing'), message: z.string() }),
  z.object({ code: z.literal('backup_unreadable'), message: z.string(), reason: z.string() }),
  z.object({
    code: z.literal('backup_incomplete'),
    message: z.string(),
    missing: z.array(z.string()),
  }),
  z.object({
    code: z.literal('server_running'),
    message: z.string(),
    pid: z.number(),
    port: z.number(),
  }),
  z.object({
    code: z.literal('waker_may_run'),
    message: z.string(),
    record: z.enum(['store', 'job', 'once', 'watch', 'unreadable']),
    path: z.string().optional(),
  }),
  z.object({
    code: z.literal('install_held'),
    message: z.string(),
    setBy: z.string(),
    setAt: z.string(),
  }),
  z.object({
    code: z.literal('runs_live'),
    message: z.string(),
    runs: z.array(z.object({ runId: z.string(), state: z.enum(['live', 'waiting']) })),
  }),
  z.object({ code: z.literal('store_in_use'), message: z.string() }),
  z.object({ code: z.literal('store_unreadable'), message: z.string(), reason: z.string() }),
  z.object({
    code: z.literal('store_not_compactable'),
    message: z.string(),
    store: z.enum(['postgresql', 'files']),
  }),
  z.object({
    code: z.literal('disk_insufficient'),
    message: z.string(),
    freeBytes: z.number(),
    neededBytes: z.number(),
  }),
  inputInvalidRefusalSchema,
]);
export type BackupRefusal = z.infer<typeof homeBackupRefusalSchema>;

export const backupRefusals = refusalSet({
  name: 'BackupRefusal',
  schema: homeBackupRefusalSchema,
  byCode: {
    ...notPermittedRefusals,
    store_not_copyable: {
      kind: 'conflict',
      meaning:
        "The install's store is PostgreSQL or the file store, which Archon cannot copy or replace consistently. store says which; back up PostgreSQL with its own tools.",
    },
    store_absent: {
      kind: 'conflict',
      meaning: 'The install has no database yet, so there is nothing to back up or compact.',
    },
    copy_failed: {
      kind: 'failed',
      meaning:
        'The database copy failed or did not pass its check, so it was discarded. A restore changed nothing in the home. verdict is what the check reported, when it ran.',
    },
    destination_inside_home: {
      kind: 'invalid',
      meaning:
        'The destination is inside the Archon home, where deleting the home would delete the backup too, or inside something the backup copies. Choose a directory outside the home; insideHome allows only the first.',
    },
    destination_missing: {
      kind: 'unknown',
      meaning: 'The directory to list does not exist.',
    },
    backup_missing: {
      kind: 'unknown',
      meaning: 'There is no directory at the backup path.',
    },
    backup_unreadable: {
      kind: 'invalid',
      meaning: 'The directory is not a backup, or its manifest cannot be read. reason says which.',
    },
    backup_incomplete: {
      kind: 'conflict',
      meaning:
        'Parts of the backup are missing or differ from its manifest, so nothing was restored. missing lists them.',
    },
    server_running: {
      kind: 'conflict',
      meaning:
        'The Archon server runs for this home and holds its store. Stop it, then try again after the wait the message gives.',
    },
    waker_may_run: {
      kind: 'conflict',
      meaning:
        'A waker may still open the store. record says what shows it, and the message says how to rule it out.',
    },
    install_held: {
      kind: 'conflict',
      meaning:
        'The install hold is set, and whether the process that set it still runs cannot be told. If none does, withdraw the hold and try again.',
    },
    runs_live: {
      kind: 'conflict',
      meaning:
        'The store records runs as live or waiting on a hold, and runs lists them. Wait for them to end, or abandon a run whose process is gone.',
    },
    store_in_use: {
      kind: 'conflict',
      meaning:
        'A process that no record names has the store open. Stop every Archon process that uses this home, then try again.',
    },
    store_unreadable: {
      kind: 'conflict',
      meaning:
        'The current store cannot be opened, so whether it records live runs is not known. reason gives the error, and the message says how to go on.',
    },
    store_not_compactable: {
      kind: 'conflict',
      meaning:
        "The install's store is PostgreSQL or the file store, which Archon does not compact. store says which.",
    },
    disk_insufficient: {
      kind: 'conflict',
      meaning:
        "The home's volume has less free space (freeBytes) than the rewrite needs (neededBytes). Free some space, then try again.",
    },
  },
});

export const { refuse } = backupRefusals;
