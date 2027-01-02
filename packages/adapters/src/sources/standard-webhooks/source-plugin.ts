import { createHash, createHmac, randomUUID, timingSafeEqual } from 'node:crypto';
import { isAbsolute } from 'node:path';
import { z } from 'zod';
import { jsonValueSchema, type JsonValue } from '@archon/workflows/output-ref';
import {
  itemMappingSchema,
  mappedItemKey,
  type ItemMapping,
} from '@archon/workflows/schemas/item-mapping';
import type { MappingFault } from '@archon/workflows/schemas/mapping-fault';
import {
  resourceStartBindingIntentSchema,
  type ResourceStartBindingIntent,
  type SourceReceiptAcceptance,
  type SourceReceiptInput,
} from '@archon/workflows/schemas/resource-start';
import { eventDerivedIntentMask } from '@archon/workflows/schemas/event-derived-intent';
import type {
  BindingProblem,
  ConfiguredBinding,
  SourceBindingDescription,
  SplitSourceConfig,
  WebhookSourcePluginFactory,
  WebhookSourceRequest,
  WebhookSourceResult,
} from '@archon/workflows/webhook-source-plugin';
import { isJsonPointer, resolveJsonPointer } from '@archon/workflows/json-pointer';

function decodeSigningSecret(name: string, secret: string | undefined): Buffer {
  const encoded = secret?.startsWith('whsec_') ? secret.slice(6) : '';
  const decoded = Buffer.from(encoded, 'base64');
  if (decoded.length === 0 || decoded.toString('base64') !== encoded)
    throw new Error(
      `signingSecretEnv names ${name}, which must hold whsec_ followed by valid base64 in this process's environment`
    );
  return decoded;
}

function verifySignature(request: WebhookSourceRequest, secret: Buffer): boolean {
  const id = request.headers['webhook-id'];
  const timestamp = request.headers['webhook-timestamp'];
  const signatures = request.headers['webhook-signature'];
  if (!id || !timestamp || !signatures || !/^[0-9]+$/.test(timestamp)) return false;
  const seconds = Number(timestamp);
  const received = Date.parse(request.receivedAt) / 1000;
  if (
    !Number.isSafeInteger(seconds) ||
    !Number.isFinite(received) ||
    Math.abs(received - seconds) > 300
  )
    return false;
  const expected = Buffer.from(
    createHmac('sha256', secret).update(`${id}.${timestamp}.${request.body}`).digest('base64')
  );
  return signatures.split(' ').some(entry => {
    if (!entry.startsWith('v1,')) return false;
    const candidate = Buffer.from(entry.slice(3));
    return candidate.length === expected.length && timingSafeEqual(candidate, expected);
  });
}

const bindingSchema = resourceStartBindingIntentSchema
  .omit({
    bindingRevision: true,
    ...eventDerivedIntentMask,
    itemKey: true,
    wake: true,
    // Only an asks-settled binding grants a limit one more start.
    grants: true,
  })
  .extend({
    inputMapping: z.record(
      z.string().min(1),
      z.string().refine(isJsonPointer, 'Invalid JSON Pointer')
    ),
    // `prefix` is required: without it a sender could name any item, such as `issue-42`.
    item: itemMappingSchema.required({ prefix: true }).optional(),
  })
  .strict()
  .superRefine(({ inputMapping, item }, context) => {
    if (item && !Object.hasOwn(inputMapping, item.field))
      context.addIssue({
        code: 'custom',
        path: ['item', 'field'],
        message: `'${item.field}' is not an input of inputMapping`,
      });
  });

export const standardWebhooksSourceConfigSchema = z
  .object({ version: z.literal(1), signingSecretEnv: z.string().min(1) })
  .strict();

type StandardWebhooksBinding = z.infer<typeof bindingSchema>;

/** One configured binding, checked alone, or every problem that refuses it. */
function checkBinding({
  binding,
  settings,
}: ConfiguredBinding): { binding: StandardWebhooksBinding } | { refused: BindingProblem[] } {
  const parsed = bindingSchema.safeParse(binding);
  const refused = [
    ...(parsed.success
      ? isAbsolute(parsed.data.launch.cwd)
        ? []
        : [{ path: 'binding.launch.cwd', message: 'Expected an absolute execution path' }]
      : parsed.error.issues.map(issue => ({
          path: ['binding', ...issue.path].map(String).join('.'),
          message: issue.message,
        }))),
    ...Object.entries(settings ?? {}).flatMap(([name, value]) =>
      value === undefined
        ? []
        : [{ path: `settings.${name}`, message: 'a Standard Webhooks message carries no label' }]
    ),
  ];
  return parsed.success && refused.length === 0 ? { binding: parsed.data } : { refused };
}

function describe({ bindingId, launch }: StandardWebhooksBinding): SourceBindingDescription {
  return {
    bindingId,
    event: 'webhook',
    workflow: launch.workflowName,
    cwd: launch.cwd,
    reads: [],
    delivered: true,
    unserved:
      'a Standard Webhooks message is not observed; it starts from its signed delivery to archon serve',
  };
}

type EvaluatedBinding = NonNullable<SourceReceiptAcceptance['evaluatedBindings']>[number];

