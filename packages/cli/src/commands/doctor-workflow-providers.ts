import { NoDefaultProviderError } from '@archon/provider-contract';
import { providerRegistry } from '@archon/providers';
import { discoverWorkflowsWithConfig } from '@archon/workflows/workflow-discovery';
import {
  buildBaseAiProfile,
  readUserAiPrefs,
  UserAiPrefsError,
  type UserAiPrefsLayer,
} from '@archon/workflows/base-ai-profile';
import type { ResolvedAiProfile } from '@archon/workflows/model-validation';
import {
  assistantModelDefaults,
  collectRunCredentialRequirements,
  resolveWorkflowModelScope,
  userAiPrefsRefusals,
} from '@archon/workflows/run-preflight';
import { readInstallUserAiPrefs } from '../utils/install-user-ai-prefs';
import { loadMergedConfig, type CheckResult } from './doctor-check';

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
  const userAiPrefs = await readUserAiPrefs(readInstallUserAiPrefs);
  const problems = userAiPrefsProblems(userAiPrefs);
  const hasDefault = config.assistant !== undefined;
  const defaultConfigured = providers('skip', 'default provider configured');
  if (hasDefault && problems.length === 0) return withProviders(defaultConfigured);
  let aiProfile: ResolvedAiProfile;
  try {
    aiProfile = buildBaseAiProfile(userAiPrefs, config);
  } catch (error) {
    return withProviders(providers('fail', error instanceof Error ? error.message : String(error)));
  }
  const prefsCheck = checkUserAiPrefs(config, workflows, aiProfile, problems);
  const withPrefs = (check: CheckResult, allowEmptyProviderInventory = false) =>
    withProviders(
      prefsCheck && (prefsCheck.status === 'fail' || check.status !== 'fail') ? prefsCheck : check,
      allowEmptyProviderInventory
    );
  if (hasDefault) return withPrefs(defaultConfigured);
  const selection = checkProviderSelection(config, workflows, aiProfile);
  if (selection.check.status === 'pass' && errors.length > 0)
    // A file that did not load may still need a provider, so do not vouch for an empty inventory.
    return withPrefs(providers('skip', 'not every workflow file loaded; see Workflow files'));
  return withPrefs(selection.check, selection.allowEmptyProviderInventory);
}

/**
 * What is wrong with the user's stored AI preferences, each with its repair. When the stored
 * tiers or aliases are not valid, only the first of those, as a run is refused with.
 */
function userAiPrefsProblems(userAiPrefs: UserAiPrefsLayer | UserAiPrefsError): string[] {
  if (!(userAiPrefs instanceof UserAiPrefsError)) {
    const { unusable, unusableDefault } = userAiPrefs;
    return [...(unusableDefault ? [unusableDefault] : []), ...Object.values(unusable ?? {})].map(
      error => error.message
    );
  }
  // The error's own repair is to run doctor.
  return [
    userAiPrefs.kind === 'unreadable'
      ? `${userAiPrefs.problem} Fix the Database check if it fails; if it passes, the cause is in the \`workflow.user_ai_prefs_unusable\` warning on stderr.`
      : userAiPrefs.message,
  ];
}

/**
 * The row for those problems: a failure when none of the preferences can be used or a
 * workflow needs one that cannot, a warning when no workflow needs it.
 */
function checkUserAiPrefs(
  config: MergedConfig,
  workflows: Discovered['workflows'],
  aiProfile: ResolvedAiProfile,
  problems: readonly string[]
): CheckResult | undefined {
  if (problems.length === 0) return undefined;
  if (aiProfile.userPrefsError) return providers('fail', problems.join('\n'));
  for (const { workflow } of workflows) {
    const [refusal] = userAiPrefsRefusals(workflow, config, aiProfile);
    if (refusal)
      return providers(
        'fail',
        `${workflow.name}: Node '${refusal.nodeId}': ${refusal.error.message}`
      );
  }
  return providers('warn', `No workflow that loaded needs this. ${problems.join('\n')}`);
}

type MergedConfig = Awaited<ReturnType<typeof loadMergedConfig>>;
type Discovered = Awaited<ReturnType<typeof discoverWorkflowsWithConfig>>;

/** Without a default provider, fails on the first workflow that needs one. */
function checkProviderSelection(
  config: MergedConfig,
  workflows: Discovered['workflows'],
  aiProfile: ResolvedAiProfile
): { check: CheckResult; allowEmptyProviderInventory: boolean } {
  const result = (
    status: CheckResult['status'],
    message: string,
    allowEmptyProviderInventory = false
  ) => ({ check: providers(status, message), allowEmptyProviderInventory });
  try {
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
