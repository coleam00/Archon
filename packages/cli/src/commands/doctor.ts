/**
 * Doctor command - Verifies the local Archon setup.
 *
 * Also invoked from the end of `archon setup`; the setup wizard discards the
 * return value so a doctor failure does not abort setup (the env file was
 * already written successfully).
 */
import { readCwdEnvKeys } from '@archon/paths/strip-cwd-env';
import { cwdEnvStrip } from '@archon/paths/strip-cwd-env-boot';
import { providerRegistry } from '@archon/providers';
import { doctorLog, loadMergedConfig, type CheckResult } from './doctor-check';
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
import { checkAssistantLogin, loadAssistantLoginDeps } from './doctor-assistant-login';
import { checkDatabase } from './doctor-database';
import { checkFolderProject } from './doctor-folder-project';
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

type CheckOutcome = Promise<CheckResult | CheckResult[]>;

async function runDefaultChecks(env: NodeJS.ProcessEnv, cwd: string): Promise<CheckOutcome[]> {
  const workflows = await checkWorkflows(cwd);
  // The boot strip read only the process directory.
  const envKeys = cwd === cwdEnvStrip.cwd ? cwdEnvStrip : { cwd, ...readCwdEnvKeys(cwd) };
  return [
    checkConfigFiles(cwd),
    checkForgeConfig(env),
    checkChatConfig(env),
    Promise.resolve(checkCwdEnvIsolation(envKeys)),
    Promise.resolve(workflows.files),
    Promise.resolve(workflows.providers),
    Promise.resolve(workflows.scriptRuntimes),
    checkModelEfforts(workflows.ai),
    checkInstalledProviders(undefined, undefined, workflows.allowEmptyProviderInventory),
    // When doctor cannot tell everything that is selected, every provider is diagnosed;
    // diagnosisFor says with which models.
    ...providerRegistry.list().map(({ id }) =>
      workflows.selection.unresolved.length > 0 || workflows.selection.models.has(id)
        ? checkProviderDiagnostics(id, {
            ...diagnosisFor(workflows.selection, id),
            load: () => loadMergedConfig(cwd),
          })
        : Promise.resolve(unusedProviderDiagnostics(id))
    ),
    checkGitHubApp(env),
    checkAssistantLogin(env, workflows.selection, (loginEnv, selection) =>
      loadAssistantLoginDeps(loginEnv, selection, cwd)
    ),
    checkDatabase(),
    checkFolderProject(cwd),
    checkConnectedProviders(),
    checkInstallKind(),
    checkWorkspaceWritable(),
    checkBundledDefaults(),
    checkArchonSkill(cwd),
    checkTelemetry(),
    checkSlack(env),
    checkPublicUrl(env),
  ];
}

function renderResult(r: CheckResult): string {
  const icon =
    r.status === 'pass' ? '✓' : r.status === 'fail' ? '✗' : r.status === 'warn' ? '!' : '○';
  return `${icon} ${r.label}: ${r.message}`;
}

/** Print one settled check and return the statuses it reported; a rejected check is a failure. */
function reportSettled(
  settled: PromiseSettledResult<CheckResult | CheckResult[]>
): CheckResult['status'][] {
  if (settled.status === 'rejected') {
    const msg = settled.reason instanceof Error ? settled.reason.message : String(settled.reason);
    console.log(`✗ unknown: check threw: ${msg}`);
    doctorLog().error({ reason: settled.reason }, 'doctor.check_threw_unexpectedly');
    return ['fail'];
  }
  const results = Array.isArray(settled.value) ? settled.value : [settled.value];
  for (const result of results) console.log(renderResult(result));
  return results.map(result => result.status);
}

export async function doctorCommand(
  // Injected so tests can drive the exit-code contract and the
  // Promise.allSettled rejection branch with synthetic checks.
  checks?: (() => CheckOutcome)[],
  // The directory whose project, config and workflows are checked (`--cwd`).
  cwd: string = process.cwd()
): Promise<number> {
  console.log('archon doctor — verifying your setup\n');
  doctorLog().info('doctor.run_started');

  const promises = checks ? checks.map(fn => fn()) : await runDefaultChecks(process.env, cwd);
  // Promise.allSettled so one unexpected rejection doesn't skip remaining checks.
  const statuses = (await Promise.allSettled(promises)).flatMap(reportSettled);
  const failures = statuses.filter(status => status === 'fail').length;
  const warnings = statuses.filter(status => status === 'warn').length;

  console.log('');
  if (failures === 0) {
    console.log(
      warnings === 0 ? 'All checks passed.' : `No check failed; ${warnings} warning(s) above.`
    );
    doctorLog().info('doctor.run_completed');
    return 0;
  }
  console.log(`${failures} check(s) failed. Run \`archon setup\` to reconfigure.`);
  doctorLog().warn({ failures }, 'doctor.run_failed');
  return 1;
}
