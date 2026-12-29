import { DEFAULT_PROVIDER_COMMANDS, NoDefaultProviderError } from '@archon/provider-contract';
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
import { fixesOf, loadMergedConfig, resultsOf, type CheckResult } from './doctor-check';
import { checkScriptRuntimes, scriptRuntimesSkipped } from './doctor-script-runtimes';

/**
 * Each selected provider id, mapped to the distinct models named for it. A node that selects
 * a provider with no model names none: which model and credential a run then uses is run
 * preflight's decision, which doctor does not repeat.
 */
export type SelectedProviders = ReadonlyMap<string, ReadonlySet<string>>;

/**
 * The providers this install selects as doctor sees it, and what kept it from seeing all of
 * them. `models` holds the install default and the user-scope default, every provider a tier
 * or alias binds, and every provider a discovered workflow node resolves to, each mapped to
 * the models to diagnose it with (empty when nothing names one). `unresolved` names each
 * thing that could not be read: a config or workflow file that did not load, stored AI
 * settings that cannot be used, or a workflow that did not resolve. When it is not empty
 * any provider may be selected, so the caller diagnoses every provider, each against the
 * models that did resolve for it.
 */
export interface ProviderSelectionResult {
  models: SelectedProviders;
  unresolved: readonly string[];
}

/**
 * Whether which credential `id` uses depends on its model: true for Pi, whose backends each
 * have their own vendor, false for a provider with one credential vendor (Claude, Codex).
 * Only such a provider is checked per model, and only its model-less rows name what kept
 * selection from resolving, since a missing model explains nothing elsewhere.
 */
export function modelDecidesCredential(id: string): boolean {
  return providerRegistry.get(id)?.credentials.vendorFor(undefined) === undefined;
}

/**
 * What to diagnose `id` with. A provider whose credential depends on its model gets every
 * model selected for it and the reasons selection is incomplete. Any other provider gets its
 * models only when selection is complete, so its rows do not change with what selection
 * could or could not read.
 */
export function diagnosisFor(
  selection: ProviderSelectionResult,
  id: string
): { models?: ReadonlySet<string>; unresolved: readonly string[] } {
  if (modelDecidesCredential(id))
    return { models: selection.models.get(id), unresolved: selection.unresolved };
  return selection.unresolved.length > 0
    ? { unresolved: [] }
    : { models: selection.models.get(id), unresolved: [] };
}

interface WorkflowChecks {
  /** Whether every discoverable workflow file loads, regardless of provider configuration. */
  files: CheckResult;
  /**
   * Whether the user's stored AI preferences can be used and, when no default provider
   * resolves, whether workflows can select a provider.
   */
  providers: CheckResult;
  /**
   * Whether a run on this host finds each script runtime (bun, uv) the workflows that loaded
   * need; one warning per missing runtime.
   */
  scriptRuntimes: CheckResult | CheckResult[];
  allowEmptyProviderInventory: boolean;
  selection: ProviderSelectionResult;
  /** The config and AI profile runs resolve with; absent when they did not resolve. */
  ai?: { config: MergedConfig; aiProfile: ResolvedAiProfile };
}

const providers = resultsOf('Workflow providers');

/**
 * Discovers workflows once so the file, provider and script runtime checks cannot disagree
 * about what loaded.
 */
