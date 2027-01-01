import type { DoctorHost } from '@archon/core/doctor/run';
import { hostForgeAccess } from '@archon/core/services/project-forge-access';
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
