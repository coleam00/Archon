/**
 * What the backup operations (`./home-backup`, `./home-restore`) read of the install they run
 * in, and how the CLI and the server hand it to them. It lives apart from the operations so a
 * surface builds its deps without importing an operation's module: surfaces reach the
 * operations only through the operator table.
 */
import type { ArchonStoreKind } from '@archon/paths';
import { loadOpenedStoreKind } from '../config/store-selection';

/** What the backup operations read of the install they run in. */
export interface HomeBackupDeps {
  install: {
    /** The engine version a backup records as having taken it. */
    engineVersion: string;
    storeKind(): Promise<ArchonStoreKind>;
    now(): Date;
  };
}

/** The install as the server and the CLI hand it to the backup operations. */
export function homeBackupInstall(engineVersion: string): HomeBackupDeps['install'] {
  return { engineVersion, storeKind: loadOpenedStoreKind, now: () => new Date() };
}
