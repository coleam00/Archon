import { loadStoreSelection } from '@archon/core/config/store-selection';
import type { DoctorHost } from '@archon/core/doctor/run';
import { hostForgeAccess } from '@archon/core/services/project-forge-access';
import { FileStoreUnsupportedError } from '@archon/workflows/file-store';
import {
  createCliCommandHost,
  createCliStoreReader,
  createProjectCredentialEnv,
} from './command-host';

/** What the health checks read of the install from the CLI: `archon doctor` and `archon home doctor`. */
export const cliDoctorHost: DoctorHost = {
  readHolds: async () => (await createCliStoreReader()).listHolds(),
  openRecords: async () => {
    const { deps, records } = await createCliCommandHost();
    const { codebases, users } = records;
    return { codebases, users, getUserAiPrefs: deps.getUserAiPrefs };
  },
  forgeAccess: async () => ({
    ...hostForgeAccess(),
    credentialEnv: await createProjectCredentialEnv(),
  }),
};

/**
 * Refuses `archon home doctor` on a file store, as `archon doctor`'s route does: the checks would
 * create a database in an install that keeps files.
 */
export async function refuseDoctorOnFileStore(): Promise<void> {
  if ((await loadStoreSelection()) === 'files') throw new FileStoreUnsupportedError('home doctor');
}
