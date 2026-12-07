import { NoDefaultProviderError } from '@archon/provider-contract';
import { providerRegistry } from '@archon/providers';
import { discoverWorkflowsWithConfig } from '@archon/workflows/workflow-discovery';
import {
  buildBaseAiProfile,
  UserAiPrefsError,
  type UserAiPrefsLayer,
} from '@archon/workflows/base-ai-profile';
import {
  assistantModelDefaults,
  collectRunCredentialRequirements,
  resolveWorkflowModelScope,
  userAiPrefsRefusals,
} from '@archon/workflows/run-preflight';
import { readInstallUserAiPrefs } from '../utils/install-user-ai-prefs';
import { doctorLog, loadMergedConfig, type CheckResult } from './doctor-check';

interface WorkflowChecks {
  /** Whether every discoverable workflow file loads, regardless of provider configuration. */
  files: CheckResult;
  /**
   * Whether the user's stored AI preferences can be used and, when no default provider
   * resolves, whether workflows can select a provider.
   */
  providers: CheckResult;
  allowEmptyProviderInventory: boolean;
}

const providers = (status: CheckResult['status'], message: string): CheckResult => ({
  label: 'Workflow providers',
  status,
  message,
});

/** Discovers workflows once so the file and provider checks cannot disagree about what loaded. */
export async function checkWorkflows(cwd = process.cwd()): Promise<WorkflowChecks> {
  const files = (status: CheckResult['status'], message: string): CheckResult => ({
    label: 'Workflow files',
    status,
    message,
  });
  let config: MergedConfig;
  try {
    config = await loadMergedConfig(cwd);
  } catch {
    return {
      files: files('skip', 'config did not load'),
      providers: providers('skip', 'config did not load'),
      allowEmptyProviderInventory: false,
    };
  }
  let discovered: Discovered;
  try {
    discovered = await discoverWorkflowsWithConfig(cwd, async () => config, providerRegistry);
  } catch (error) {
    return {
      files: files('fail', error instanceof Error ? error.message : String(error)),
      providers: providers('skip', 'workflows were not discovered'),
      allowEmptyProviderInventory: false,
    };
  }
  const { workflows, errors } = discovered;
  const filesCheck =
    errors.length > 0
      ? files('fail', errors.map(error => `${error.filename}: ${error.error}`).join('\n'))
      : files('pass', `${workflows.length} workflow(s) load`);
  const withProviders = (check: CheckResult, allowEmptyProviderInventory = false) => ({
    files: filesCheck,
    providers: check,
    allowEmptyProviderInventory,
  });
  const userAiPrefs = await readPrefs();
  const prefsCheck = checkUserAiPrefs(config, workflows, userAiPrefs);
  const withPrefs = (check: CheckResult, allowEmptyProviderInventory = false) =>
    withProviders(
      prefsCheck && (prefsCheck.status === 'fail' || check.status !== 'fail') ? prefsCheck : check,
      allowEmptyProviderInventory
    );
  if (config.assistant !== undefined)
    return withPrefs(providers('skip', 'default provider configured'));
  const selection = checkProviderSelection(config, workflows, userAiPrefs);
  if (selection.check.status === 'pass' && errors.length > 0)
    // A file that did not load may still need a provider, so do not vouch for an empty inventory.
    return withPrefs(providers('skip', 'not every workflow file loaded; see Workflow files'));
  return withPrefs(selection.check, selection.allowEmptyProviderInventory);
}

type UserAiPrefs = UserAiPrefsLayer | UserAiPrefsError;

/** Never throws: preferences that could not be reached are a row, like any other problem. */
async function readPrefs(): Promise<UserAiPrefs> {
  try {
    return await readInstallUserAiPrefs();
  } catch (error) {
    doctorLog().warn({ err: error as Error }, 'doctor.user_ai_prefs_read_failed');
    return new UserAiPrefsError('unreadable', error);
  }
}

/**
 * The problem with the user's stored AI preferences, if any: a failure when none of them can
 * be used or a workflow needs one that cannot, a warning when no workflow needs it.
 */
function checkUserAiPrefs(
  config: MergedConfig,
  workflows: Discovered['workflows'],
  userAiPrefs: UserAiPrefs
): CheckResult | undefined {
  if (userAiPrefs instanceof UserAiPrefsError) return providers('fail', userAiPrefs.message);
  const { unusable, unusableDefault } = userAiPrefs;
  const problems = [
    ...(unusableDefault ? [unusableDefault] : []),
    ...Object.values(unusable ?? {}),
  ].map(error => error.message);
  if (problems.length === 0) return undefined;
  try {
    const aiProfile = buildBaseAiProfile(userAiPrefs, config);
    for (const { workflow } of workflows) {
      const [refusal] = userAiPrefsRefusals(workflow, config, aiProfile);
      if (refusal)
        return providers(
          'fail',
          `${workflow.name}: Node '${refusal.nodeId}': ${refusal.error.message}`
        );
    }
  } catch (error) {
    return providers('fail', error instanceof Error ? error.message : String(error));
  }
  return providers('warn', `No workflow that loaded needs this. ${problems.join('\n')}`);
}

type MergedConfig = Awaited<ReturnType<typeof loadMergedConfig>>;
type Discovered = Awaited<ReturnType<typeof discoverWorkflowsWithConfig>>;

/** Without a default provider, fails on the first workflow that needs one. */
function checkProviderSelection(
  config: MergedConfig,
  workflows: Discovered['workflows'],
  userAiPrefs: UserAiPrefs
): { check: CheckResult; allowEmptyProviderInventory: boolean } {
  const result = (
    status: CheckResult['status'],
    message: string,
    allowEmptyProviderInventory = false
  ) => ({ check: providers(status, message), allowEmptyProviderInventory });
  try {
    const aiProfile = buildBaseAiProfile(userAiPrefs, config);
    let needsProvider = false;
    for (const { workflow } of workflows) {
      try {
        const scope = resolveWorkflowModelScope(
          workflow,
          config.assistant,
          assistantModelDefaults(config),
          aiProfile
        );
        needsProvider =
          collectRunCredentialRequirements(providerRegistry, workflow, {
            config,
            aiProfile,
            scope,
          }).length > 0 || needsProvider;
      } catch (error) {
        if (error instanceof NoDefaultProviderError)
          return result(
            'fail',
            `${workflow.name} needs a default provider. Run \`archon ai default <provider>\` or \`archon setup\`.`
          );
        throw error;
      }
    }
    return result(
      'pass',
      needsProvider
        ? 'Workflows select their providers explicitly'
        : 'Discovered workflows need no provider',
      !needsProvider
    );
  } catch (error) {
    return result('fail', error instanceof Error ? error.message : String(error));
  }
}
