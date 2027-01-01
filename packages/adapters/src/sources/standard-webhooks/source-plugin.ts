import { createHash, createHmac, randomUUID, timingSafeEqual } from 'node:crypto';
import { isAbsolute } from 'node:path';
import { z } from 'zod';
import { jsonValueSchema, type JsonValue } from '@archon/workflows/output-ref';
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
  })
  .strict();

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
    const evaluatedBindings: NonNullable<SourceReceiptAcceptance['evaluatedBindings']> = [];
    for (const { inputMapping, ...binding } of sourceBindings) {
      const bindingRevision = createHash('sha256')
        .update(JSON.stringify({ ...binding, inputMapping }))
        .digest('hex');
      // The binding as configured, no event input: a rejection keeps it to name and place it.
      const template = resourceStartBindingIntentSchema.parse({ ...binding, bindingRevision });
      const mapped = new Map<string, JsonValue>();
      let missing: { input: string; pointer: string } | undefined;
      for (const [input, pointer] of Object.entries(inputMapping)) {
        const value = resolveJsonPointer(payload, pointer);
        if (value === undefined) {
          missing = { input, pointer };
          break;
        }
        mapped.set(input, value);
      }
      if (missing) {
        evaluatedBindings.push({
          bindingId: binding.bindingId,
          bindingRevision,
          status: 'rejected',
          reason: `Input '${missing.input}': pointer ${missing.pointer} did not resolve`,
          fault: {
            kind: 'input',
            input: missing.input,
            field: missing.pointer,
            problem: 'missing',
          },
          intent: template,
        });
        continue;
      }
      bindings.push({ ...template, eventInputs: Object.fromEntries(mapped) });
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
