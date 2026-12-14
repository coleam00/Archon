import { CONFIG_ERROR_MESSAGE_KEY, type MAINTAINED_PROVIDER_IDS } from '@archon/provider-contract';
import type { ProviderPluginDescriptor } from '@archon/provider-contract/plugin/wire';
import { descriptor as claude } from './claude/descriptor';
import { descriptor as codex } from './codex/descriptor';
import { descriptor as pi } from './community/pi/descriptor';

export const maintainedDescriptors = { claude, codex, pi } satisfies Record<
  (typeof MAINTAINED_PROVIDER_IDS)[number],
  ProviderPluginDescriptor
>;

/** A field schema no value satisfies: `false`, or `not` against an empty schema. */
function acceptsNoValue(field: unknown): boolean {
  if (field === false) return true;
  if (typeof field !== 'object' || field === null || Array.isArray(field)) return false;
  const constraints = Object.entries(field).filter(
    ([key]) => key !== 'description' && key !== CONFIG_ERROR_MESSAGE_KEY
  );
  const [keyword, value] = constraints[0] ?? [];
  return (
    constraints.length === 1 &&
    keyword === 'not' &&
    typeof value === 'object' &&
    value !== null &&
    Object.keys(value).length === 0
  );
}

/**
 * Settings a bundled provider declares process-scoped, keyed by setting name, with the
 * provider's own reason as the value: its install schema accepts the key and its run
 * schema accepts no value for it. A repository default or a per-run layer would drop
 * such a setting silently, so config load refuses it.
 *
 * This reads the descriptor rather than the registry, so a host without the provider's
 * executable refuses the setting too. The keys and reasons come from the provider's own
 * schemas; nothing here names a setting.
 */
export function processScopedProviderSettings(provider: string): ReadonlyMap<string, string> {
  const descriptor = maintainedDescriptors[provider as keyof typeof maintainedDescriptors];
  const properties = descriptor?.config?.run.properties;
  if (typeof properties !== 'object' || properties === null || Array.isArray(properties)) {
    return new Map();
  }
  const settings = new Map<string, string>();
  for (const [key, field] of Object.entries(properties)) {
    if (!acceptsNoValue(field)) continue;
    const reason =
      typeof field === 'object' && field !== null
        ? Reflect.get(field, CONFIG_ERROR_MESSAGE_KEY)
        : undefined;
    settings.set(
      key,
      typeof reason === 'string'
        ? reason
        : 'the provider accepts this setting only at install scope'
    );
  }
  return settings;
}
