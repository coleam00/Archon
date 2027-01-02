/**
 * The generated part of a pack's file, apart from what records its origin and what the user
 * chose, and how two of them compare. `pack bindings` records the part's digest in the file
 * (`pack.digest`), so an apply can tell a pack change from an edit by hand.
 */
import { createHash } from 'node:crypto';
import { isRecord } from '@archon/paths/record';

/** An event binding's file or a trigger file. An event or clock rule has `settings` too. */
export type GeneratedFileKind = 'event' | 'trigger';

/** A value as JSON with every object's keys sorted, so key order never reads as a change. */
export function sortedJson(value: unknown): string | undefined {
  return JSON.stringify(value, (_key, entry: unknown) =>
    isRecord(entry)
      ? Object.fromEntries(Object.entries(entry).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)))
      : entry
  );
}

/**
 * What the pack generates in a file: of an event file its `binding`, never `settings`, the
 * source or a key a newer Archon added; of any other file all of it but `pack` and a clock rule's
 * `settings`. Installs store the digest of this part, so it must stay the same for a file that has
 * neither: one that changed would read as edited by hand, and no apply would update it again.
 */
export function generatedPart(document: unknown, kind: GeneratedFileKind): unknown {
  if (!isRecord(document)) return undefined;
  if (kind === 'event') return document.binding;
  const { pack: _pack, settings: _settings, ...part } = document;
  return part;
}

/** `pack.digest`: a stored contract, see `triggerProvenanceSchema`. */
export function generatedDigest(part: unknown): string {
  return createHash('sha256')
    .update(sortedJson(part) ?? '')
    .digest('hex');
}

/**
 * The dotted paths at which two objects differ: objects are walked key by key, and anything
 * else (arrays, values, a type mismatch) is compared whole at its own path. Empty when they
 * are equal.
 */
export function differingFields(
  a: Record<string, unknown>,
  b: Record<string, unknown>,
  path = ''
): string[] {
  return [...new Set([...Object.keys(a), ...Object.keys(b)])].sort().flatMap(key => {
    const at = path === '' ? key : `${path}.${key}`;
    const [left, right] = [a[key], b[key]];
    if (isRecord(left) && isRecord(right)) return differingFields(left, right, at);
    return sortedJson(left) === sortedJson(right) ? [] : [at];
  });
}

/**
 * The binding id of an event file in `--out`; undefined for any other file there. A trigger
 * file always has `sourceInstanceId` (`triggerConfigSchema`), and an event file gets one only
 * when it is registered.
 */
export function eventBindingId(value: unknown): string | undefined {
  if (!isRecord(value) || value.sourceInstanceId !== undefined || !isRecord(value.binding))
    return undefined;
  const { bindingId } = value.binding;
  return typeof bindingId === 'string' ? bindingId : undefined;
}

/** A generated document as `pack bindings` writes it to a file. */
export function fileText(document: unknown): string {
  return `${JSON.stringify(document, null, 2)}\n`;
}

/** Whether adding a label starts an event binding, so the user may choose its labellers. */
export function isLabelBinding(binding: unknown): boolean {
  return (
    isRecord(binding) && isRecord(binding.selector) && binding.selector.kind === 'label.changed'
  );
}