export async function checkWorkflows(cwd = process.cwd()): Promise<WorkflowChecks> {
  const files = resultsOf('Workflow files');
  let config: MergedConfig;
  try {
    config = await loadMergedConfig(cwd);
  } catch {
    return {
      files: files.skip('config did not load', []),
      providers: providers.skip('config did not load', []),
      scriptRuntimes: scriptRuntimesSkipped('config did not load'),
      allowEmptyProviderInventory: false,
      selection: { models: new Map(), unresolved: ['config did not load'] },
    };
  }
  let discovered: Discovered;
  try {
    discovered = await discoverWorkflowsWithConfig(cwd, async () => config);
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    return {
      files: files.fail(message, fixesOf(error)),
      providers: providers.skip('workflows were not discovered', []),
      scriptRuntimes: scriptRuntimesSkipped('workflows were not discovered'),
      allowEmptyProviderInventory: false,
      selection: { models: new Map(), unresolved: [`workflows were not discovered: ${message}`] },
    };
  }
  const { workflows, errors } = discovered;
  const filesCheck =
    errors.length > 0
      ? files.fail(errors.map(error => `${error.filename}: ${error.error}`).join('\n'), [])
      : files.pass(`${workflows.length} workflow(s) load`);
  // A file that did not load may select any provider.
  const unreadFiles =
    errors.length > 0
      ? [`workflow files did not load (${errors.map(error => error.filename).join(', ')})`]
      : [];
  // Reports on the workflows that loaded; the files row names any that did not.
  const scriptRuntimes = checkScriptRuntimes(workflows, { cwd, envVars: config.envVars });
  const withProviders = (
    check: CheckResult,
    selection: ProviderSelectionResult,
    allowEmptyProviderInventory = false
  ): WorkflowChecks => ({
    files: filesCheck,
    providers: check,
    scriptRuntimes,
    allowEmptyProviderInventory,
    selection,
  });
  const userAiPrefs = await readUserAiPrefs(readInstallUserAiPrefs);
  const problems = userAiPrefsProblems(userAiPrefs);
  let aiProfile: ResolvedAiProfile;
  try {
    aiProfile = buildBaseAiProfile(userAiPrefs, config);
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    return withProviders(providers.fail(message, fixesOf(error)), {
      models: new Map(),
      unresolved: [...unreadFiles, message],
    });
  }
  const selection = resolveSelectedProviders(config, workflows, aiProfile);
  const selected: ProviderSelectionResult = {
    models: selection.providers,
    unresolved: [
      ...unreadFiles,
      // A stored binding that cannot be used may select any provider. Setup prints no
      // Workflow providers row, so the reason carries the problem itself.
      ...(problems.length > 0
        ? [`stored AI settings cannot be used: ${problems.map(({ message }) => message).join(' ')}`]
        : []),
      // Named, not quoted: one tier nothing sets fails every workflow that uses it.
      ...(selection.failures.length > 0
        ? [
            `workflows did not resolve (${selection.failures.map(failure => failure.workflowName).join(', ')}); run \`archon validate workflows\``,
          ]
        : []),
    ],
  };
  const prefsCheck = checkUserAiPrefs(config, workflows, aiProfile, problems);
  const withPrefs = (check: CheckResult, allowEmptyProviderInventory = false): WorkflowChecks => ({
    ...withProviders(
      prefsCheck && (prefsCheck.status === 'fail' || check.status !== 'fail') ? prefsCheck : check,
      selected,
      allowEmptyProviderInventory
    ),
    ai: { config, aiProfile },
  });
  if (config.assistant !== undefined)
    return withPrefs(providers.skip('default provider configured', []));
  const check = checkProviderSelection(selection);
  if (check.status === 'pass' && errors.length > 0)
    // A file that did not load may still need a provider, so do not vouch for an empty inventory.
    return withPrefs(providers.skip('not every workflow file loaded; see Workflow files', []));
  return withPrefs(check, selection.failures.length === 0 && !selection.workflowNeedsProvider);
}

/** One stored AI preference that cannot be used: the whole text, and what to do about it. */
interface UserAiPrefsRepair {
  message: string;
  fixes: readonly string[];
}

/**
 * What is wrong with the user's stored AI preferences, each with its repair. When the stored
 * tiers or aliases are not valid, only the first of those, as a run is refused with.
 */
function userAiPrefsProblems(
  userAiPrefs: UserAiPrefsLayer | UserAiPrefsError
): UserAiPrefsRepair[] {
  if (!(userAiPrefs instanceof UserAiPrefsError)) {
    const { unusable, unusableDefault } = userAiPrefs;
    return [...(unusableDefault ? [unusableDefault] : []), ...Object.values(unusable ?? {})].map(
      storedPrefsRepair
    );
  }
  if (userAiPrefs.kind !== 'unreadable') return [storedPrefsRepair(userAiPrefs)];
  // The error's own repair is to run doctor.
  const fixDatabase = 'Fix the Database check if it fails';
  const warning = 'the `workflow.user_ai_prefs_unusable` warning on stderr';
  return [
    {
      message: `${userAiPrefs.problem} ${fixDatabase}; if it passes, the cause is in ${warning}.`,
      // `--json` turns the log off, so a reader of the document has no warning to look at yet.
      fixes: [
        fixDatabase,
        `If the Database check passes, run \`archon doctor\` without --json: ${warning} names the cause`,
      ],
    },
  ];
}

