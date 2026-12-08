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
  /**
   * The providers this install selects as doctor sees it: the install default and the
   * user-scope default, every
   * provider a tier or alias binds, and every provider a discovered workflow node resolves
   * to. `undefined` when doctor cannot know (a workflow file did not load, the stored
   * preferences cannot be used, or a workflow did not resolve); the caller then diagnoses
   * every provider.
   */
  selectedProviders: ReadonlySet<string> | undefined;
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
      selectedProviders: undefined,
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
      selectedProviders: undefined,
    };
  }
  const { workflows, errors } = discovered;
  const filesCheck =
    errors.length > 0
      ? files('fail', errors.map(error => `${error.filename}: ${error.error}`).join('\n'))
      : files('pass', `${workflows.length} workflow(s) load`);
  const withProviders = (
    check: CheckResult,
    selectedProviders: ReadonlySet<string> | undefined,
    allowEmptyProviderInventory = false
  ): WorkflowChecks => ({
    files: filesCheck,
    providers: check,
    allowEmptyProviderInventory,
    selectedProviders,
  });
  const userAiPrefs = await readUserAiPrefs(readInstallUserAiPrefs);
  const problems = userAiPrefsProblems(userAiPrefs);
  let aiProfile: ResolvedAiProfile;
  try {
    aiProfile = buildBaseAiProfile(userAiPrefs, config);
  } catch (error) {
    return withProviders(
      providers('fail', error instanceof Error ? error.message : String(error)),
      undefined
    );
  }
  const selection = resolveSelectedProviders(config, workflows, aiProfile);
  // A file that did not load, or a stored binding that cannot be used, may select any provider.
  const selectedProviders =
    selection.ok && errors.length === 0 && problems.length === 0 ? selection.providers : undefined;
  const prefsCheck = checkUserAiPrefs(config, workflows, aiProfile, problems);
  const withPrefs = (check: CheckResult, allowEmptyProviderInventory = false) =>
    withProviders(
      prefsCheck && (prefsCheck.status === 'fail' || check.status !== 'fail') ? prefsCheck : check,
      selectedProviders,
      allowEmptyProviderInventory
    );
  if (config.assistant !== undefined)
    return withPrefs(providers('skip', 'default provider configured'));
  const check = checkProviderSelection(selection);
  if (check.status === 'pass' && errors.length > 0)
    // A file that did not load may still need a provider, so do not vouch for an empty inventory.
    return withPrefs(providers('skip', 'not every workflow file loaded; see Workflow files'));
  return withPrefs(check, selection.ok && !selection.workflowNeedsProvider);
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

type ProviderSelection =
  | { ok: true; providers: ReadonlySet<string>; workflowNeedsProvider: boolean }
  | { ok: false; error: unknown; workflowName: string };

/**
 * The providers the profile and the discovered workflows select. A workflow node resolves its
 * provider the way a run's preflight does; the first workflow that does not resolve stops it.
 */
function resolveSelectedProviders(
  config: MergedConfig,
  workflows: Discovered['workflows'],
  aiProfile: ResolvedAiProfile
): ProviderSelection {
  // Both defaults count: a user-scope default rebinds tiers and aliases, but a workflow
  // without its own provider still runs on the install default, `config.assistant`.
  const selected = new Set<string>(
    [
      config.assistant,
      aiProfile.defaultProvider,
      ...Object.values(aiProfile.aliases).map(alias => alias.provider),
    ].filter((id): id is string => id !== undefined)
  );
  let workflowNeedsProvider = false;
  for (const { workflow } of workflows) {
    try {
      const scope = resolveWorkflowModelScope(
        workflow,
        config.assistant,
        assistantModelDefaults(config),
        aiProfile
      );
      for (const { provider } of collectRunCredentialRequirements(providerRegistry, workflow, {
        config,
        aiProfile,
        scope,
      })) {
        selected.add(provider);
        workflowNeedsProvider = true;
      }
    } catch (error) {
      return { ok: false, error, workflowName: workflow.name };
    }
  }
  return { ok: true, providers: selected, workflowNeedsProvider };
}

/** Without a default provider, fails on the first workflow that needs one. */
function checkProviderSelection(selection: ProviderSelection): CheckResult {
  if (selection.ok)
    return selection.workflowNeedsProvider
      ? providers('pass', 'Workflows select their providers explicitly')
      : providers('pass', 'Discovered workflows need no provider');
  const { error, workflowName } = selection;
  if (error instanceof NoDefaultProviderError)
    return providers(
      'fail',
      `${workflowName} needs a default provider. Run \`archon ai default <provider>\` or \`archon setup\`.`
    );
  return providers('fail', error instanceof Error ? error.message : String(error));
}
