/**
 * Doctor command - Verifies the local Archon setup.
 *
 * Also invoked from the end of `archon setup`; the setup wizard discards the
 * return value so a doctor failure does not abort setup (the env file was
 * already written successfully).
 */
import { cwdEnvStrip } from '@archon/paths/strip-cwd-env-boot';
import { providerRegistry } from '@archon/providers';
import { doctorLog, type CheckResult } from './doctor-check';
import {
  checkChatConfig,
  checkConfigFiles,
  checkCwdEnvIsolation,
  checkForgeConfig,
} from './doctor-config';
import {
  checkInstalledProviders,
  checkProviderDiagnostics,
  unusedProviderDiagnostics,
} from './doctor-providers';
import { checkAssistantLogin } from './doctor-assistant-login';
import { checkDatabase } from './doctor-database';
import { checkFolderProject } from './doctor-folder-project';
import { checkMovedRepositories } from './doctor-moved-repositories';
import { checkConnectedProviders } from './doctor-connected-providers';
import {
  checkBundledDefaults,
  checkInstallKind,
  checkTelemetry,
  checkWorkspaceWritable,
} from './doctor-install';
import { checkArchonSkill } from './doctor-skill';
import { checkGitHubApp, checkSlack } from './doctor-platforms';
import { checkPublicUrl } from './doctor-public-url';
import { checkWorkflows, diagnosisFor } from './doctor-workflow-providers';
import { checkModelEfforts } from './doctor-model-efforts';
import type { PlainExit } from '../utils/exit-codes';
import { writeJsonLine } from '../utils/stdout';

type CheckOutcome = CheckResult | CheckResult[];

/** Each check by its id, which `--json` prints and which names a check that throws. */
export type DoctorChecks = Readonly<Record<string, () => CheckOutcome | Promise<CheckOutcome>>>;

/** One result of a check; a check that reports several things has several rows. */
interface DoctorRow {
  check: string;
  label: string;
  status: CheckResult['status'];
  message: string;
  fixes: readonly string[];
}

/** The document `archon doctor --json` prints. */
export interface DoctorReport {
  /** False exactly when doctor exits 1. */
  ok: boolean;
  /** The directory that was checked, where a fix is meant to be run. */
  directory: string;
  checks: DoctorRow[];
}

async function defaultChecks(env: NodeJS.ProcessEnv, json: boolean): Promise<DoctorChecks> {
  const discovery = checkWorkflows();
  // Discovery settles before any other check starts. If it throws, the text report stops with
  // its error; with --json each check that reads it below reports the throw as its own.
  await (json ? discovery.catch(() => undefined) : discovery);
  return {
    'config-files': () => checkConfigFiles(),
    'forge-config': () => checkForgeConfig(env),
    'chat-config': () => checkChatConfig(env),
    'target-repo-env': () => checkCwdEnvIsolation(cwdEnvStrip),
    'workflow-files': async () => (await discovery).files,
    'workflow-providers': async () => (await discovery).providers,
    'script-runtimes': async () => (await discovery).scriptRuntimes,
    'model-efforts': async () => checkModelEfforts((await discovery).ai),
    'installed-providers': async () =>
      checkInstalledProviders(undefined, undefined, (await discovery).allowEmptyProviderInventory),
    // When doctor cannot tell everything that is selected, every provider is diagnosed;
    // diagnosisFor says with which models.
    ...Object.fromEntries(
      providerRegistry.list().map(({ id }) => [
        `provider-${id}`,
        async () => {
          const { selection } = await discovery;
          return selection.unresolved.length > 0 || selection.models.has(id)
            ? checkProviderDiagnostics(id, diagnosisFor(selection, id))
            : unusedProviderDiagnostics(id);
        },
      ])
    ),
    'github-app': () => checkGitHubApp(env),
    'assistant-login': async () => checkAssistantLogin(env, (await discovery).selection),
    database: () => checkDatabase(),
    'folder-project': () => checkFolderProject(),
    'project-repositories': () => checkMovedRepositories(),
    'ai-credentials': () => checkConnectedProviders(),
    install: () => checkInstallKind(),
    workspace: () => checkWorkspaceWritable(),
    'bundled-defaults': () => checkBundledDefaults(),
    'archon-skill': () => checkArchonSkill(),
    telemetry: () => checkTelemetry(),
    slack: () => checkSlack(env),
    'public-url': () => checkPublicUrl(env),
  };
}

/** Runs every check at once; one that throws is a failed row and does not stop the others. */
async function runChecks(checks: DoctorChecks): Promise<DoctorRow[]> {
  const rows = await Promise.all(
    Object.entries(checks).map(async ([check, run]): Promise<DoctorRow[]> => {
      try {
        return [await run()].flat().map(result => ({
          check,
          label: result.label,
          status: result.status,
          message: result.message,
          // Two problems of one result can share a fix.
          fixes: result.status === 'pass' ? [] : [...new Set(result.fixes)],
        }));
      } catch (error) {
        doctorLog().error({ check, reason: error }, 'doctor.check_threw_unexpectedly');
        const message = `check threw: ${error instanceof Error ? error.message : String(error)}`;
        return [{ check, label: 'unknown', status: 'fail', message, fixes: [] }];
      }
    })
  );
  return rows.flat();
}

const ICONS: Record<CheckResult['status'], string> = { pass: '✓', warn: '!', fail: '✗', skip: '○' };

function printText(rows: readonly DoctorRow[], failures: number): void {
  for (const { label, status, message } of rows)
    console.log(`${ICONS[status]} ${label}: ${message}`);
  console.log('');
  if (failures > 0) {
    console.log(`${failures} check(s) failed. Run \`archon setup\` to reconfigure.`);
    return;
  }
  const warnings = rows.filter(({ status }) => status === 'warn').length;
  console.log(
    warnings === 0 ? 'All checks passed.' : `No check failed; ${warnings} warning(s) above.`
  );
}

export async function doctorCommand({
  json = false,
  // Injected so tests can drive the exit-code contract with synthetic checks.
  checks,
}: {
  json?: boolean;
  checks?: DoctorChecks;
} = {}): Promise<PlainExit> {
  if (!json) console.log('archon doctor — verifying your setup\n');
  doctorLog().info('doctor.run_started');

  const rows = await runChecks(checks ?? (await defaultChecks(process.env, json)));
  const failures = rows.filter(({ status }) => status === 'fail').length;
  const ok = failures === 0;
  if (json) {
    const report: DoctorReport = { ok, directory: process.cwd(), checks: rows };
    await writeJsonLine(report);
  } else printText(rows, failures);

  if (ok) doctorLog().info('doctor.run_completed');
  else doctorLog().warn({ failures }, 'doctor.run_failed');
  return ok ? 0 : 1;
}
