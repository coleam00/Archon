import {
  TIER_NAMES,
  type RawAliasEntry,
  type RawTiersConfig,
} from '@archon/workflows/model-validation';

export function buildTierRows(
  configured: RawTiersConfig,
  userTiers: RawTiersConfig,
  defaults: Record<string, RawAliasEntry>
) {
  const toEntry = (
    set: RawAliasEntry | undefined
  ): { provider: string; model: string; effort?: string } | null =>
    set ? { provider: set.provider, model: set.model, effort: set.effort } : null;
  return TIER_NAMES.map(tier => {
    const installEntry = toEntry(configured[tier]);
    const userEntry = toEntry(userTiers[tier]);
    const def = toEntry(defaults[tier]);
    return {
      tier,
      configured: installEntry,
      user: userEntry,
      default: def,
      effective: userEntry ?? installEntry ?? def,
    };
  });
}

/** The listing's header: the install's default assistant and yours, or how to set one. */
function tierListHeader(install: string | undefined, yours: string | undefined): string {
  if (!install && !yours)
    return 'Model tiers (no default assistant; set one with: archon ai default <provider>):';
  return `Model tiers (default assistant: ${install ?? 'none'}${yours ? `; yours: ${yours}` : ''}):`;
}

export function printTierList(
  defaultAssistant: string | undefined,
  userDefaultAssistant: string | undefined,
  rows: ReturnType<typeof buildTierRows>
): void {
  console.log(tierListHeader(defaultAssistant, userDefaultAssistant));
  for (const r of rows) {
    const label = r.tier.padEnd(7);
    if (r.user) {
      const eff = r.user.effort ? ` (effort: ${r.user.effort})` : '';
      console.log(`  ${label} ${r.user.provider}/${r.user.model}${eff} [just you]`);
    } else if (r.configured) {
      const eff = r.configured.effort ? ` (effort: ${r.configured.effort})` : '';
      console.log(`  ${label} ${r.configured.provider}/${r.configured.model}${eff}`);
    } else if (r.default) {
      console.log(`  ${label} (default: ${r.default.provider}/${r.default.model})`);
    } else {
      console.log(`  ${label} (unset)`);
    }
  }
}
