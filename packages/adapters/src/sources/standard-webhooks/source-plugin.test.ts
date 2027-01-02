import { afterEach, beforeEach, expect, test } from 'bun:test';
import { createHmac } from 'node:crypto';
import { resolve } from 'node:path';
import {
  webhookSourceResultSchema,
  type WebhookSourceRequest,
} from '@archon/workflows/webhook-source-plugin';
import type { ConfiguredBinding } from '@archon/workflows/webhook-source-plugin';
import createSource, { splitConfig } from './source-plugin';

const envName = 'ARCHON_STANDARD_WEBHOOKS_UNIT_SECRET';
const original = process.env[envName];
const secret = Buffer.from('test-key-for-standard-webhooks');
beforeEach(() => {
  process.env[envName] = 'whsec_' + secret.toString('base64');
});
afterEach(() => {
  if (original === undefined) delete process.env[envName];
  else process.env[envName] = original;
});
const binding = {
  bindingId: 'order',
  hostId: 'host',
  runAsUserId: 'operator',
  resource: 'orders',
  overlap: 'queue',
  launch: {
    cwd: resolve('test-project'),
    workflowName: 'process-order',
    inputs: { count: 0 },
    isolation: { kind: 'in-place' },
  },
  inputMapping: { count: '/order/count' },
};
const config = () => ({ version: 1, signingSecretEnv: envName });
const create = (
  bindings: ConfiguredBinding['binding'][] = [binding],
  sourceConfig: unknown = config()
) =>
  createSource({
    sourceInstanceId: 'orders',
    config: sourceConfig,
    bindings: bindings.map(binding => ({ binding })),
  });
