/**
 * The health of this install: the one list of checks behind `archon doctor` and the
 * `installHealth` operation. What the checks need of their caller comes in `DoctorDeps`; none of
 * them reads the process's own working directory, which on a server is nobody's project.
 */
import { redactCredentialText } from '@archon/paths/credential-redaction';
import type { CwdEnvStrip } from '@archon/paths/strip-cwd-env';
import { providerRegistry } from '@archon/providers';
import type { UserAiPrefsLayer } from '@archon/workflows/base-ai-profile';
import type { Holds } from '@archon/workflows/schemas/hold';
import { loadStoreSelection } from '../config/store-selection';
import { readActorAiPrefs, readActorUserId } from '../operations/execution-user-ai-prefs';
import type { RunActor } from '../operations/run-authorization';
import { hostForgeAccess, type ProjectCredentialEnv } from '../services/project-forge-access';
import type { IWorkflowHostStore } from '../workflows/host-store';
import { checkAssistantLogin, loadAssistantLoginDeps } from './assistant-login';
import { doctorLog, loadMergedConfig } from './check';
import {
  checkChatConfig,
  checkConfigFiles,
  checkCwdEnvIsolation,
  checkForgeConfig,
} from './config';
import { checkConnectedProviders } from './connected-providers';
import { checkDatabase } from './database';
import { checkFolderProject } from './folder-project';
import { checkHolds } from './holds';
import {
  checkBundledDefaults,
  checkInstallKind,
  checkTelemetry,
  checkWorkspaceWritable,
} from './install';
import { checkModelEfforts } from './model-efforts';
import { checkMovedRepositories } from './moved-repositories';
import { checkGitHubApp, checkSlack } from './platforms';
import {
  checkInstalledProviders,
  checkProviderDiagnostics,
  unusedProviderDiagnostics,
} from './providers';
import { checkPublicUrl } from './public-url';
import type { CheckResult, DoctorReport, DoctorRow } from './report';
import { type BundledSkillFiles, checkArchonSkill } from './skill';
import {
  diagnosisFor,
  inspectWorkflowSelection,
  type WorkflowSelection,
} from './workflow-providers';

/**
 * What the checks read of the install through the host that runs them. Each opens it only when a
 * check asks, so an install that cannot be opened is a row of the report and not a report that
 * never starts.
 */
export interface DoctorHost {
  readHolds: () => Promise<Holds>;
  openRecords: () => Promise<{
    codebases: Pick<
      IWorkflowHostStore['codebases'],
      'findCodebaseByDefaultCwd' | 'findCodebaseByPathPrefix' | 'listCodebaseClaims'
    >;
    users: Pick<IWorkflowHostStore['users'], 'findUserByPlatformIdentity'>;
    /** Absent on a store that keeps no preferences. */
    getUserAiPrefs?: (userId: string) => Promise<UserAiPrefsLayer>;
  }>;
  forgeCredentialEnv: () => Promise<ProjectCredentialEnv>;
}

/** What only the shell of the person who runs doctor has. */
export interface DoctorFolder {
  cwd: string;
  cwdEnvStrip: CwdEnvStrip;
  bundledSkillFiles: BundledSkillFiles;
}

export interface DoctorDeps {
  host: DoctorHost;
  /** Whose AI preferences and forge credential the checks read with. */
  actor: RunActor;
  env: NodeJS.ProcessEnv;
  /** The running Archon's version. */
  version: string;
  /** Absent for a caller without a folder here: the checks that need one answer `not_checked`. */
  folder?: DoctorFolder;
}

type CheckOutcome = CheckResult | CheckResult[];

/** Each check by its id, which its rows carry and which names a check that throws. */
export type DoctorChecks = Readonly<Record<string, () => CheckOutcome | Promise<CheckOutcome>>>;

const notChecked = (label: string, message: string): CheckResult => ({
  label,
  status: 'not_checked',
  message,
});

