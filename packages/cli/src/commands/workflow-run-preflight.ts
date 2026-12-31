import type { CliReaders } from '../utils/command-host';
import type { UserAiPrefsLayer } from '@archon/workflows/base-ai-profile';
import type { WorkflowDeps } from '@archon/workflows/deps';
import {
  isTierName,
  selectModelRef,
  buildAiProfile,
  TIER_NAMES,
  type TierName,
  type RawTiersConfig,
  type ResolvedAiProfile,
} from '@archon/workflows/model-validation';
import { BUNDLED_VERSION, readTierNoticeState, markTierNoticeShown } from '@archon/paths';
import { assertWorkflowRequirementsMet } from '@archon/workflows/utils/workflow-requirements';
import type { RequirementBearingWorkflow } from '@archon/workflows/utils/workflow-requirements';
import { formatDeprecationNotice } from '@archon/workflows/deprecation';
import { resolveContinuationWorkflow } from '@archon/workflows/run-source';
import type {
  WorkflowDefinition,
  WorkflowSource,
  WorkflowWithSource,
} from '@archon/workflows/schemas/workflow';
import { executionUserIdOf, requireStartActor } from '@archon/core/operations/run-authorization';
import type { CliUser } from '../utils/cli-user';
import { getLog } from './workflow-shared';

/**
 * Capability gate for a run the CLI resumes in-process.
 *
 * Mirrors the start drain's `requires: [github]` enforcement
 * (`assertBindingRequirements` in core's resource-start-host.ts) so a workflow that
 * declares `requires: [github]` is hard-blocked BEFORE any container restart or AI
 * cost when the acting CLI user hasn't connected their GitHub identity. Throws WorkflowRequirementError, surfaced by
 * the CLI top-level handler (cli.ts) as a clean, actionable `Error: ...` line.
 *
 * No-op on solo PAT installs: `host.deps.isPerUserGitHubEnabled?.()` is false unless the
 * GitHub App + TOKEN_ENCRYPTION_KEY are both configured — identical semantics
 * to the drain's gate.
 */
export async function assertCliWorkflowRequirementsMet(
  host: CliReaders,
  workflow: RequirementBearingWorkflow,
  cliUser: CliUser
): Promise<void> {
  if (!host.deps.isPerUserGitHubEnabled?.() || !workflow.requires?.length) return;

  // A failed token read means "not connected": fail closed, never silently allow.
  const userId = executionUserIdOf(requireStartActor(cliUser));
  let githubConnected = false;
  if (userId) {
    try {
      githubConnected = Boolean(await host.deps.getUserGithubToken?.(userId));
    } catch (error) {
      getLog().warn({ err: error as Error, userId }, 'cli.requirement_gate_token_read_failed');
    }
  }

  assertWorkflowRequirementsMet(workflow, { githubConnected });
}

/**
 * Print a one-time per-version tier notice to stderr when the workflow uses
 * unconfigured tier-keyword nodes (small/medium/large resolving via built-in
 * defaults). Suppressed under --quiet. Uses the same 7-char tier column as
 * `archon ai tier list`.
 */
export async function maybePrintTierNotice(
  host: CliReaders,
  workflow: Pick<WorkflowDefinition, 'model'> & {
    readonly nodes: readonly WorkflowDefinition['nodes'][number][];
  },
  cwd: string,
  cliUserId: string | undefined,
  quiet: boolean | undefined
): Promise<void> {
  if (quiet) return;

  // Collect tier keywords used by the workflow-level default and per-node overrides.
  // A preference list counts by the ref it selects: first with no aliases, to skip the
  // config load when no node can land on a tier, then against the configured aliases.
  const refs = [
    workflow.model,
    ...workflow.nodes.map(node => ('model' in node ? node.model : undefined)),
  ];
  const tiersSelected = (aliases?: ResolvedAiProfile['aliases']): Set<TierName> => {
    const tiers = new Set<TierName>();
    for (const ref of refs) {
      const selected = selectModelRef(ref, aliases ? { aliases } : undefined);
      if (selected !== undefined && isTierName(selected)) tiers.add(selected);
    }
    return tiers;
  };
  if (tiersSelected().size === 0) return;

  // Load install config to see which tiers are explicitly configured.
  let config: Awaited<ReturnType<WorkflowDeps['loadConfig']>>;
  try {
    config = await host.deps.loadConfig(cwd);
  } catch (err) {
    getLog().debug({ err }, 'tier_notice.config_load_failed');
    return;
  }
  const configuredTiers: RawTiersConfig = config.tiers ?? {};

  // Layer in the CLI user's personal tier prefs.
  const prefs = await readTierNoticePrefs(host, cliUserId);
  if (!prefs) return;
  const userTiers: RawTiersConfig = prefs.tiers ?? {};

  // A list whose alias is configured runs on that alias, not on a tier.
  const usedTiers = tiersSelected({ ...config.aliases, ...prefs.aliases });

  // Only notify when at least one used tier is unconfigured (built-in default).
  const hasUnconfigured = [...usedTiers].some(t => !configuredTiers[t] && !userTiers[t]);
  if (!hasUnconfigured) return;

  // One-time per Archon version (a version bump may ship new tier defaults).
  const version = BUNDLED_VERSION;
  if (readTierNoticeState()?.shownForVersion === version) return;

  // Build the resolved profile for the effective default assistant.
  const effectiveAssistant = prefs.defaultProvider ?? config.assistant;
  let aliases: ReturnType<typeof buildAiProfile>['aliases'];
  try {
    aliases = buildAiProfile(effectiveAssistant, {
      globalTiers: configuredTiers,
      userTiers,
    }).aliases;
  } catch (err) {
    // Non-fatal: a corrupt tier/alias config can make buildAiProfile throw —
    // skip the notice rather than blocking the run.
    getLog().debug({ err }, 'tier_notice.build_profile_failed');
    return;
  }

  const notice = formatTierNotice(effectiveAssistant, aliases);
  if (notice === undefined) return;
  process.stderr.write(notice);

  markTierNoticeShown(version);
}