function signed(
  body = JSON.stringify({ order: { count: 42 } }),
  timestamp = '1791806400'
): WebhookSourceRequest {
  const id = 'order-123';
  return {
    body,
    receivedAt: '2026-10-12T12:00:00.000Z',
    headers: {
      'webhook-id': id,
      'webhook-timestamp': timestamp,
      'webhook-signature':
        'v1,' + createHmac('sha256', secret).update(`${id}.${timestamp}.${body}`).digest('base64'),
    },
  };
}
async function receive(request: WebhookSourceRequest, bindings?: ConfiguredBinding['binding'][]) {
  const source = await create(bindings);
  return webhookSourceResultSchema.parse(await source.receive(request));
}
test('maps only configured inputs over literals and retains operator authority', async () => {
  const request = signed(
    JSON.stringify({
      order: { count: 42 },
      workflowName: 'evil',
      cwd: '/evil',
      runAsUserId: 'evil',
      isolation: { kind: 'worktree' },
      hostId: 'evil',
      resource: 'evil',
    })
  );
  const { inputMapping, ...intent } = binding;
  void inputMapping;
  const result = await receive(request);
  expect(result).toMatchObject({
    status: 'received',
    acceptance: {
      outcome: 'matched',
      receipt: { deliveryId: 'order-123', sourceActor: null },
      // The literal stays with the operator's launch; the event value is kept apart.
      bindings: [{ ...intent, launch: binding.launch, eventInputs: { count: 42 } }],
    },
  });
  if (result.status !== 'received') throw Error('Expected receipt');
  const replay = await receive(request);
  expect(replay).toMatchObject({
    acceptance: {
      receipt: {
        deliveryId: result.acceptance.receipt.deliveryId,
        contentDigest: result.acceptance.receipt.contentDigest,
      },
    },
  });
});
test('missing targets reject only their binding and whole-document pointers preserve JSON values', async () => {
  const result = await receive(signed(), [
    { ...binding, bindingId: 'missing', inputMapping: { count: '/absent' } },
    { ...binding, inputMapping: { payload: '' } },
  ]);
  expect(result).toMatchObject({
    status: 'received',
    acceptance: {
      outcome: 'matched',
      evaluatedBindings: [
        {
          bindingId: 'missing',
          status: 'rejected',
          reason: "Input 'count': pointer /absent did not resolve",
          fault: { kind: 'input', input: 'count', field: '/absent', problem: 'missing' },
          // The binding as configured, so the refusal names its workflow and project.
          intent: { bindingId: 'missing', launch: binding.launch },
        },
      ],
      bindings: [
        { launch: { inputs: { count: 0 } }, eventInputs: { payload: { order: { count: 42 } } } },
      ],
    },
  });
});
const onItem = { ...binding, item: { field: 'count', prefix: 'mail-' } };
const counting = (count: unknown) => signed(JSON.stringify({ order: { count } }));
test.each([
  ['issue-42', 'mail-issue-42'],
  [4711, 'mail-4711'],
])('the item value %p names an item under the prefix of the rule', async (value, itemKey) => {
  expect(await receive(counting(value), [onItem])).toMatchObject({
    acceptance: { outcome: 'matched', bindings: [{ itemKey, eventInputs: { count: value } }] },
  });
});
test.each([
  [null, 'missing'],
  ['', 'unusable'],
  [true, 'unusable'],
  ['a b', 'unusable'],
  ['a\u0007b', 'unusable'],
  ['a'.repeat(200), 'unusable'],
])('the item value %p starts nothing and is refused on no item', async (value, problem) => {
  const result = await receive(counting(value), [onItem]);
  if (result.status !== 'received') throw Error('Expected receipt');
  expect(result.acceptance).toMatchObject({
    outcome: 'unmatched',
    evaluatedBindings: [{ status: 'rejected', fault: { kind: 'item', field: 'count', problem } }],
  });
  expect(result.acceptance.evaluatedBindings?.[0]).not.toHaveProperty('itemKey');
});
test.each([
  ['binding.item.prefix', { field: 'count' }],
  ['binding.item.field', { field: '/order/count', prefix: 'mail-' }],
])('a rule whose item is refused at %s does not load', async (path, item) => {
  const { bindings } = await create([{ ...binding, item }]);
  expect(bindings).toMatchObject([{ refused: [{ path }] }]);
});
test('records authenticated malformed JSON', async () => {
  expect(await receive(signed('{invalid'))).toMatchObject({
    status: 'received',
    acceptance: { outcome: 'malformed', reason: 'invalid_json', bindings: [] },
  });
});
test.each(['webhook-id', 'webhook-timestamp', 'webhook-signature'])(
  'rejects missing %s without a receipt',
  async header => {
    const request = signed();
    delete request.headers[header];
    expect(await receive(request)).toEqual({ status: 'rejected', reason: 'unauthenticated' });
  }
);
test.each([
  '1791806099',
  '1791806701',
  '1791806400suffix',
  '1791806400.0',
  '+1791806400',
  '1791806400, 1791806400',
])('rejects stale or non-integer timestamp %s', async timestamp => {
  expect(await receive(signed(undefined, timestamp))).toEqual({
    status: 'rejected',
    reason: 'unauthenticated',
  });
});
test.each(['1791806100', '1791806700'])('accepts the 300-second boundary %s', async timestamp => {
  expect(await receive(signed(undefined, timestamp))).toMatchObject({ status: 'received' });
});
test('rejects tampering, wrong keys and inexact signature entries', async () => {
  const request = signed();
  expect(await receive({ ...request, body: request.body.replace('42', '43') })).toEqual({
    status: 'rejected',
    reason: 'unauthenticated',
  });
  process.env[envName] = 'whsec_' + Buffer.from('wrong-key').toString('base64');
  expect(await receive(request)).toEqual({ status: 'rejected', reason: 'unauthenticated' });
  process.env[envName] = 'whsec_' + secret.toString('base64');
  for (const signature of [
    request.headers['webhook-signature'] + ',suffix',
    'v1a,' + request.headers['webhook-signature'].slice(3),
    'v1,bad',
    'v1,' + request.headers['webhook-signature'].slice(3).replace(/=$/, ''),
  ]) {
    expect(
      await receive({ ...request, headers: { ...request.headers, 'webhook-signature': signature } })
    ).toEqual({ status: 'rejected', reason: 'unauthenticated' });
  }
});
test('accepts either rotated v1 signature', async () => {
  for (const first of [true, false]) {
    const request = signed();
    request.headers['webhook-signature'] = first
      ? request.headers['webhook-signature'] + ' v1,bad'
      : 'v1,bad ' + request.headers['webhook-signature'];
    expect(await receive(request)).toMatchObject({ status: 'received' });
  }
});
test.each([undefined, '', 'plain-secret', 'whsec_', 'whsec_%%%=', 'whsec_YQ', 'whsec_YR=='])(
  'fails boot for invalid secret %s',
  async secretValue => {
    if (secretValue === undefined) delete process.env[envName];
    else process.env[envName] = secretValue;
    expect(() => create()).toThrow(`signingSecretEnv names ${envName}`);
  }
);
test('an unknown config field fails the source, named', () => {
  expect(() => create([], { ...config(), unexpected: true })).toThrow('unexpected');
});
test('a binding it cannot run is refused by field, and the others are described', async () => {
  const relative = { ...binding, bindingId: 'relative', launch: { ...binding.launch, cwd: 'x' } };
  const { bindings } = await create([binding, relative]);
  expect(bindings).toMatchObject([
    {
      bindingId: 'order',
      workflow: 'process-order',
      cwd: binding.launch.cwd,
      delivered: true,
      reads: [],
    },
    { bindingId: 'relative', refused: [{ path: 'binding.launch.cwd' }] },
  ]);
  const chosen = await createSource({
    sourceInstanceId: 'orders',
    config: config(),
    bindings: [{ binding, settings: { label: 'urgent' } }],
  });
  expect(chosen.bindings).toMatchObject([{ refused: [{ path: 'settings.label' }] }]);
});
test('a config that held its bindings splits into the config and the bindings', () => {
  expect(splitConfig({ ...config(), bindings: [binding] })).toEqual({
    config: config(),
    bindings: [{ binding }],
  });
});
test('reads its bindings without the signing secret when it only observes', () => {
  delete process.env[envName];
  expect(() =>
    createSource({
      sourceInstanceId: 'orders',
      config: config(),
      bindings: [],
      observingOnly: true,
    })
  ).not.toThrow();
});