const storedPrefsRepair = ({ message, fix }: UserAiPrefsError): UserAiPrefsRepair => ({
  message,
  fixes: [fix],
});

/**
 * The row for those problems: a failure when none of the preferences can be used or a
 * workflow needs one that cannot, a warning when no workflow needs it.
 */
function checkUserAiPrefs(
  config: MergedConfig,
  workflows: Discovered['workflows'],
  aiProfile: ResolvedAiProfile,
  problems: readonly UserAiPrefsRepair[]
): CheckResult | undefined {
  if (problems.length === 0) return undefined;
  const text = problems.map(({ message }) => message).join('\n');
  const fixes = problems.flatMap(problem => problem.fixes);
  if (aiProfile.userPrefsError) return providers.fail(text, fixes);
  for (const { workflow } of workflows) {
    const [refusal] = userAiPrefsRefusals(workflow, config, aiProfile);
    if (refusal)
      return providers.fail(
        `${workflow.name}: Node '${refusal.nodeId}': ${refusal.error.message}`,
        [refusal.error.fix]
      );
  }
  return providers.warn(`No workflow that loaded needs this. ${text}`, fixes);
}

type MergedConfig = Awaited<ReturnType<typeof loadMergedConfig>>;
type Discovered = Awaited<ReturnType<typeof discoverWorkflowsWithConfig>>;

interface ProviderSelection {
  providers: SelectedProviders;
  workflowNeedsProvider: boolean;
  /** Each workflow that did not resolve, in discovery order. */
  failures: { workflowName: string; error: unknown }[];
}

/**
 * The providers the profile and the discovered workflows select, each with every distinct
 * model selected for it: its `assistants.<id>.model`, each model a workflow node resolves to
 * for it, and the model of each tier or alias that binds it. Checking only one would let a
 * missing credential for another backend pass doctor and fail the run. A workflow node
 * resolves the way a run's preflight does; one that does not resolve is recorded and the
 * rest still count.
 */
function resolveSelectedProviders(
  config: MergedConfig,
  workflows: Discovered['workflows'],
  aiProfile: ResolvedAiProfile
): ProviderSelection {
  const assistantModels = assistantModelDefaults(config);
  const selected = new Map<string, Set<string>>();
  const select = (provider: string, model: string | undefined) => {
    let models = selected.get(provider);
    if (!models) {
      const assistantModel = assistantModels[provider];
      models = new Set(assistantModel !== undefined ? [assistantModel] : []);
      selected.set(provider, models);
    }
    if (model !== undefined) models.add(model);
  };
  // Both defaults count. The user-scope default supplies a provider only to tiers no layer
  // binds, so explicit tier and alias bindings keep theirs (`buildBaseAiProfile`), and a
  // workflow without its own provider still runs on the install default, `config.assistant`.
  for (const id of [config.assistant, aiProfile.defaultProvider])
    if (id !== undefined) select(id, undefined);
  let workflowNeedsProvider = false;
  const failures: ProviderSelection['failures'] = [];
  for (const { workflow } of workflows) {
    try {
      const scope = resolveWorkflowModelScope(
        workflow,
        config.assistant,
        assistantModels,
        aiProfile
      );
      for (const { provider, model } of collectRunCredentialRequirements(
        providerRegistry,
        workflow,
        { config, aiProfile, scope }
      )) {
        select(provider, model);
        workflowNeedsProvider = true;
      }
    } catch (error) {
      failures.push({ workflowName: workflow.name, error });
    }
  }
  for (const { provider, model } of Object.values(aiProfile.aliases)) select(provider, model);
  return { providers: selected, workflowNeedsProvider, failures };
}

/** Without a default provider, fails on the first workflow that needs one. */
function checkProviderSelection(selection: ProviderSelection): CheckResult {
  const [failure] = selection.failures;
  if (!failure)
    return selection.workflowNeedsProvider
      ? providers.pass('Workflows select their providers explicitly')
      : providers.pass('Discovered workflows need no provider');
  const { error, workflowName } = failure;
  const message =
    error instanceof NoDefaultProviderError
      ? `${workflowName} needs a default provider. Run ${DEFAULT_PROVIDER_COMMANDS.map(command => `\`${command}\``).join(' or ')}.`
      : error instanceof Error
        ? error.message
        : String(error);
  return providers.fail(message, fixesOf(error));
}