/**
 * The CLI user's preferences; undefined when they, or their default, cannot be used. The
 * notice would then name defaults the user may have replaced.
 */
async function readTierNoticePrefs(
  host: CliReaders,
  cliUserId: string | undefined
): Promise<UserAiPrefsLayer | undefined> {
  if (!cliUserId) return {};
  try {
    const prefs = (await host.deps.getUserAiPrefs?.(cliUserId)) ?? {};
    return prefs.unusableDefault ? undefined : prefs;
  } catch (err) {
    getLog().debug({ err }, 'tier_notice.user_prefs_load_failed');
    return undefined;
  }
}

function formatTierNotice(
  effectiveAssistant: string | undefined,
  aliases: ResolvedAiProfile['aliases']
): string | undefined {
  const tierLines: string[] = [];
  for (const t of TIER_NAMES) {
    const preset = aliases[t];
    if (preset) tierLines.push(`     ${t.padEnd(7)} → ${preset.provider}/${preset.model}`);
  }
  // Only claude and codex ship built-in tier defaults. With none for this
  // provider there is nothing truthful to announce — the run's tier
  // resolution fails loudly with the full configuration guidance, and this
  // notice must not claim defaults are in play. Not marked shown: once the
  // operator configures tiers for a provider WITH built-ins, the one-time
  // notice should still fire.
  if (tierLines.length === 0) return;
  const lines: string[] = [
    "ℹ️  This workflow uses model tiers (small/medium/large). You haven't configured them —",
    `   using built-in defaults for '${effectiveAssistant}':`,
    ...tierLines,
  ];
  // Plan-dependent 1M note for the large→opus row (the CLI can't detect the plan).
  const largePreset = aliases.large;
  if (largePreset?.provider === 'claude' && largePreset.model === 'opus') {
    lines.push(
      '   (Opus runs a 1M context window on API keys and Max/Team/Enterprise;',
      "    on Pro it's 200K unless you set the `large` tier to `opus[1m]`.)"
    );
  }
  lines.push(
    '   Customize: `archon ai tier set <tier> <provider> <model>`',
    '              or `tiers:` in .archon/config.yaml',
    '   See anytime: `archon ai tier list`           (shown once per version)',
    ''
  );
  return lines.join('\n') + '\n';
}

/**
 * Print a workflow's parse warnings (keys the engine silently drops) to stderr.
 *
 * stderr rather than stdout so `--json` callers keep a parseable payload while
 * still being told; `console.warn` rather than the logger because `--json` sets
 * the log level to silent, which is exactly the case this has to survive.
 */
export function emitParseWarnings(
  parseWarnings: readonly string[] | undefined,
  workflowName: string
): void {
  if (!parseWarnings || parseWarnings.length === 0) return;
  console.warn(`Warning: '${workflowName}' declares keys the engine ignores:`);
  for (const warning of parseWarnings) {
    console.warn(`  - ${warning}`);
  }
}

/**
 * Print the parse warnings of the definition a queued or admitted start froze, the ones its run
 * records. Read from the start's launch: a queued start has no run row yet, and an admitted
 * run's own process may not have written its event.
 *
 * The start is already recorded, so a read that fails is reported and does not fail the command.
 */
export async function printStartParseWarnings(host: CliReaders, requestId: string): Promise<void> {
  try {
    const request = await host.deps.store.getResourceStartRequest(requestId);
    if (!request) throw new Error(`Start '${requestId}' has no recorded launch.`);
    const { run, execution } = request.launch;
    const frozen = await resolveContinuationWorkflow(
      host.deps,
      // Retention removes only an ended run's files, and this start was just made.
      { ...run, files_retired_at: null },
      execution.cwd
    );
    if (!frozen) throw new Error(`Start '${requestId}' has no frozen workflow source.`);
    emitParseWarnings(frozen.parseWarnings, frozen.workflow.name);
  } catch (error) {
    getLog().warn({ err: error as Error, requestId }, 'cli.start_parse_warnings_read_failed');
    console.warn(
      `Warning: could not read which workflow keys the engine ignores for run ${requestId}: ${(error as Error).message}`
    );
  }
}

/**
 * Print a deprecated workflow's removal notice (#2781) to stderr.
 *
 * Same channel as emitParseWarnings: stderr keeps `--json` stdout parseable,
 * and `console.warn` survives `--json`'s log silencing. Not gated on --quiet —
 * a user driving runs programmatically still has to learn the default they
 * picked is scheduled for removal.
 */
export function emitDeprecationNotice(
  workflow: Pick<WorkflowDefinition, 'name' | 'deprecated'>
): void {
  const notice = formatDeprecationNotice(workflow);
  if (notice) console.warn(notice);
}

export function countWorkflowSources(
  workflows: readonly WorkflowWithSource[]
): Record<WorkflowSource, number> {
  return workflows.reduce<Record<WorkflowSource, number>>(
    (counts, entry) => {
      counts[entry.source] += 1;
      return counts;
    },
    { bundled: 0, global: 0, project: 0, installed: 0 }
  );
}