// Published vector: standard-webhooks/standard-webhooks, libraries/javascript/src/webhook.test.ts.
test('verifies the published Standard Webhooks signing vector', async () => {
  process.env[envName] = 'whsec_MfKQ9r8GKYqrTwjUPD8ILPZIo2LaLaSw';
  expect(
    await receive(
      {
        body: '{"test": 2432232314}',
        receivedAt: new Date(1614265330 * 1000).toISOString(),
        headers: {
          'webhook-id': 'msg_p5jXN8AQM9LWM0D4loKWxJek',
          'webhook-timestamp': '1614265330',
          'webhook-signature': 'v1,g0hM9SsE+OTPJTGt/tmIKtSyZlE3uFJELVlNIOLJ1OE=',
        },
      },
      []
    )
  ).toMatchObject({ status: 'received' });
});

const pointerDocument = { nested: { items: [null, { 'a/b': { '~key': false } }] }, '': 7 };
test.each([
  ['', pointerDocument],
  ['/nested/items/0', null],
  ['/nested/items/1/a~1b/~0key', false],
  ['/', 7],
  ['/nested/items/01', undefined],
  ['/nested/items/-', undefined],
  ['/nested/items/2', undefined],
  ['/nested/items/0/x', undefined],
  ['/toString', undefined],
  ['/constructor', undefined],
] as const)('maps pointer %s through own JSON properties', async (pointer, expected) => {
  const result = await receive(signed(JSON.stringify(pointerDocument)), [
    { ...binding, inputMapping: { payload: pointer } },
  ]);
  if (expected === undefined) {
    expect(result).toMatchObject({
      status: 'received',
      acceptance: {
        outcome: 'unmatched',
        bindings: [],
        evaluatedBindings: [{ bindingId: binding.bindingId, status: 'rejected' }],
      },
    });
  } else {
    expect(result).toMatchObject({
      status: 'received',
      acceptance: {
        outcome: 'matched',
        bindings: [{ eventInputs: { payload: expected } }],
      },
    });
  }
});
test.each(['abc', '/~', '/~2', '/a~x'])(
  'refuses a binding with the invalid pointer %s',
  async pointer => {
    const { bindings } = await create([{ ...binding, inputMapping: { payload: pointer } }]);
    expect(bindings).toMatchObject([{ refused: [{ path: 'binding.inputMapping.payload' }] }]);
  }
);