/**
 * The item key a message's value makes. Agents read keys in attention, so text a stranger wrote
 * must not break out of one: a value with white space or a control character makes none. The rule
 * is this source's own, since a GitHub binding may map a check's name, which can hold spaces.
 */
function messageItemKey(item: ItemMapping, value: unknown): ReturnType<typeof mappedItemKey> {
  if (typeof value === 'string' && /[\s\p{Cc}]/u.test(value))
    return {
      ok: false,
      problem: 'unusable',
      reason: `field '${item.field}' contains white space or a control character`,
    };
  return mappedItemKey(item, value);
}

/** The start one binding makes of a message, or why the message does not fit it. */
function evaluateBinding(
  { inputMapping, item, ...binding }: StandardWebhooksBinding,
  payload: JsonValue
): { start: ResourceStartBindingIntent } | { rejected: EvaluatedBinding } {
  const bindingRevision = createHash('sha256')
    .update(JSON.stringify({ ...binding, inputMapping, item }))
    .digest('hex');
  // The binding as configured, no event input: a rejection keeps it to name and place it.
  const template = resourceStartBindingIntentSchema.parse({ ...binding, bindingRevision });
  // A rejection names no item, also when the item mapped: on an item it would leave its entry in
  // attention, and later work there, which never read the message, would take it off the list.
  const rejected = (reason: string, fault: MappingFault) => ({
    rejected: {
      bindingId: binding.bindingId,
      bindingRevision,
      status: 'rejected' as const,
      reason,
      fault,
      intent: template,
    },
  });
  const mapped = new Map<string, JsonValue>();
  for (const [input, pointer] of Object.entries(inputMapping)) {
    const value = resolveJsonPointer(payload, pointer);
    if (value === undefined)
      return rejected(`Input '${input}': pointer ${pointer} did not resolve`, {
        kind: 'input',
        input,
        field: pointer,
        problem: 'missing',
      });
    mapped.set(input, value);
  }
  const start = { ...template, eventInputs: Object.fromEntries(mapped) };
  if (!item) return { start };
  const itemKey = messageItemKey(item, mapped.get(item.field));
  return itemKey.ok
    ? { start: { ...start, itemKey: itemKey.key } }
    : rejected(`Item: ${itemKey.reason}`, {
        kind: 'item',
        field: item.field,
        problem: itemKey.problem,
      });
}

export const splitConfig: SplitSourceConfig = raw => {
  const { bindings, ...config } = z
    .looseObject({ bindings: z.array(z.looseObject({ bindingId: z.string().min(1) })) })
    .parse(raw);
  return { config, bindings: bindings.map(binding => ({ binding })) };
};

const createStandardWebhooksSource: WebhookSourcePluginFactory = ({
  sourceInstanceId,
  config: rawConfig,
  bindings: configured,
  observingOnly,
}) => {
  const config = standardWebhooksSourceConfigSchema.parse(rawConfig);
  const secret = observingOnly
    ? undefined
    : decodeSigningSecret(config.signingSecretEnv, process.env[config.signingSecretEnv]);
  const checked = configured.map(entry => ({
    bindingId: entry.binding.bindingId,
    result: checkBinding(entry),
  }));
  const sourceBindings = checked.flatMap(({ result }) =>
    'binding' in result ? [result.binding] : []
  );
  /** A verified message mapped by the bindings as they are now: on arrival, or kept since. */
  const map = async (request: WebhookSourceRequest): Promise<SourceReceiptAcceptance> => {
    const receipt: SourceReceiptInput = {
      id: randomUUID(),
      sourceInstanceId,
      deliveryId: request.headers['webhook-id'],
      contentDigest: createHash('sha256').update(request.body).digest('hex'),
      receivedAt: request.receivedAt,
      occurredAt: null,
      sourceActor: null,
    };
    let payload: JsonValue;
    try {
      payload = jsonValueSchema.parse(JSON.parse(request.body));
    } catch {
      return { receipt, outcome: 'malformed', reason: 'invalid_json', bindings: [] };
    }
    const bindings: ResourceStartBindingIntent[] = [];
    const evaluatedBindings: EvaluatedBinding[] = [];
    for (const binding of sourceBindings) {
      const evaluated = evaluateBinding(binding, payload);
      if ('start' in evaluated) bindings.push(evaluated.start);
      else evaluatedBindings.push(evaluated.rejected);
    }
    const [first, ...rest] = bindings;
    return {
      receipt,
      evaluatedBindings,
      // The sender resends the message under its id, which maps it again.
      route: { kind: 'resend', messageId: request.headers['webhook-id'] },
      ...(first
        ? { outcome: 'matched', bindings: [first, ...rest] }
        : { outcome: 'unmatched', bindings: [] }),
    };
  };
  return {
    bindings: checked.map(({ bindingId, result }) =>
      'binding' in result ? describe(result.binding) : { bindingId, refused: result.refused }
    ),
    kept: { headers: ['webhook-id'], map },
    async receive(request): Promise<WebhookSourceResult> {
      if (secret === undefined || !verifySignature(request, secret))
        return { status: 'rejected', reason: 'unauthenticated' };
      return { status: 'received', acceptance: await map(request) };
    },
  };
};
export default createStandardWebhooksSource;
