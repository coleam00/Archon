/**
 * Doctor command - Verifies the local Archon setup.
 *
 * Also invoked from the end of `archon setup`; the setup wizard discards the
 * return value so a doctor failure does not abort setup (the env file was
 * already written successfully).
 *
 * It runs the checks itself rather than through the operator table: it also checks the folder it
 * runs in, and it must report an install the table could not open.
 */
import type { DoctorReport } from '@archon/core/doctor/report';
import { type DoctorChecks, runDoctor } from '@archon/core/doctor/run';
import { cwdEnvStrip } from '@archon/paths/strip-cwd-env-boot';
import { BUNDLED_SKILL_FILES } from '../bundled-skill';
import { getArchonVersion } from '../utils/archon-version';
import { cliDoctorHost } from '../utils/doctor-host';
import type { PlainExit } from '../utils/exit-codes';
import { writeJsonLine } from '../utils/stdout';
import { doctorText } from './doctor-text';

/** The document `archon doctor --json` prints. */
export interface DoctorDocument extends Omit<DoctorReport, 'healthy'> {
  /** False exactly when doctor exits 1. */
  ok: boolean;
  /** The directory that was checked, where a command a message suggests is meant to be run. */
  directory: string;
}

export async function doctorCommand({
  json = false,
  // Injected so tests can drive the exit-code contract with synthetic checks.
  checks: injected,
}: {
  json?: boolean;
  checks?: DoctorChecks;
} = {}): Promise<PlainExit> {
  if (!json) console.log('archon doctor — verifying your setup\n');
  const directory = process.cwd();
  const report = await runDoctor(
    {
      host: cliDoctorHost,
      actor: { kind: 'operator' },
      env: process.env,
      version: await getArchonVersion(),
      folder: { cwd: directory, cwdEnvStrip, bundledSkillFiles: BUNDLED_SKILL_FILES },
    },
    injected
  );
  const { healthy: ok, version, checks } = report;
  if (json) await writeJsonLine({ ok, version, directory, checks } satisfies DoctorDocument);
  else console.log(doctorText(report));
  return ok ? 0 : 1;
}