/** Every check of this install, in the order the report lists them. */
export function doctorChecks(deps: DoctorDeps): DoctorChecks {
  const { host, actor, env, folder } = deps;
  const cwd = folder?.cwd ?? null;
  /** A check of the caller's folder, which a caller without one cannot be given. */
  const inFolder =
    (label: string, check: (folder: DoctorFolder) => CheckOutcome | Promise<CheckOutcome>) =>
    (): CheckOutcome | Promise<CheckOutcome> =>
      folder === undefined
        ? notChecked(
            label,
            'this call has no folder of its own; `archon doctor`, run in a folder, checks it'
          )
        : check(folder);
  // Read once, by the first check that asks: if it throws, each check that reads it fails.
  let read: Promise<WorkflowSelection> | undefined;
  const discovery = (): Promise<WorkflowSelection> =>
    (read ??= inspectWorkflowSelection(cwd, async () =>
      readActorAiPrefs(await host.openRecords(), actor)
    ));
  const forge = hostForgeAccess(env);
  // Shared, so the plugins start once and the two checks that read them cannot disagree.
  let found: ReturnType<typeof forge.discover> | undefined;
  const forgePlugins = (): ReturnType<typeof forge.discover> => (found ??= forge.discover());
  return {
    'config-files': () => checkConfigFiles(cwd),
    'forge-config': () => checkForgeConfig(env, forgePlugins),
    'chat-config': () => checkChatConfig(env),
    'target-repo-env': inFolder('Target repo .env', ({ cwdEnvStrip }) =>
      checkCwdEnvIsolation(cwdEnvStrip)
    ),
    ...(folder === undefined
      ? {
          'project-files': () =>
            notChecked(
              'Project files',
              "no project's config or workflows were read; `workflowValidate` checks the workflows of one project"
            ),
        }
      : {}),
    'workflow-files': async () => (await discovery()).files,
    'workflow-providers': async () => (await discovery()).providers,
    'script-runtimes': async () => (await discovery()).scriptRuntimes,
    'model-efforts': async () => checkModelEfforts((await discovery()).ai),
    'installed-providers': async () =>
      checkInstalledProviders(
        undefined,
        undefined,
        (await discovery()).allowEmptyProviderInventory
      ),
    // When doctor cannot tell everything that is selected, every provider is diagnosed;
    // diagnosisFor says with which models.
    ...Object.fromEntries(
      providerRegistry.list().map(({ id }) => [
        `provider-${id}`,
        async () => {
          const { selection } = await discovery();
          return selection.unresolved.length > 0 || selection.models.has(id)
            ? checkProviderDiagnostics(id, {
                ...diagnosisFor(selection, id),
                load: () => loadMergedConfig(cwd),
              })
            : unusedProviderDiagnostics(id);
        },
      ])
    ),
    'github-app': () => checkGitHubApp(env),
    'assistant-login': async () => {
      const { selection } = await discovery();
      return checkAssistantLogin(env, selection, () => loadAssistantLoginDeps(cwd, selection));
    },
    database: () => checkDatabase(),
    holds: () => checkHolds(host.readHolds),
    'folder-project': inFolder('Folder project', folder =>
      checkFolderProject(folder.cwd, async () => (await host.openRecords()).codebases)
    ),
    'project-repositories': () =>
      checkMovedRepositories(async () => {
        const { codebases, users } = await host.openRecords();
        return {
          projects: await codebases.listCodebaseClaims(),
          renames: (await loadStoreSelection()) !== 'files',
          forge: async () => ({
            userId: await readActorUserId(users, actor),
            access: {
              dispatch: forge.dispatch,
              discover: forgePlugins,
              credentialEnv: await host.forgeCredentialEnv(),
            },
          }),
        };
      }),
    'ai-credentials': () => checkConnectedProviders(),
    install: () => checkInstallKind(),
    workspace: () => checkWorkspaceWritable(),
    'bundled-defaults': () => checkBundledDefaults(),
    'archon-skill': inFolder('Archon skill', ({ cwd, bundledSkillFiles }) =>
      checkArchonSkill(cwd, bundledSkillFiles)
    ),
    telemetry: () => checkTelemetry(),
    slack: () => checkSlack(env),
    'public-url': () => checkPublicUrl(env),
  };
}

/**
 * Runs every check at once; one that throws is a failed row and does not stop the others. A
 * message can carry what a provider or a driver said, so secrets are masked here, for all rows.
 */
async function runChecks(checks: DoctorChecks): Promise<DoctorRow[]> {
  const rows = await Promise.all(
    Object.entries(checks).map(async ([check, run]): Promise<DoctorRow[]> => {
      let results: CheckResult[];
      try {
        results = [await run()].flat();
      } catch (error) {
        doctorLog().error({ check, reason: error }, 'doctor.check_threw_unexpectedly');
        const reason = error instanceof Error ? error.message : String(error);
        results = [{ label: 'unknown', status: 'fail', message: `check threw: ${reason}` }];
      }
      return results.map(({ label, status, message }) => ({
        check,
        label: redactCredentialText(label),
        status,
        message: redactCredentialText(message),
      }));
    })
  );
  return rows.flat();
}

/** The report of this install's health. `checks` is for tests of what the report makes of a row. */
export async function runDoctor(
  deps: DoctorDeps,
  checks: DoctorChecks = doctorChecks(deps)
): Promise<DoctorReport> {
  doctorLog().info('doctor.run_started');
  const rows = await runChecks(checks);
  const failures = rows.filter(({ status }) => status === 'fail').length;
  if (failures === 0) doctorLog().info('doctor.run_completed');
  else doctorLog().warn({ failures }, 'doctor.run_failed');
  return { healthy: failures === 0, version: deps.version, checks: rows };
}
