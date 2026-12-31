import { isRecord } from '@archon/paths/record';

/**
 * The load error for a raw `assistants:` block that sets the removed Pi cap, or undefined when
 * it does not. Read from raw input, before any schema and without the provider registry: an
 * unregistered Pi's block is not checked, and an older installed Pi plugin still accepts the
 * key, so the limit would be lost without a word. It never repeats the configured value.
 */
export function retiredPiCapError(assistants: unknown): string | undefined {
  if (!isRecord(assistants) || !isRecord(assistants.pi)) return undefined;
  if (!Object.hasOwn(assistants.pi, 'maxConcurrent')) return undefined;
  return (
    'assistants.pi.maxConcurrent has been removed. ' +
    'Set concurrency.providers.pi in ~/.archon/config.yaml instead, and delete this line.'
  );
}
