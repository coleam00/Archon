/**
 * What a dry run shows of a simulation. Outputs stay as the code wrote them while the
 * simulation runs, because later nodes and fixture checks read them, so secrets are masked
 * here, once, in the finished result.
 */
import { redactCredentialValues } from '@archon/paths/credential-redaction';
import type { WorkflowConfig } from '../deps';
import { shellQuote } from '../dag/shell-quote';
import type { JsonValue } from '../output-ref';
import { configCredentialValues } from '../config-credentials';
import type { DryRunFire } from './fires';
import type { DryRunResult, DryRunTraceEntry } from './schemas';

type DryRunCredentials = Pick<
  WorkflowConfig,
  'envVars' | 'protectedEnvKeys' | 'protectedCredentialValues'
>;

type Mask = (text: string) => string;

/** `value` with every text in it masked, keys included; a number that holds a secret becomes text. */
function maskJson(value: JsonValue, mask: Mask): JsonValue {
  if (typeof value === 'string') return mask(value);
  if (typeof value === 'number') {
    const text = String(value);
    const masked = mask(text);
    return masked === text ? value : masked;
  }
  if (Array.isArray(value)) return value.map(item => maskJson(item, mask));
  return value !== null && typeof value === 'object' ? maskRecord(value, mask) : value;
}

function maskRecord(
  record: Readonly<Record<string, JsonValue>>,
  mask: Mask
): Record<string, JsonValue> {
  return Object.fromEntries(
    Object.entries(record).map(([key, value]) => [mask(key), maskJson(value, mask)])
  );
}

function maskLabels(labels: Readonly<Record<string, string>>, mask: Mask): Record<string, string> {
  return Object.fromEntries(Object.entries(labels).map(([key, value]) => [mask(key), mask(value)]));
}

function shownAsk(
  ask: NonNullable<DryRunTraceEntry['attentionAsk']>,
  mask: Mask
): DryRunTraceEntry['attentionAsk'] {
  const { options, recommendation, labels } = ask;
  return {
    ...ask,
    ...(options && {
      options: options.map(({ id, label, does }) => ({
        id: mask(id),
        ...(label !== undefined && { label: mask(label) }),
        ...(does !== undefined && { does: mask(does) }),
      })),
    }),
    ...(recommendation && {
      recommendation: {
        ...recommendation,
        option: mask(recommendation.option),
        why: mask(recommendation.why),
      },
    }),
    ...(labels && { labels: maskLabels(labels, mask) }),
  };
}

function shownEntry(entry: DryRunTraceEntry, mask: Mask): DryRunTraceEntry {
  return {
    ...entry,
    ...(entry.resolvedText !== undefined && { resolvedText: mask(entry.resolvedText) }),
    ...(entry.output !== undefined && { output: mask(entry.output) }),
    ...(entry.attentionAsk && { attentionAsk: shownAsk(entry.attentionAsk, mask) }),
  };
}

/** The texts the code that fired gave; model names, and what the engine wrote, stay. */
function shownFire(fire: DryRunFire, mask: Mask): DryRunFire {
  const { target, item, startOverrides } = fire;
  return {
    ...fire,
    target:
      target.kind === 'file'
        ? { ...target, file: mask(target.file) }
        : {
            ...target,
            pack: mask(target.pack),
            rule: mask(target.rule),
            project: target.project === null ? null : mask(target.project),
          },
    inputs: maskRecord(fire.inputs, mask),
    item: item.kind === 'key' ? { ...item, key: mask(item.key) } : item,
    deliveryId: fire.deliveryId === null ? null : mask(fire.deliveryId),
    ...(startOverrides?.config && {
      startOverrides: {
        ...startOverrides,
        config: { ...startOverrides.config, path: mask(startOverrides.config.path) },
      },
    }),
  };
}

/**
 * `result` with the secrets Archon knows masked in every text a node or its code can write.
 * Names, states and causes come from the workflow file and stay. A reason was masked when it
 * was recorded, by the rule for failure text (`failure-text.ts`), which keeps an exit code
 * readable; masking it again here, by every value, would not.
 */
export function shownDryRunResult(
  result: DryRunResult,
  config: DryRunCredentials = {}
): DryRunResult {
  // Resolved shell text holds an upstream output in quotes, which splits a value at each `'`.
  const values = configCredentialValues(config).flatMap(value => [
    value,
    shellQuote(value).slice(1, -1),
  ]);
  const mask: Mask = text => redactCredentialValues(text, values);
  return {
    ...result,
    trace: result.trace.map(entry => shownEntry(entry, mask)),
    notices: result.notices.map(notice => ({
      ...notice,
      text: mask(notice.text),
      labels: maskLabels(notice.labels, mask),
    })),
    fires: result.fires.map(fire => shownFire(fire, mask)),
    ...(result.summary !== undefined && { summary: mask(result.summary) }),
  };
}
