/** The operator's next step for a plugin that must be replaced or repaired, by what launches it. */
import {
  PluginDiscoveryError,
  type DiscoveredPlugin,
  type PluginCandidate,
  type PluginOrigin,
} from './discovery';

const UPDATE_RECEIPT =
  "if `archon plugin list` shows a forge receipt for it, run `archon plugin update <id>` with that receipt's id, or the repair command the list prints for it; otherwise";

/**
 * How the operator gets a plugin version that serves a missing operation. Forge reads
 * no receipts, so it cannot tell whether `archon plugin add` owns what runs; it names
 * what runs and leaves ownership to `archon plugin list`, which shows each forge
 * receipt's executable. A configured entry's args are not echoed: they may hold a secret.
 */
export function replacePluginStep({ metadata, origin, command }: DiscoveredPlugin): string {
  const plugin = `plugin ${metadata.name} ${metadata.version}`;
  const owned = `${UPDATE_RECEIPT} replace it with a version that supports the operation.`;
  switch (origin) {
    case 'scanned':
      return `Update ${command}, which runs ${plugin}: ${owned}`;
    case 'configured':
      return `Update the executable or script that the \`forge\` entry for ${plugin} in Archon's config runs: ${owned}`;
    case 'source':
      return `Update Archon: this source checkout runs ${plugin}, so a newer revision is where a version that supports the operation comes from.`;
  }
}

/**
 * How the operator repairs the plugins whose failure `errors` carry, or undefined when they
 * carry none: one sentence for each way a plugin is launched. A configured entry's args are not
 * echoed: they may hold a secret.
 */
export function repairPluginStep(errors: readonly unknown[]): string | undefined {
  const failed = errors.flatMap(error =>
    error instanceof PluginDiscoveryError ? error.failed : []
  );
  const from = (origin: PluginOrigin): PluginCandidate[] =>
    failed.flatMap(({ candidate }) => (candidate.origin === origin ? [candidate] : []));
  const steps: string[] = [];
  const configured = from('configured').map(({ expectedName }) => expectedName);
  if (configured.length > 0)
    steps.push(
      `For each \`forge\` entry in Archon's config that failed (${configured.join(', ')}), run its command and args with \`metadata\` added to see what the plugin prints, then repair the plugin or remove the entry. Every forge call fails until then.`
    );
  for (const { command } of from('scanned'))
    steps.push(`Update ${command}: ${UPDATE_RECEIPT} repair or remove that file.`);
  if (from('source').length > 0)
    steps.push(
      "This Archon runs its own plugin from a source checkout: run `bun install` in Archon's checkout, or update Archon."
    );
  return steps.length > 0 ? steps.join(' ') : undefined;
}
