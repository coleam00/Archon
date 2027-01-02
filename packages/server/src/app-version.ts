import { readArchonVersion } from '@archon/git/archon-build';

/** The running server's version. */
export const appVersion = readArchonVersion();
