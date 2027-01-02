import { createHash, createHmac } from 'node:crypto';
import { mkdtemp } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, describe, expect, test } from 'bun:test';
import {
  loadTestSourceHost,
  unrecorded,
  writeEventFiles,
} from '@archon/core/workflows/event-files.test-fixture';
import { createItemWaitObserver } from '@archon/core/workflows/source-plugins';
import { type CheckObservation, summarizeChecks } from '@archon/forge/operations';
import { removeTempTree } from '@archon/paths/test-utils';
import type { Fetch } from '@archon/core/github-auth/github-client';
import { githubPluginMetadata, handleGithubOperation } from './operations';
import createGitHubWebhookSource from './source-plugin';
import type { SourceReceiptAcceptance } from '@archon/workflows/schemas/resource-start';
import type {
  ConfiguredBinding,
  DescribedBinding,
  ObservedItemWait,
  WebhookSourcePlugin,
} from '@archon/workflows/webhook-source-plugin';

type Bound = ConfiguredBinding['binding'];
type PluginInput = Parameters<typeof createGitHubWebhookSource>[0];
type GitHubTriggerConfig = Pick<PluginInput, 'config' | 'bindings'>;
type IntakeInput = SourceReceiptAcceptance;
type Intake = (input: IntakeInput) => Promise<{ receiptId: string; replay: boolean }>;

const secret = 'trigger-ingress-secret';
const priorSecret = process.env.ARCHON_SOURCE_PLUGIN_TEST_SECRET;
process.env.ARCHON_SOURCE_PLUGIN_TEST_SECRET = secret;
afterAll(() => {
  if (priorSecret === undefined) delete process.env.ARCHON_SOURCE_PLUGIN_TEST_SECRET;
  else process.env.ARCHON_SOURCE_PLUGIN_TEST_SECRET = priorSecret;
});

function sign(payload: string): string {
  return `sha256=${createHmac('sha256', secret).update(payload).digest('hex')}`;
}

function checkRunPayload(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    action: 'created',
    repository: { full_name: 'owner/repo' },
    sender: { id: 4242, login: 'event-author' },
    check_run: {
      id: 77,
      name: 'build',
      head_sha: 'opaque-revision-id',
      status: 'in_progress',
      conclusion: null,
      started_at: '2026-09-22T10:00:00Z',
      completed_at: null,
      pull_requests: [],
    },
    ...overrides,
  };
}

function binding(overrides: Record<string, unknown> = {}) {
  return {
    bindingId: 'check-build',
    hostId: 'workstation-1',
    runAsUserId: 'archon-operator',
    resource: 'repo:owner/repo',
    overlap: 'queue',
    launch: {
      cwd: '/srv/owner/repo',
      workflowName: 'react-to-check',
      inputs: { configured: true },
      isolation: { kind: 'default' },
    },
    selector: {
      kind: 'check.changed',
      actions: ['changed'],
      repository: { host: 'github.com', path: 'owner/repo' },
      predicates: [{ field: 'check.unit.kind', equals: 'check' }],
    },
    inputMapping: {
      repository: { source: 'field', field: 'repository.path' },
      revision: { source: 'field', field: 'check.revision' },
      checkName: { source: 'field', field: 'check.unit.name' },
      lane: { source: 'literal', value: 'ci' },
    },
    ...overrides,
  };
}

const configured = (bindings: Bound[]): ConfiguredBinding[] =>
  bindings.map(binding => ({ binding }));

function config(bindings: Bound[] = [binding()]): GitHubTriggerConfig {
  return {
    config: {
      version: 1,
      webhookSecretEnv: 'ARCHON_SOURCE_PLUGIN_TEST_SECRET',
      host: 'github.com',
    },
    bindings: configured(bindings),
  };
}

/** The messages the plugin refuses these bindings with, or undefined when it takes them all. */
async function refusals(bindings: Bound[]): Promise<string[] | undefined> {
  const { bindings: described = [] } = await source(bindings);
  const messages = described.flatMap(entry =>
    'refused' in entry ? entry.refused.map(({ message }) => message) : []
  );
  return messages.length > 0 ? messages : undefined;
}

/** A source plugin for these bindings, receiving webhooks only `withSecret`. */
function source(bindings: Bound[], withSecret = false) {
  return createGitHubWebhookSource({
    sourceInstanceId: 'github-primary',
    config: {
      version: 1,
      host: 'github.com',
      ...(withSecret ? { webhookSecretEnv: 'ARCHON_SOURCE_PLUGIN_TEST_SECRET' } : {}),
    },
    bindings: configured(bindings),
  });
}

/** What the plugin says of the bindings it accepted, by one part of the description. */
const accepted = ({ bindings = [] }: WebhookSourcePlugin): DescribedBinding[] =>
  bindings.filter((entry): entry is DescribedBinding => !('refused' in entry));
const labelReads = (plugin: WebhookSourcePlugin) =>
  accepted(plugin).flatMap(({ bindingId, reads }) =>
    reads.flatMap(read => {
      const { kind, ...label } = read;
      return kind === 'label' ? [{ bindingId, ...label }] : [];
    })
  );
const unserved = (plugin: WebhookSourcePlugin) =>
  accepted(plugin).flatMap(({ bindingId, reads, unserved: reason }) =>
    reads.length === 0 ? [{ bindingId, reason }] : []
  );
const readPastDeadline = (plugin: WebhookSourcePlugin) =>
  accepted(plugin).flatMap(({ wake }) =>
    wake?.readPastDeadline ? [{ workflow: wake.workflow, wait: wake.wait }] : []
  );

/** A forge on which every read fails the test; a test overrides the reads it expects. */
function refusingForge() {
  const refuse = (read: string) => async (): Promise<never> => {
    throw new Error(`no ${read} read expected`);
  };
  return {
    commitChecks: refuse('commit checks'),
    branchChecks: refuse('branch checks'),
    prReviews: refuse('review'),
    prChecks: refuse('pull request checks'),
    issuesWithLabel: refuse('label'),
    labelAdded: refuse('label'),
    issuesOpened: refuse('opened-issue'),
  };
}

/** A source forge reader whose check reads go through the real GitHub adapter. */
function githubChecksForge(fetchImpl: Fetch) {
  const checks = async (request: Parameters<typeof handleGithubOperation>[0]) => {
    const response = await handleGithubOperation(request, { token: 'token', fetch: fetchImpl });
    if (!response.ok) throw new Error(response.error.message);
    return response.result;
  };
  return {
    ...refusingForge(),
    async prChecks(input: { remote: string; number: number; revision: string }) {
      const result = await checks({
        operationId: 'pr-checks',
        op: 'checks.state',
        ref: { repo: { host: 'github.com', path: 'owner/repo' }, number: input.number },
        revision: input.revision,
      });
      if (result.op !== 'checks.state') throw new Error('expected checks.state');
      return result.value;
    },
    async branchChecks(input: { remote: string; branch: string }) {
      const result = await checks({
        operationId: 'branch-checks',
        op: 'checks.commit',
        repo: { host: 'github.com', path: 'owner/repo' },
        at: { kind: 'branch', name: input.branch },
      });
      if (result.op !== 'checks.commit') throw new Error('expected checks.commit');
      return result.value;
    },
  };
}

/** A `labeled` webhook body: `subject` is `{ issue }` or `{ pull_request }`. */
function labelPayload(subject: Record<string, unknown>, label = 'factory', login = 'maintainer') {
  return JSON.stringify({
    action: 'labeled',
    repository: { full_name: 'owner/repo' },
    sender: { id: 4242, login, type: 'User' },
    ...subject,
    label: { id: 1, name: label },
  });
}

/** A pull_request_review webhook body for one review of `number` at `commit`. */
function reviewPayload(number: number, commit: string | null, body = 'looks good'): string {
  return JSON.stringify({
    action: 'submitted',
    repository: { full_name: 'owner/repo' },
    sender: { id: 5, login: 'reviewer' },
    pull_request: { number, head: { sha: commit } },
    review: {
      id: 300,
      user: { id: 5, login: 'reviewer' },
      state: 'approved',
      commit_id: commit,
      body,
      submitted_at: '2026-09-22T10:00:00Z',
    },
  });
}

/** A pull_request webhook body for a push to `number`, with `head` its new commit. */
function pushPayload(number: number, head: string | null): string {
  return JSON.stringify({
    action: 'synchronize',
    repository: { full_name: 'owner/repo' },
    sender: { id: 5, login: 'author' },
    pull_request: {
      number,
      state: 'open',
      head: head === null ? null : { sha: head, ref: 'topic' },
      body: 'looks good',
    },
  });
}

/** What one signed delivery makes of `bindings` on a source that takes deliveries. */
async function delivered(bindings: Bound[], eventName: string, body: string, id = 'delivery-1') {
  const plugin = await source(bindings, true);
  const result = await plugin.receive({
    body,
    headers: {
      'x-hub-signature-256': sign(body),
      'x-github-delivery': id,
      'x-github-event': eventName,
    },
    receivedAt: '2026-09-22T10:00:00.000Z',
  });
  if (result.status !== 'received') throw new Error('The delivery was refused');
  const { acceptance, changes } = result;
  return {
    deliveryId: acceptance.receipt.deliveryId,
    starts: acceptance.bindings.map(start => start.bindingId),
    left: (acceptance.evaluatedBindings ?? [])
      .filter(entry => entry.reason === 'left_to_read')
      .map(entry => entry.bindingId),
    changes,
  };
}

function recorder() {
  const calls: IntakeInput[] = [];
  const intake: Intake = async input => {
    calls.push(input);
    return { receiptId: input.receipt.id, replay: false };
  };
  return { calls, intake };
}

async function adapter(triggerConfig: GitHubTriggerConfig, intake: Intake) {
  const plugin = await createGitHubWebhookSource({
    sourceInstanceId: 'github-primary',
    ...triggerConfig,
  });
  return {
    async receiveWebhook(body: string, signature: string, deliveryId: string, eventName: string) {
      const result = await plugin.receive({
        body,
        headers: {
          'x-hub-signature-256': signature,
          'x-github-delivery': deliveryId,
          'x-github-event': eventName,
        },
        receivedAt: '2026-09-22T10:00:00.000Z',
      });
      if (result.status === 'rejected') return 'invalid_signature';
      await intake(result.acceptance);
      return result.acceptance.outcome === 'malformed' ? 'malformed' : 'accepted';
    },
  };
}

/** The aliases the GitHub forge plugin declares, which every wake hands the engine. */
const declaredAliases = githubPluginMetadata.remoteAliases;

describe('GitHub source plugin', () => {
  test('starts every matching binding in configuration order with its own mapped inputs', async () => {
    const recorded = recorder();
    const github = await adapter(
      config([
        binding({ bindingId: 'first' }),
        binding({
          bindingId: 'second',
          capacity: 2,
          inputMapping: {
            status: { source: 'field', field: 'check.nativeState' },
            lane: { source: 'literal', value: 'follow-up' },
          },
        }),
      ]),
      recorded.intake
    );
    const payload = JSON.stringify(checkRunPayload());

    await expect(
      github.receiveWebhook(payload, sign(payload), 'delivery-two-matches', 'check_run')
    ).resolves.toBe('accepted');

    expect(recorded.calls).toHaveLength(1);
    expect(recorded.calls[0]?.bindings).toMatchObject([
      {
        bindingId: 'first',
        launch: { inputs: { configured: true, lane: 'ci' } },
        eventInputs: {
          repository: 'owner/repo',
          revision: 'opaque-revision-id',
          checkName: 'build',
        },
      },
      {
        bindingId: 'second',
        capacity: 2,
        launch: { inputs: { configured: true, lane: 'follow-up' } },
        eventInputs: { status: 'in_progress' },
      },
    ]);
  });

  test('puts only a mapping binding on its item, and refuses one whose item field is absent', async () => {
    const recorded = recorder();
    const github = await adapter(
      config([
        binding({ bindingId: 'on-item', item: { field: 'check.unit.name', prefix: 'check-' } }),
        binding({ bindingId: 'no-item' }),
        binding({ bindingId: 'needs-result', item: { field: 'check.result' } }),
      ]),
      recorded.intake
    );
    const payload = JSON.stringify(checkRunPayload());

    await github.receiveWebhook(payload, sign(payload), 'delivery-items', 'check_run');

    const [acceptance] = recorded.calls;
    expect(acceptance?.receipt.itemKey).toBeUndefined();
    expect(acceptance?.bindings.map(b => [b.bindingId, b.itemKey])).toEqual([
      ['on-item', 'check-build'],
      ['no-item', undefined],
    ]);
    expect(acceptance?.evaluatedBindings).toEqual([
      {
        bindingId: 'needs-result',
        bindingRevision: expect.any(String),
        status: 'rejected',
        reason: "Item: field 'check.result' is missing",
        fault: { kind: 'item', field: 'check.result', problem: 'missing' },
        intent: expect.objectContaining({ bindingId: 'needs-result' }),
      },
    ]);
    // Redelivering the delivery maps the event for the binding again.
    expect(acceptance?.route).toEqual({ kind: 'redeliver', deliveryId: 'delivery-items' });
  });

  test('refuses an item field the selected event kind does not carry', async () => {
    expect(await refusals([binding({ item: { field: 'subject.number' } })])).toEqual([
      'subject.number is unavailable for check.changed',
    ]);
  });

  test('authenticates signed delivery and resolves its configured binding', async () => {
    const recorded = recorder();
    const github = await adapter(config(), recorded.intake);
    const payload = JSON.stringify(checkRunPayload());

    await expect(
      github.receiveWebhook(payload, sign(payload), 'delivery-1', 'check_run')
    ).resolves.toBe('accepted');

    expect(recorded.calls).toHaveLength(1);
    const intake = recorded.calls[0];
    expect(intake).toMatchObject({
      outcome: 'matched',
      receipt: {
        sourceInstanceId: 'github-primary',
        // Only the body is signed, so it alone identifies the delivery.
        deliveryId: `payload:${createHash('sha256').update(payload).digest('hex')}`,
        sourceActor: { source: 'github-primary', id: '4242' },
      },
      bindings: [
        {
          bindingId: 'check-build',
          hostId: 'workstation-1',
          runAsUserId: 'archon-operator',
          resource: 'repo:owner/repo',
          overlap: 'queue',
          launch: {
            cwd: '/srv/owner/repo',
            workflowName: 'react-to-check',
            inputs: { configured: true, lane: 'ci' },
          },
          // Field mappings carry event content, kept apart from the operator's literals.
          eventInputs: {
            repository: 'owner/repo',
            revision: 'opaque-revision-id',
            checkName: 'build',
          },
        },
      ],
    });
  });

  test('rejects an invalid signature before trusted intake', async () => {
    const recorded = recorder();
    const github = await adapter(config(), recorded.intake);
    const payload = JSON.stringify(checkRunPayload());

    await expect(
      github.receiveWebhook(payload, 'sha256=invalid', 'attacker-delivery', 'check_run')
    ).resolves.toBe('invalid_signature');
    expect(recorded.calls).toEqual([]);
  });

  test('records authenticated malformed and unsupported deliveries', async () => {
    const recorded = recorder();
    const github = await adapter(config(), recorded.intake);
    const malformed = '{not-json';
    const unsupported = JSON.stringify({
      action: 'created',
      repository: { full_name: 'owner/repo' },
      sender: { id: 4242, login: 'event-author' },
    });

    await expect(
      github.receiveWebhook(malformed, sign(malformed), 'delivery-malformed', 'check_run')
    ).resolves.toBe('malformed');
    await expect(
      github.receiveWebhook(unsupported, sign(unsupported), 'delivery-unsupported', 'deployment')
    ).resolves.toBe('accepted');

    expect(recorded.calls).toHaveLength(2);
    expect(recorded.calls[0]).toMatchObject({ outcome: 'malformed', reason: 'invalid_json' });
    expect(recorded.calls[1]).toMatchObject({ outcome: 'unsupported' });
  });

  test('records unmatched selectors and rejected required mappings without starting', async () => {
    const recorded = recorder();
    const triggerConfig = config([
      binding({
        bindingId: 'wrong-repository',
        selector: {
          kind: 'check.changed',
          actions: ['changed'],
          repository: { host: 'github.com', path: 'other/repo' },
        },
      }),
      binding({
        bindingId: 'requires-result',
        inputMapping: {
          repository: { source: 'field', field: 'repository.path' },
          lane: { source: 'literal', value: 'ci' },
          result: { source: 'field', field: 'check.result' },
        },
      }),
    ]);
    const github = await adapter(triggerConfig, recorded.intake);
    const payload = JSON.stringify(checkRunPayload());

    await github.receiveWebhook(payload, sign(payload), 'delivery-no-start', 'check_run');

    expect(recorded.calls).toHaveLength(1);
    expect(recorded.calls[0]).toMatchObject({
      outcome: 'unmatched',
      bindings: [],
      evaluatedBindings: [
        {
          bindingId: 'wrong-repository',
          status: 'unmatched',
          reason: 'selector_did_not_match',
        },
        {
          bindingId: 'requires-result',
          status: 'rejected',
          reason: "Input 'result': Required event field check.result is unavailable",
          fault: { kind: 'input', input: 'result', field: 'check.result', problem: 'missing' },
        },
      ],
    });
    const [unmatched, rejected] = recorded.calls[0]?.evaluatedBindings ?? [];
    expect(unmatched?.intent).toBeUndefined();
    // The binding as configured names the workflow and its checkout; no input it mapped is kept.
    expect(rejected?.intent).toEqual({
      bindingId: 'requires-result',
      bindingRevision: rejected?.bindingRevision,
      hostId: 'workstation-1',
      runAsUserId: 'archon-operator',
      resource: 'repo:owner/repo',
      overlap: 'queue',
      launch: {
        cwd: '/srv/owner/repo',
        workflowName: 'react-to-check',
        inputs: { configured: true },
        isolation: { kind: 'default' },
      },
    });
  });

  test('delivers a label change with who made it, and a created comment with its author', async () => {
    const recorded = recorder();
    const github = await adapter(
      config([
        binding({
          bindingId: 'promote',
          selector: { kind: 'label.changed', actions: ['added'] },
          inputMapping: {
            number: { source: 'field', field: 'subject.number' },
            labeller: { source: 'field', field: 'label.actor.login' },
            labellerId: { source: 'field', field: 'label.actor.id' },
          },
        }),
        binding({
          bindingId: 'wake',
          selector: { kind: 'comment.changed', actions: ['created'] },
          inputMapping: {
            number: { source: 'field', field: 'subject.number' },
            author: { source: 'field', field: 'comment.author.login' },
          },
        }),
      ]),
      recorded.intake
    );
    const labelled = labelPayload({ issue: { number: 8, state: 'open' } }, 'archon-triage');
    const commented = JSON.stringify({
      action: 'created',
      repository: { full_name: 'owner/repo' },
      sender: { id: 5, login: 'reporter' },
      issue: { number: 8 },
      comment: { id: 900, user: { id: 5, login: 'reporter' }, body: 'more detail' },
    });

    await github.receiveWebhook(labelled, sign(labelled), 'delivery-label', 'issues');
    await github.receiveWebhook(commented, sign(commented), 'delivery-comment', 'issue_comment');

    expect(recorded.calls[0]).toMatchObject({
      outcome: 'matched',
      bindings: [
        {
          bindingId: 'promote',
          eventInputs: { number: 8, labeller: 'maintainer', labellerId: '4242' },
        },
      ],
    });
    expect(recorded.calls[1]).toMatchObject({
      outcome: 'matched',
      bindings: [{ bindingId: 'wake', eventInputs: { number: 8, author: 'reporter' } }],
    });
  });

  test('a binding with wake hands the engine the value its wait is matched on', async () => {
    const recorded = recorder();
    const github = await adapter(
      config([
        binding({
          bindingId: 'pushed',
          selector: {
            kind: 'pr.lifecycle',
            actions: ['head_updated'],
            repository: { host: 'github.com', path: 'owner/repo' },
          },
          inputMapping: { state: { source: 'field', field: 'pr.state' } },
          item: { field: 'subject.number', prefix: 'pr-' },
          wake: {
            workflow: 'host',
            wait: 'push',
            about: { field: 'pr.head.objectId' },
            input: 'waited',
            inputs: { item: { input: 'item' }, answers: { item: 'answers' } },
            checkout: 'waiting-run',
          },
        }),
      ]),
      recorded.intake
    );
    const pushed = pushPayload(7, 'c0ffee');
    await github.receiveWebhook(pushed, sign(pushed), 'delivery-push', 'pull_request');
    expect(recorded.calls[0]).toMatchObject({
      outcome: 'matched',
      bindings: [
        {
          bindingId: 'pushed',
          eventInputs: { state: 'open' },
          itemKey: 'pr-7',
          // What the waiting run carries is the engine's to read; the plugin passes it on.
          wake: {
            workflowName: 'host',
            wait: 'push',
            about: 'c0ffee',
            input: 'waited',
            inputs: { item: { input: 'item' }, answers: { item: 'answers' } },
            checkout: 'waiting-run',
          },
        },
      ],
    });
    // The pull request's text is not part of anything the plugin hands on.
    expect(JSON.stringify(recorded.calls[0])).not.toContain('looks good');

    const unplaced = pushPayload(7, null);
    await github.receiveWebhook(unplaced, sign(unplaced), 'delivery-none', 'pull_request');
    expect(recorded.calls[1]).toMatchObject({
      outcome: 'unmatched',
      evaluatedBindings: [
        {
          bindingId: 'pushed',
          status: 'rejected',
          reason: "Wake: field 'pr.head.objectId' is missing",
          fault: { kind: 'wake', field: 'pr.head.objectId', problem: 'missing' },
        },
      ],
    });
  });

  test("a wake names its event's repository, also when the selector names none", async () => {
    const recorded = recorder();
    const github = await adapter(
      config([
        binding({
          bindingId: 'pushed',
          selector: { kind: 'pr.lifecycle', actions: ['head_updated'] },
          inputMapping: {},
          wake: { workflow: 'host', wait: 'push', about: { field: 'pr.head.objectId' } },
        }),
      ]),
      recorded.intake
    );
    const forked = pushPayload(34, 'c0ffee').replace('"owner/repo"', '"fork/repo"');
    await github.receiveWebhook(forked, sign(forked), 'delivery-fork', 'pull_request');
    // Whether it meets a wait in the binding's project is the engine's to decide.
    expect(recorded.calls[0]?.bindings[0]?.wake).toEqual({
      workflowName: 'host',
      wait: 'push',
      about: 'c0ffee',
      subject: { kind: 'pr', number: 34 },
      repo: { host: 'github.com', path: 'fork/repo' },
      remoteAliases: declaredAliases,
    });
  });

  test('a check wake names its repository too, though the event names no subject', async () => {
    const recorded = recorder();
    const github = await adapter(
      config([
        binding({
          bindingId: 'checked',
          selector: { kind: 'check.changed', actions: ['changed'] },
          inputMapping: {},
          wake: { workflow: 'host', wait: 'checks', about: { field: 'check.unit.name' } },
        }),
      ]),
      recorded.intake
    );
    const forked = JSON.stringify(checkRunPayload()).replace('"owner/repo"', '"fork/repo"');
    await github.receiveWebhook(forked, sign(forked), 'delivery-fork-check', 'check_run');
    expect(recorded.calls[0]?.bindings[0]?.wake).toEqual({
      workflowName: 'host',
      wait: 'checks',
      about: 'build',
      repo: { host: 'github.com', path: 'fork/repo' },
      remoteAliases: declaredAliases,
    });
  });

  test('a binding with wake reads a field its event has', async () => {
    const wake = { workflow: 'host', wait: 'checks', about: { field: 'check.revision' as const } };
    expect(
      await refusals([binding({ wake: { ...wake, about: { field: 'review.commit' } } })])
    ).toEqual(['review.commit is unavailable for check.changed']);
    expect(await refusals([binding({ wake })])).toBeUndefined();
    const refused = (overrides: Record<string, unknown>) => refusals([binding(overrides)]);
    // An input is mapped once: from the event, the met wait, or the waiting run.
    expect(
      await refused({ wake: { ...wake, inputs: { revision: { input: 'revision' } } } })
    ).toEqual(["input 'revision' is also mapped from the event or the met wait; map it once"]);
    // The engine picks the lane of a start on the waiting run's checkout.
    expect(
      await refused({
        wake: { ...wake, checkout: 'waiting-run' },
        launch: { ...binding().launch, isolation: { kind: 'in-place' } },
      })
    ).toEqual(["with checkout, isolation must be left out: the engine picks the start's lane"]);
  });
});

describe('GitHub source plugin starting on a pull request head', () => {
  const prLabelled = binding({
    bindingId: 'inspect',
    selector: {
      kind: 'label.changed',
      actions: ['added'],
      predicates: [{ field: 'subject.kind', equals: 'pr' }],
    },
    inputMapping: { number: { source: 'field', field: 'subject.number' } },
    checkout: 'pr-head',
  });
  const refused = (overrides: Record<string, unknown>) =>
    refusals([{ ...prLabelled, ...overrides }]);

  test('takes a selector that matches only pull requests, no isolation and no other checkout', async () => {
    expect(await refused({})).toBeUndefined();
    expect(
      await refused({ selector: { kind: 'pr.lifecycle', actions: ['opened'] } })
    ).toBeUndefined();
    expect(await refused({ selector: { kind: 'label.changed', actions: ['added'] } })).toEqual([
      'checkout: pr-head needs a selector that matches only pull requests',
    ]);
    expect(
      await refused({
        selector: {
          kind: 'label.changed',
          actions: ['added'],
          predicates: [{ field: 'subject.kind', in: ['pr', 'issue'] }],
        },
      })
    ).toEqual(['checkout: pr-head needs a selector that matches only pull requests']);
    expect(
      await refused({ launch: { ...prLabelled.launch, isolation: { kind: 'in-place' } } })
    ).toEqual(["with checkout, isolation must be left out: the engine picks the start's lane"]);
    expect(
      await refused({
        wake: {
          workflow: 'host',
          wait: 'w',
          about: { field: 'subject.number' },
          checkout: 'waiting-run',
        },
      })
    ).toContain('a binding takes one checkout');
  });

  test('names the pull request the event is about for the start', async () => {
    const recorded = recorder();
    const github = await adapter(config([prLabelled]), recorded.intake);
    const labelled = labelPayload({
      pull_request: { number: 7, state: 'open', head: { sha: 'c0ffee', ref: 'feature' } },
    });

    await github.receiveWebhook(labelled, sign(labelled), 'delivery-pr-label', 'pull_request');

    expect(recorded.calls[0]).toMatchObject({
      outcome: 'matched',
      bindings: [
        {
          bindingId: 'inspect',
          checkoutPr: { repo: { host: 'github.com', path: 'owner/repo' }, number: 7 },
        },
      ],
    });
  });
});

type ObserveInput = Parameters<NonNullable<WebhookSourcePlugin['observe']>>[0];

/** The plugin's `observe`, for an engine whose waits' projects own every pinned repository. */
function observing(plugin: WebhookSourcePlugin) {
  return (input: Omit<ObserveInput, 'pinnedRead'> & Partial<Pick<ObserveInput, 'pinnedRead'>>) => {
    if (!plugin.observe) throw new Error('The GitHub source plugin observes waits');
    return plugin.observe({
      pinnedRead: async ({ repo }) => ({
        kind: 'read',
        remote: `https://${repo.host}/${repo.path}`,
      }),
      ...input,
    });
  };
}

describe('GitHub source plugin observing open waits', () => {
  const revision = 'opaque-revision-id';
  const remote = 'https://github.com/owner/repo.git';
  const wait: ObservedItemWait = {
    workflowName: 'host',
    event: 'checks',
    about: revision,
    subject: null,
    sinceCommit: null,
    itemKey: 'pr-7',
    runId: 'run-1',
    remote,
  };
  const reviewWait = { ...wait, event: 'review' };
  const checksWake = binding({
    bindingId: 'checks-done',
    selector: {
      kind: 'check.changed',
      actions: ['changed'],
      predicates: [{ field: 'check.phase', equals: 'completed' }],
    },
    wake: { workflow: 'host', wait: 'checks', about: { field: 'check.revision' } },
  });
  const reviewWake = binding({
    bindingId: 'reviewed',
    selector: { kind: 'review.changed', actions: ['submitted', 'dismissed'] },
    inputMapping: { state: { source: 'field', field: 'review.state' } },
    item: { field: 'subject.number', prefix: 'pr-' },
    wake: { workflow: 'host', wait: 'review', about: { field: 'review.commit' } },
  });
  const unit = (
    id: string,
    status: 'in_progress' | 'completed' | 'unknown',
    outcome: 'success' | 'failure' = 'success'
  ) => ({
    unit: { kind: 'check' as const, id, name: 'build' },
    nativeState: status,
    phase: status === 'in_progress' ? ('running' as const) : status,
    nativeResult: status === 'completed' ? outcome : null,
    result: status === 'completed' ? outcome : null,
    state:
      status !== 'completed'
        ? ('pending' as const)
        : outcome === 'success'
          ? ('green' as const)
          : ('red' as const),
  });
  const review = (id: string, state: string, commit: string) => ({
    kind: 'review' as const,
    id,
    author: { host: 'github.com', id: '5', login: 'reviewer' } as {
      host: string;
      id: string;
      login: string;
    } | null,
    commit,
    state,
    createdAt: '2026-09-22T10:00:00Z',
    url: `https://github.com/owner/repo/pull/7#pullrequestreview-${id}`,
    body: 'looks good',
  });
  function reader(
    units: CheckObservation[],
    reviews: ReturnType<typeof review>[] = [],
    host = 'github.com',
    runsPending: boolean | null = false,
    // The checks the pull request's base requires (null: not established).
    pr: {
      required?: CheckObservation[] | null;
      requiredUnknownReason?: string;
    } = {}
  ) {
    const reads: unknown[] = [];
    const required = pr.required === undefined ? [] : pr.required;
    return {
      reads,
      forge: {
        ...refusingForge(),
        async commitChecks(input: { remote: string; revision: string }) {
          reads.push(input);
          if (input.revision === 'gone') throw new Error('commit not found');
          return {
            repo: { host, path: 'owner/repo' },
            branch: null,
            revision: input.revision,
            units,
            summary: summarizeChecks(units),
            runsPending,
          };
        },
        async prReviews(input: { remote: string; number: number }) {
          reads.push(input);
          return {
            ref: { repo: { host, path: 'owner/repo' }, number: input.number },
            items: reviews,
          };
        },
        async prChecks(input: { remote: string; number: number; revision: string }) {
          reads.push({ ...input, checks: true });
          return {
            ref: { repo: { host, path: 'owner/repo' }, number: input.number },
            revision: input.revision,
            units,
            summary: summarizeChecks(units),
            required:
              required === null ? null : { units: required, summary: summarizeChecks(required) },
            runsPending,
            ...(required === null && pr.requiredUnknownReason !== undefined
              ? { requiredUnknownReason: pr.requiredUnknownReason }
              : {}),
          };
        },
      },
    };
  }
  async function observer(bindings: Bound[], withSecret = false) {
    const plugin = await source(bindings, withSecret);
    return { plugin, observe: observing(plugin) };
  }

  test('a completed check at the waited commit is one start, on the wait’s item, that its delivery leaves to the read', async () => {
    const { observe } = await observer([checksWake], true);
    const { forge, reads } = reader([unit('77', 'completed'), unit('78', 'in_progress')]);
    const observed = await observe({ labels: [], waits: [wait], forge });
    expect(reads).toEqual([{ remote, revision }]);
    // The check still running starts nothing, so it is not recorded.
    expect(observed.acceptances).toHaveLength(1);

    const payload = JSON.stringify(
      checkRunPayload({
        action: 'completed',
        check_run: {
          id: 77,
          name: 'build',
          head_sha: revision,
          status: 'completed',
          conclusion: 'success',
          pull_requests: [{ number: 7 }],
          check_suite: { head_branch: 'topic' },
        },
      })
    );
    expect(await delivered([checksWake], 'check_run', payload)).toMatchObject({
      starts: [],
      left: ['checks-done'],
      changes: [
        { kind: 'commit', repo: { host: 'github.com', path: 'owner/repo' }, revision },
        { kind: 'branch', repo: { host: 'github.com', path: 'owner/repo' }, branch: 'topic' },
      ],
    });
    // The observation is for the wait's item, apart from any item the binding maps.
    expect(observed.acceptances[0]?.bindings).toMatchObject([
      {
        bindingId: 'checks-done',
        launch: { inputs: { configured: true, lane: 'ci' } },
        eventInputs: { repository: 'owner/repo', revision, checkName: 'build' },
        wake: {
          workflowName: 'host',
          wait: 'checks',
          about: revision,
          repo: { host: 'github.com', path: 'owner/repo' },
          remoteAliases: declaredAliases,
          observedItemKey: 'pr-7',
        },
      },
    ]);
    expect(observed.acceptances[0]?.receipt.deliveryId).toBe(
      `observe:check:github.com/owner/repo@${revision}:check:77:completed:success:checks-done:pr-7`
    );
  });

  test('each check at the commit is its own delivery, in the order read, a running one with no result', async () => {
    const anyCheck = binding({
      bindingId: 'any-check',
      selector: { kind: 'check.changed', actions: ['changed'] },
      wake: { workflow: 'host', wait: 'checks', about: { field: 'check.revision' } },
    });
    const { observe } = await observer([anyCheck]);
    const { forge } = reader([unit('78', 'in_progress'), unit('77', 'completed')]);
    const observed = await observe({ labels: [], waits: [wait], forge });
    expect(observed.acceptances.map(acceptance => acceptance.receipt.deliveryId)).toEqual([
      `observe:check:github.com/owner/repo@${revision}:check:78:running::any-check:pr-7`,
      `observe:check:github.com/owner/repo@${revision}:check:77:completed:success:any-check:pr-7`,
    ]);
  });

  test('the same state again is the same delivery; another item or binding is a new one', async () => {
    const otherWake = binding({
      bindingId: 'checks-done-too',
      selector: checksWake.selector,
      wake: { workflow: 'build', wait: 'checks', about: { field: 'check.revision' } },
    });
    const { observe } = await observer([checksWake, otherWake]);
    const { forge } = reader([unit('77', 'completed')]);
    const [first] = (await observe({ labels: [], waits: [wait], forge })).acceptances;
    const [second] = (await observe({ labels: [], waits: [wait], forge })).acceptances;
    expect(second?.receipt.deliveryId).toBe(first?.receipt.deliveryId ?? '');
    expect(second?.receipt.contentDigest).toBe(first?.receipt.contentDigest ?? '');
    // A wait that opened after the first observation, on another item or for another
    // workflow, is not a replay of a delivery made before it existed.
    const later = await observe({
      labels: [],
      waits: [wait, { ...wait, itemKey: 'issue-3' }, { ...wait, workflowName: 'build' }],
      forge,
    });
    expect(new Set(later.acceptances.map(a => a.receipt.deliveryId)).size).toBe(3);
  });

  test('a submitted review on the waited commit is one start, that its delivery leaves to the read', async () => {
    const { observe } = await observer([reviewWake], true);
    const { forge, reads } = reader(
      [],
      [
        review('300', 'APPROVED', revision),
        review('301', 'COMMENTED', 'older-commit'),
        review('302', 'PENDING', revision),
      ]
    );
    const observed = await observe({ labels: [], waits: [reviewWait], forge });
    expect(reads).toEqual([{ remote, number: 7 }]);
    // The review of another commit and the unsubmitted one are not recorded.
    expect(observed.acceptances).toHaveLength(1);

    expect(
      await delivered([reviewWake], 'pull_request_review', reviewPayload(7, revision))
    ).toMatchObject({
      starts: [],
      left: ['reviewed'],
      changes: [{ kind: 'pr', repo: { host: 'github.com', path: 'owner/repo' }, number: 7 }],
    });
    expect(observed.acceptances[0]?.bindings).toMatchObject([
      {
        bindingId: 'reviewed',
        eventInputs: { state: 'approved' },
        itemKey: 'pr-7',
        wake: { about: revision, observedItemKey: 'pr-7' },
      },
    ]);
    expect(observed.acceptances[0]?.receipt.deliveryId).toBe(
      'observe:review:github.com/owner/repo#7:300:submitted:reviewed:pr-7'
    );
    expect(JSON.stringify(observed.acceptances)).not.toContain('looks good');
  });

  test('a review wait on an issue item reads the pull request its subject names', async () => {
    const bySubject = binding({
      bindingId: 'reviewed-by-subject',
      selector: { kind: 'review.changed', actions: ['submitted'] },
      inputMapping: {},
      wake: { workflow: 'host', wait: 'review', about: { field: 'review.commit' } },
    });
    const { observe } = await observer([bySubject], true);
    const { forge, reads } = reader([], [review('300', 'APPROVED', revision)]);
    const observed = await observe({
      labels: [],
      waits: [{ ...reviewWait, itemKey: 'issue-12', subject: { kind: 'pr', number: 34 } }],
      forge,
    });
    expect(reads).toEqual([{ remote, number: 34 }]);
    // The start carries the review's subject, which the engine matches against the wait.
    expect(observed.acceptances.map(a => a.bindings[0]?.wake?.subject)).toEqual([
      { kind: 'pr', number: 34 },
    ]);
    expect(observed.acceptances[0]?.receipt.deliveryId).toEndWith(':reviewed-by-subject:issue-12');

    // The binding maps no item, so the start names none of its own.
    expect(observed.acceptances[0]?.bindings[0]?.itemKey).toBeUndefined();
  });

  test('an observed review keeps the item the binding maps, as its webhook would', async () => {
    const { observe } = await observer([reviewWake]);
    const { forge, reads } = reader([], [review('300', 'APPROVED', revision)]);
    // pr-7 waits for a review of pull request 8: the review maps to pr-8, not to pr-7.
    const observed = await observe({
      labels: [],
      waits: [{ ...reviewWait, subject: { kind: 'pr', number: 8 } }],
      forge,
    });
    expect(reads).toEqual([{ remote, number: 8 }]);
    expect(observed.acceptances.map(a => a.bindings[0]?.itemKey)).toEqual(['pr-8']);
  });

  test('a binding that cannot start on the waited event says why', async () => {
    const mapsAuthor = binding({
      ...reviewWake,
      inputMapping: { reviewer: { source: 'field', field: 'review.author.login' } },
    });
    const { observe } = await observer([mapsAuthor]);
    const { forge } = reader([], [{ ...review('300', 'APPROVED', revision), author: null }]);
    const observed = await observe({ labels: [], waits: [reviewWait], forge });
    expect(observed.acceptances).toEqual([]);
    expect(observed.unserved).toEqual([]);
    expect(observed.rejected).toHaveLength(1);
    expect(observed.rejected?.[0]?.reason).toContain('review.author.login');
  });

  test('one unreadable commit does not stop the others', async () => {
    const { observe } = await observer([checksWake]);
    const { forge } = reader([unit('77', 'completed')]);
    const observed = await observe({
      labels: [],
      waits: [{ ...wait, about: 'gone', itemKey: 'pr-8' }, wait],
      forge,
    });
    expect(observed.failed).toEqual([
      {
        wait: { workflowName: 'host', event: 'checks', about: 'gone', itemKey: 'pr-8' },
        reason: 'commit not found',
      },
    ]);
    expect(observed.acceptances.map(a => a.bindings[0]?.wake?.observedItemKey)).toEqual(['pr-7']);
  });

  test('names each wait it binds but cannot read, and evaluates no binding nobody waits on', async () => {
    const unwaited = binding({ bindingId: 'any-check' });
    const { observe } = await observer([checksWake, reviewWake, unwaited]);
    const { forge, reads } = reader([unit('77', 'completed')]);
    const observed = await observe({
      labels: [],
      waits: [
        { ...reviewWait, itemKey: 'issue-3' },
        { ...wait, remote: null },
        { ...wait, workflowName: 'unbound' },
      ],
      forge,
    });
    expect(reads).toEqual([]);
    expect(observed).toEqual({
      acceptances: [],
      failed: [],
      labelAcceptances: [],
      labelFailures: [],
      unserved: [
        {
          wait: { workflowName: 'host', event: 'review', about: revision, itemKey: 'issue-3' },
          reason: "the wait names no pull request, as its subject or as item 'issue-3'",
        },
        {
          wait: { workflowName: 'host', event: 'checks', about: revision, itemKey: 'pr-7' },
          reason: "the wait's project has no repository URL",
        },
      ],
    });
  });

  test('a waited commit on another forge host is named as not observed', async () => {
    const { observe } = await observer([checksWake]);
    const { forge } = reader([unit('77', 'completed')], [], 'gitlab.example.com');
    expect(await observe({ labels: [], waits: [wait], forge })).toEqual({
      acceptances: [],
      failed: [],
      labelAcceptances: [],
      labelFailures: [],
      unserved: [
        {
          wait: { workflowName: 'host', event: 'checks', about: revision, itemKey: 'pr-7' },
          reason: "the wait's repository is not on github.com",
        },
      ],
    });
  });

  const settledWake = binding({
    bindingId: 'checks-settled',
    selector: { kind: 'checks.settled', actions: ['settled'] },
    inputMapping: { result: { source: 'field', field: 'checks.result' } },
    item: { field: 'subject.number', prefix: 'pr-' },
    wake: { workflow: 'host', wait: 'checks', about: { field: 'checks.revision' } },
  });

  test('a pull request’s checks wake a settled-check wait once, when none is still pending', async () => {
    const { observe } = await observer([settledWake]);
    // A failure while another check still runs reads red, but has not settled.
    const running = reader([
      unit('77', 'completed'),
      unit('78', 'completed', 'failure'),
      unit('79', 'in_progress'),
    ]);
    expect(
      (await observe({ labels: [], waits: [wait], forge: running.forge })).acceptances
    ).toEqual([]);

    const done = reader([
      unit('77', 'completed'),
      unit('78', 'completed', 'failure'),
      unit('79', 'completed'),
    ]);
    const { acceptances } = await observe({ labels: [], waits: [wait], forge: done.forge });
    // Read through the pull request item pr-7 names, at the commit the wait names.
    expect(done.reads).toEqual([{ remote, number: 7, revision, checks: true }]);
    expect(acceptances).toHaveLength(1);
    const [start] = acceptances[0]?.bindings ?? [];
    expect(start?.wake?.about).toBe(revision);
    expect(start?.wake?.observedItemKey).toBe('pr-7');
    expect(start?.eventInputs).toEqual({ result: 'red' });
    const deliveryId = acceptances[0]?.receipt.deliveryId ?? '';
    expect(deliveryId).toStartWith(
      `observe:checks-settled:github.com/owner/repo#7@${revision}:red:`
    );
    expect(deliveryId).toEndWith(':checks-settled:pr-7');

    // The same settled state observed again is the same delivery, which the engine replays.
    const again = await observe({ labels: [], waits: [wait], forge: done.forge });
    expect(again.acceptances.map(a => a.receipt.deliveryId)).toEqual([deliveryId]);

    // A rerun has new check-run ids, so the same outcomes settle as a new delivery.
    const rerun = reader([
      unit('77', 'completed'),
      unit('88', 'completed', 'failure'),
      unit('79', 'completed'),
    ]);
    const after = await observe({ labels: [], waits: [wait], forge: rerun.forge });
    expect(after.acceptances).toHaveLength(1);
    expect(after.acceptances[0]?.receipt.deliveryId).toStartWith(
      `observe:checks-settled:github.com/owner/repo#7@${revision}:red:`
    );
    expect(after.acceptances[0]?.receipt.deliveryId).not.toBe(deliveryId);

    // A plugin that does not say whether CI runs are pending gives no settled event.
    const unsaid = reader([unit('77', 'completed')], [], 'github.com', null);
    expect((await observe({ labels: [], waits: [wait], forge: unsaid.forge })).acceptances).toEqual(
      []
    );
  });

  test('a binding whose selector pins a repository reads there, not at the wait’s registered remote', async () => {
    // A fork clone: the project is registered from the fork, its bindings pin upstream.
    const forkWait = { ...wait, remote: 'https://github.com/fork/repo' };
    const upstream = { host: 'github.com', path: 'owner/repo' };
    const pinned = (wake: ReturnType<typeof binding>) =>
      binding({
        ...wake,
        selector: { ...(wake.selector as Record<string, unknown>), repository: upstream },
      });
    const { observe } = await observer([pinned(settledWake), pinned(reviewWake)]);
    const { forge, reads } = reader(
      [unit('77', 'completed')],
      [review('300', 'APPROVED', revision)]
    );
    const observed = await observe({
      labels: [],
      waits: [forkWait, { ...forkWait, event: 'review' }],
      forge,
    });
    const read = 'https://github.com/owner/repo';
    expect(reads).toEqual([
      { remote: read, number: 7, revision, checks: true },
      { remote: read, number: 7 },
    ]);
    expect(observed.unserved).toEqual([]);
    expect(observed.acceptances.map(a => a.bindings[0]?.bindingId)).toEqual([
      'checks-settled',
      'reviewed',
    ]);

    // Without a pinned repository the wait's registered remote is read, as before.
    const plain = await observer([settledWake]);
    const unpinned = reader([unit('77', 'completed')]);
    await plain.observe({ labels: [], waits: [forkWait], forge: unpinned.forge });
    expect(unpinned.reads).toEqual([
      { remote: forkWait.remote, number: 7, revision, checks: true },
    ]);
  });

  test('a required check of the base that has not reported keeps the checks unsettled', async () => {
    const { observe } = await observer([settledWake]);
    const expected = {
      unit: { kind: 'check' as const, id: 'deploy', name: 'deploy' },
      nativeState: 'expected',
      phase: 'pending' as const,
      nativeResult: null,
      result: null,
      state: 'pending' as const,
    };
    const missing = reader([unit('77', 'completed')], [], 'github.com', false, {
      required: [expected],
    });
    expect(
      (await observe({ labels: [], waits: [wait], forge: missing.forge })).acceptances
    ).toEqual([]);
  });

  test('a settled-check wait the policy read cannot settle is named as not observed', async () => {
    const { observe } = await observer([settledWake]);
    const { forge } = reader([unit('77', 'completed')], [], 'github.com', false, {
      required: null,
      requiredUnknownReason: 'GitHub API request failed with HTTP 403',
    });
    const observed = await observe({ labels: [], waits: [wait], forge });
    expect(observed.acceptances).toEqual([]);
    expect(observed.unserved).toEqual([
      {
        wait: { workflowName: 'host', event: 'checks', about: revision, itemKey: 'pr-7' },
        reason: 'the checks cannot settle: GitHub API request failed with HTTP 403',
      },
    ]);
  });

  /** A rulesets read GitHub refuses with 403, beside the classic read `options.branch` answers. */
  function refusedRulesGitHub(
    options: { branch?: Response; headers?: Record<string, string> } = {}
  ): Fetch {
    return async input => {
      const url = String(input);
      if (url.includes('/pulls/7'))
        return Response.json({ head: { sha: revision }, base: { ref: 'main' } });
      if (url.includes('/rules/branches/main'))
        return Response.json(
          { message: 'the response message is not matched' },
          { status: 403, ...(options.headers ? { headers: options.headers } : {}) }
        );
      if (url.endsWith('/branches/main')) return options.branch ?? Response.json({});
      if (url.includes('/actions/runs'))
        return Response.json({ total_count: 0, workflow_runs: [] });
      if (url.includes('/check-runs'))
        return Response.json({
          check_runs: [{ id: 77, name: 'build', status: 'completed', conclusion: 'success' }],
        });
      if (url.includes('/statuses')) return Response.json([]);
      throw new Error(`Unexpected URL: ${url}`);
    };
  }

  test('a settled-check wait wakes through the GitHub adapter when the rulesets 403 meets a classic read that succeeded', async () => {
    const { observe } = await observer([settledWake]);
    const observed = await observe({
      labels: [],
      waits: [wait],
      forge: githubChecksForge(refusedRulesGitHub()),
    });
    expect(observed.unserved).toEqual([]);
    expect(observed.failed).toEqual([]);
    expect(observed.acceptances).toHaveLength(1);
    expect(observed.acceptances[0]?.bindings[0]?.eventInputs).toEqual({ result: 'green' });
  });

  // The classic read of the same observation is what proves the token can read the repository,
  // so a rulesets 403 beside a failed classic read proves nothing.
  test('a settled-check wait stays unserved when the classic branch read fails beside the rulesets 403', async () => {
    const { observe } = await observer([settledWake]);
    const observed = await observe({
      labels: [],
      waits: [wait],
      forge: githubChecksForge(
        refusedRulesGitHub({ branch: Response.json({ message: 'refused' }, { status: 403 }) })
      ),
    });
    expect(observed.acceptances).toEqual([]);
    expect(observed.unserved).toEqual([
      {
        wait: { workflowName: 'host', event: 'checks', about: revision, itemKey: 'pr-7' },
        reason: expect.stringContaining('HTTP 403'),
      },
    ]);
  });

  // A rate limit is not the GitHub Free refusal, so the wait stays unserved.
  test('a settled-check wait stays unserved when the rulesets 403 is rate-limited', async () => {
    const { observe } = await observer([settledWake]);
    const observed = await observe({
      labels: [],
      waits: [wait],
      forge: githubChecksForge(refusedRulesGitHub({ headers: { 'retry-after': '60' } })),
    });
    expect(observed.acceptances).toEqual([]);
    expect(observed.unserved).toHaveLength(1);
  });

  test('a settled-check wait needs a pull request', async () => {
    const { observe } = await observer([settledWake]);
    const { forge, reads } = reader([unit('77', 'completed')]);
    const observed = await observe({ labels: [], waits: [{ ...wait, itemKey: 'issue-3' }], forge });
    expect(reads).toEqual([]);
    expect(observed.unserved.map(entry => entry.reason)).toEqual([
      "the wait names no pull request, as its subject or as item 'issue-3'",
    ]);
  });

  test('a commit status posted again with the same result settles as the same delivery', async () => {
    const { observe } = await observer([settledWake]);
    const status = (id: string, context: string) => ({
      unit: { kind: 'commit_status' as const, id, name: context },
      nativeState: 'success',
      phase: 'completed' as const,
      nativeResult: 'success',
      result: 'success' as const,
      state: 'green' as const,
    });
    const first = await observe({
      labels: [],
      waits: [wait],
      forge: reader([status('100', 'build')]).forge,
    });
    const again = await observe({
      labels: [],
      waits: [wait],
      forge: reader([status('101', 'Build')]).forge,
    });
    expect(first.acceptances).toHaveLength(1);
    expect(again.acceptances.map(a => a.receipt.deliveryId)).toEqual([
      first.acceptances[0]?.receipt.deliveryId,
    ]);
  });

  test('past its deadline a wait is read for settled checks only', async () => {
    const { observe } = await observer([settledWake, checksWake, reviewWake]);
    const { forge, reads } = reader(
      [unit('77', 'completed')],
      [review('300', 'APPROVED', revision)]
    );
    const observed = await observe({
      labels: [],
      waits: [
        { ...wait, pastDeadline: true },
        { ...reviewWait, pastDeadline: true },
      ],
      forge,
    });
    // The review and the per-check binding keep their cutoff: only the checks are read.
    expect(reads).toEqual([{ remote, number: 7, revision, checks: true }]);
    expect(observed.acceptances.map(a => a.bindings[0]?.bindingId)).toEqual(['checks-settled']);

    // Past the deadline a read wakes nothing while a check still runs, a failure already in
    // or not; once the check finishes, a later read still wakes the open wait.
    const late = { ...wait, pastDeadline: true as const };
    const running = reader([unit('77', 'completed', 'failure'), unit('78', 'in_progress')]);
    expect(
      (await observe({ labels: [], waits: [late], forge: running.forge })).acceptances
    ).toEqual([]);
    const finished = reader([unit('77', 'completed', 'failure'), unit('78', 'completed')]);
    const woken = await observe({ labels: [], waits: [late], forge: finished.forge });
    expect(woken.acceptances.map(a => a.bindings[0]?.eventInputs)).toEqual([{ result: 'red' }]);
  });

  test('declares reads past the deadline only for settled-check wakes', async () => {
    const { plugin } = await observer([settledWake, checksWake, reviewWake]);
    expect(readPastDeadline(plugin)).toEqual([{ workflow: 'host', wait: 'checks' }]);
  });

  test('a source that receives webhooks delivers settled checks only by observing', async () => {
    // A check's webhook does not meet a settled-check wait: it is recorded unmatched.
    const recorded = recorder();
    const github = await adapter(config([settledWake]), recorded.intake);
    const payload = JSON.stringify(
      checkRunPayload({
        action: 'completed',
        check_run: {
          ...(checkRunPayload().check_run as Record<string, unknown>),
          head_sha: revision,
          status: 'completed',
          conclusion: 'success',
        },
      })
    );
    await github.receiveWebhook(payload, sign(payload), 'delivery-77', 'check_run');
    expect(recorded.calls.map(call => call.outcome)).toEqual(['unmatched']);

    const { observe } = await observer([settledWake], true);
    const { forge } = reader([unit('77', 'completed')]);
    const observed = await observe({ labels: [], waits: [wait], forge });
    expect(observed.acceptances.map(a => a.bindings[0]?.bindingId)).toEqual(['checks-settled']);
  });

  test('a source with no webhook secret refuses every delivery', async () => {
    const { plugin } = await observer([checksWake]);
    const payload = JSON.stringify(checkRunPayload());
    expect(
      await plugin.receive({
        body: payload,
        headers: { 'x-hub-signature-256': sign(payload), 'x-github-event': 'check_run' },
        receivedAt: '2026-09-22T10:00:00.000Z',
      })
    ).toEqual({ status: 'rejected', reason: 'unauthenticated' });
  });
});

describe('GitHub source plugin observing a wait about a branch', () => {
  const remote = 'https://github.com/owner/repo.git';
  const head = 'a'.repeat(40);
  const wait: ObservedItemWait = {
    workflowName: 'land',
    event: 'branch-green',
    about: { branch: 'dev' },
    subject: null,
    sinceCommit: null,
    itemKey: 'pr-7',
    runId: 'run-1',
    remote,
  };
  const branchWake = binding({
    bindingId: 'dev-green',
    selector: { kind: 'branch.checks.settled', actions: ['settled'] },
    inputMapping: { head: { source: 'field', field: 'branch.revision' } },
    wake: { workflow: 'land', wait: 'branch-green', about: { field: 'branch.name' } },
  });
  const check = (id: string, phase: 'completed' | 'running', outcome = 'success') => ({
    unit: { kind: 'check' as const, id, name: `check-${id}` },
    nativeState: phase === 'completed' ? 'completed' : 'in_progress',
    phase,
    nativeResult: phase === 'completed' ? outcome : null,
    result: phase === 'completed' ? (outcome as 'success' | 'failure') : null,
    state:
      phase !== 'completed'
        ? ('pending' as const)
        : outcome === 'success'
          ? ('green' as const)
          : ('red' as const),
  });
  /** A forge whose `dev` head is `revision` with `units`; `required` null when unknown. */
  function branchForge(
    units: CheckObservation[],
    options: {
      revision?: string;
      required?: CheckObservation[] | null;
      fail?: string;
      runsPending?: boolean;
    } = {}
  ) {
    const reads: { remote: string; branch: string }[] = [];
    const required = options.required === undefined ? [] : options.required;
    return {
      reads,
      forge: {
        ...refusingForge(),
        async branchChecks(input: { remote: string; branch: string }) {
          reads.push(input);
          if (options.fail !== undefined) throw new Error(options.fail);
          return {
            repo: { host: 'github.com', path: 'owner/repo' },
            branch: input.branch,
            revision: options.revision ?? head,
            units,
            summary: summarizeChecks(units),
            required:
              required === null ? null : { units: required, summary: summarizeChecks(required) },
            ...(required === null ? { requiredUnknownReason: 'HTTP 403' } : {}),
            runsPending: options.runsPending ?? false,
          };
        },
      },
    };
  }
  async function observer(bindings: Bound[]) {
    const plugin = await source(bindings);
    return { plugin, observe: observing(plugin) };
  }

  test('a branch wait wakes through the GitHub adapter when the rulesets 403 meets a classic read that succeeded', async () => {
    const { observe } = await observer([branchWake]);
    const fetchImpl: Fetch = async input => {
      const url = String(input);
      if (url.endsWith('/git/ref/heads/dev'))
        return Response.json({ ref: 'refs/heads/dev', object: { sha: head } });
      if (url.includes('/rules/branches/dev'))
        return Response.json({ message: 'the response message is not matched' }, { status: 403 });
      if (url.endsWith('/branches/dev')) return Response.json({});
      if (url.includes('/actions/runs'))
        return Response.json({ total_count: 0, workflow_runs: [] });
      if (url.includes('/check-runs'))
        return Response.json({
          check_runs: [{ id: 1, name: 'check-1', status: 'completed', conclusion: 'success' }],
        });
      if (url.includes('/statuses')) return Response.json([]);
      throw new Error(`Unexpected URL: ${url}`);
    };
    const observed = await observe({
      labels: [],
      waits: [wait],
      forge: githubChecksForge(fetchImpl),
    });
    expect(observed.unserved).toEqual([]);
    expect(observed.failed).toEqual([]);
    expect(observed.acceptances).toHaveLength(1);
    expect(observed.acceptances[0]?.bindings[0]?.eventInputs).toEqual({ head });
  });

  test('a wait that one binding reads is not unserved for another binding that cannot', async () => {
    const pinned = {
      ...branchWake.selector,
      repository: { host: 'github.com', path: 'acme/gone' },
    };
    const { observe } = await observer([
      branchWake,
      { ...branchWake, bindingId: 'pinned', selector: pinned },
    ]);
    const observed = await observe({
      labels: [],
      waits: [wait],
      forge: branchForge([check('1', 'running')]).forge,
      pinnedRead: async () => ({ kind: 'unserved', reason: 'no remote points there' }),
    });
    expect(observed.unserved).toEqual([]);
  });

  test('one read of a green head wakes every wait on the branch, each once, whatever commit it is', async () => {
    const { observe } = await observer([branchWake]);
    const other = { ...wait, itemKey: 'pr-9', runId: 'run-9' };
    const green = branchForge([check('1', 'completed')]);
    const first = await observe({ labels: [], waits: [wait, other], forge: green.forge });
    expect(green.reads).toEqual([{ remote, branch: 'dev' }]);
    expect(first.unserved).toEqual([]);
    expect(
      first.acceptances.map(acceptance => {
        const [start] = acceptance.bindings;
        return { wake: start?.wake, inputs: start?.eventInputs };
      })
    ).toEqual(
      ['pr-7', 'pr-9'].map(item => ({
        wake: {
          workflowName: 'land',
          wait: 'branch-green',
          about: { branch: 'dev' },
          repo: { host: 'github.com', path: 'owner/repo' },
          remoteAliases: declaredAliases,
          observedItemKey: item,
        },
        inputs: { head },
      }))
    );
    const ids = first.acceptances.map(acceptance => acceptance.receipt.deliveryId);
    expect(ids[0]).toStartWith(
      `observe:branch-checks-settled:github.com/owner/repo@dev:${head}:green:`
    );
    expect(ids[0]).toEndWith(':dev-green:pr-7:run-1');

    // The same state read again for the same runs is the same delivery, which the engine
    // admits as a replay. A later run that waits again on the same item while the head is
    // still green is a new delivery, so it is woken too.
    const again = await observe({ labels: [], waits: [wait, other], forge: green.forge });
    expect(again.acceptances.map(acceptance => acceptance.receipt.deliveryId)).toEqual(ids);
    const rerun = await observe({
      labels: [],
      waits: [{ ...wait, runId: 'run-2' }],
      forge: green.forge,
    });
    const rerunId = rerun.acceptances[0]?.receipt.deliveryId;
    expect(rerunId).toEndWith(':dev-green:pr-7:run-2');
    expect(rerunId?.slice(0, -':run-2'.length)).toBe(ids[0]?.slice(0, -':run-1'.length));

    // A head that moved is read as it is now: a new state, so a new delivery.
    const moved = branchForge([check('2', 'completed')], { revision: 'b'.repeat(40) });
    const after = await observe({ labels: [], waits: [wait], forge: moved.forge });
    expect(after.acceptances[0]?.receipt.deliveryId).toStartWith(
      `observe:branch-checks-settled:github.com/owner/repo@dev:${'b'.repeat(40)}:green:`
    );
  });

  test('a head that is red, still running, with a run pending, missing a required check or without checks wakes nothing', async () => {
    const { observe } = await observer([branchWake]);
    const notReported = { ...check('deploy', 'running'), nativeState: 'expected' };
    for (const forge of [
      branchForge([check('1', 'completed', 'failure')]).forge,
      branchForge([check('1', 'completed'), check('2', 'running')]).forge,
      // Every reported job green, but a workflow run on the head has not finished.
      branchForge([check('1', 'completed')], { runsPending: true }).forge,
      branchForge([check('1', 'completed')], { required: [notReported] }).forge,
      branchForge([]).forge,
    ])
      expect(await observe({ labels: [], waits: [wait], forge })).toMatchObject({
        acceptances: [],
        unserved: [],
        failed: [],
      });
  });

  test('a head whose required checks cannot be read, or a read that fails, is reported', async () => {
    const { observe } = await observer([branchWake]);
    const ref = {
      workflowName: 'land',
      event: 'branch-green',
      about: { branch: 'dev' },
      itemKey: 'pr-7',
    };
    const unknown = branchForge([check('1', 'completed')], { required: null });
    expect((await observe({ labels: [], waits: [wait], forge: unknown.forge })).unserved).toEqual([
      { wait: ref, reason: 'the checks cannot settle: HTTP 403' },
    ]);
    const gone = branchForge([], { fail: 'no branch dev' });
    expect((await observe({ labels: [], waits: [wait], forge: gone.forge })).failed).toEqual([
      { wait: ref, reason: 'no branch dev' },
    ]);
  });

  test('a branch wait is read past its deadline, and a branch and a commit never stand in for each other', async () => {
    const checksWake = binding({
      bindingId: 'checks-done',
      selector: { kind: 'check.changed', actions: ['changed'] },
      wake: { workflow: 'land', wait: 'branch-green', about: { field: 'check.revision' } },
    });
    const { plugin, observe } = await observer([branchWake, checksWake]);
    expect(readPastDeadline(plugin)).toEqual([{ workflow: 'land', wait: 'branch-green' }]);
    const green = branchForge([check('1', 'completed')]);
    const late = await observe({
      labels: [],
      waits: [{ ...wait, pastDeadline: true }],
      forge: green.forge,
    });
    expect(late.acceptances.map(acceptance => acceptance.bindings[0]?.bindingId)).toEqual([
      'dev-green',
    ]);

    const text = { ...wait, about: 'dev' };
    const crossed = async (only: Bound, about: ObservedItemWait) => {
      const { observe: read } = await observer([only]);
      const { unserved } = await read({ labels: [], waits: [about], forge: refusingForge() });
      return unserved.map(entry => entry.reason);
    };
    expect(await crossed(checksWake, wait)).toEqual([
      'check.changed wakes about check.revision are not about a branch',
    ]);
    expect(await crossed(branchWake, text)).toEqual(['the wait is about a commit, not a branch']);
  });
});

describe('GitHub source plugin settled checks, observed through the engine', () => {
  const roots: string[] = [];
  afterAll(async () => {
    await Promise.all(roots.map(removeTempTree));
  });

  test('a wait opened after its checks finished is met on the first pass, and once', async () => {
    const revision = 'a'.repeat(40);
    const remote = 'https://github.com/owner/repo.git';
    const root = await mkdtemp(join(tmpdir(), 'archon-settled-observe-'));
    roots.push(root);
    const directory = join(root, 'events');
    await writeEventFiles(
      [
        {
          sourceInstanceId: 'github-primary',
          module: join(import.meta.dir, 'source-plugin.ts'),
          ...config([
            binding({
              bindingId: 'checks-settled',
              selector: { kind: 'checks.settled', actions: ['settled'] },
              inputMapping: {},
              item: { field: 'subject.number', prefix: 'pr-' },
              wake: { workflow: 'host', wait: 'checks', about: { field: 'checks.revision' } },
            }),
          ]),
          observe: { everySeconds: 15 },
        },
      ],
      directory
    );
    const receipts = new Map<string, SourceReceiptAcceptance>();
    const sources = await loadTestSourceHost(directory, {
      acceptReceipt: async input => {
        const deliveryId = input.receipt.deliveryId ?? input.receipt.id;
        const replay = receipts.has(deliveryId);
        if (!replay) receipts.set(deliveryId, input);
        return { receiptId: deliveryId, replay };
      },
      isKnownUser: async () => true,
      hasDeliveryReceipt: async (_source, deliveryId) => receipts.has(deliveryId),
      getReceipt: async () => null,
      bells: { ring: async () => undefined, recent: async () => [] },
    });
    // Every check had completed by the time the waiting run completed and opened the wait,
    // so no webhook delivery follows; the first pass reads the settled state.
    const completed = (id: string) => ({
      unit: { kind: 'check' as const, id, name: `check-${id}` },
      nativeState: 'completed',
      phase: 'completed' as const,
      nativeResult: 'success',
      result: 'success' as const,
      state: 'green' as const,
    });
    const units = [completed('1'), completed('2'), completed('3')];
    let reads = 0;
    const observer = createItemWaitObserver({
      record: unrecorded,
      sources,
      store: {
        recordItemWaitReason: async () => undefined,
        listOpenItemWaits: async () => [
          {
            id: 'wait-1',
            itemId: 'item-1',
            runId: 'run-1',
            workflowName: 'host',
            position: 0,
            event: 'checks',
            about: revision,
            subject: null,
            sinceCommit: null,
            cannotEndReason: null,
            openedAt: '2026-01-01T00:00:00.000Z',
            deadlineAt: new Date(Date.now() + 86_400_000).toISOString(),
            closed: null,
          },
        ],
        getItem: (async () => ({ key: 'pr-7' })) as never,
        getWorkflowRun: (async () => ({ codebase_id: 'codebase-1' })) as never,
        getCodebase: (async () => ({ repository_url: remote })) as never,
      },
      forge: {
        ...refusingForge(),
        // The second read lists the same checks in another order: still the same state.
        prChecks: async input => ({
          ref: { repo: { host: 'github.com', path: 'owner/repo' }, number: input.number },
          revision: input.revision,
          units: reads++ === 0 ? units : [...units].reverse(),
          summary: summarizeChecks(units),
          required: { units: [], summary: summarizeChecks([]) },
          runsPending: false,
        }),
      },
    });
    const [first] = await observer.pass(new Date());
    expect(first?.error).toBeUndefined();
    expect(first?.receipts).toHaveLength(1);
    expect(first?.receipts[0]).toStartWith('observe:checks-settled:');
    const [second] = (await observer?.pass(new Date(Date.now() + 15_000))) ?? [];
    expect(second?.receipts).toEqual([]);
    expect(second?.replayed).toEqual(first?.receipts ?? []);
  });
});

describe('GitHub source plugin observing label bindings', () => {
  const repo = { host: 'github.com', path: 'owner/repo' };
  const intake = (overrides: Record<string, unknown> = {}) =>
    binding({
      bindingId: 'factory-intake',
      selector: {
        kind: 'label.changed',
        actions: ['added'],
        repository: repo,
        predicates: [{ field: 'label.name', equals: 'factory' }],
      },
      inputMapping: {
        number: { source: 'field', field: 'subject.number' },
        labeller: { source: 'field', field: 'label.actor.login' },
      },
      item: { field: 'subject.number', prefix: 'issue-' },
      ...overrides,
    });
  /** Issue 8 labelled by event 555, pull request 9 by event 556, and issue 10 with no add. */
  function labelReader() {
    const reads: string[] = [];
    return {
      reads,
      forge: {
        ...refusingForge(),
        async issuesWithLabel(input: { repo: typeof repo; label: string }) {
          reads.push(`list ${input.label}`);
          const item = (number: number, kind: 'issue' | 'pr') => ({
            ref: { repo, number },
            kind,
            url: `https://github.com/owner/repo/issues/${String(number)}`,
            state: 'open' as const,
          });
          return { ...input, items: [item(8, 'issue'), item(9, 'pr'), item(10, 'issue')] };
        },
        async labelAdded(input: {
          repo: typeof repo;
          kind: 'issue' | 'pr';
          number: number;
          label: string;
        }) {
          reads.push(`added ${input.kind} ${String(input.number)}`);
          return {
            subject: { kind: input.kind, ref: { repo, number: input.number } },
            name: input.label,
            added:
              input.number === 8 || input.number === 9
                ? {
                    id: String(547 + input.number),
                    at: '2026-11-23T10:00:00Z',
                    actor: {
                      host: 'github.com',
                      id: '4242',
                      login: 'maintainer',
                      type: 'user' as const,
                    },
                  }
                : null,
          };
        },
      },
    };
  }

  test('called as an engine without opened-issue reads calls it, the result has no new field', async () => {
    const plugin = await source([
      intake({
        bindingId: 'triage',
        selector: { kind: 'issue.lifecycle', actions: ['opened'], repository: repo },
        inputMapping: { number: { source: 'field', field: 'subject.number' } },
      }),
    ]);
    const { forge } = labelReader();
    const observed = await observing(plugin)({ waits: [], labels: [], forge });
    // An older engine parses the observation strictly; a key it does not know fails the pass.
    expect(observed).toBeDefined();
    expect(Object.keys(observed ?? {})).not.toContain('openedIssueFailures');
  });

  test('declares one read per labelled binding, and names each it cannot observe', async () => {
    const plugin = await source([
      intake({
        selector: {
          kind: 'label.changed',
          actions: ['added'],
          repository: repo,
          predicates: [{ field: 'label.name', in: ['factory', 'urgent'] }],
        },
      }),
      intake({
        bindingId: 'pr-labels',
        selector: {
          kind: 'label.changed',
          actions: ['added'],
          repository: repo,
          subject: { kind: 'pr', number: 3 },
          predicates: [{ field: 'label.name', equals: 'factory' }],
        },
      }),
      intake({
        bindingId: 'anywhere',
        selector: {
          kind: 'label.changed',
          actions: ['added'],
          predicates: [{ field: 'label.name', equals: 'factory' }],
        },
      }),
      intake({
        bindingId: 'any-label',
        selector: { kind: 'label.changed', actions: ['added'], repository: repo },
      }),
      intake({
        bindingId: 'removed-only',
        selector: {
          kind: 'label.changed',
          actions: ['removed'],
          repository: repo,
          predicates: [{ field: 'label.name', equals: 'factory' }],
        },
      }),
      intake({
        bindingId: 'waking',
        wake: { workflow: 'host', wait: 'labelled', about: { field: 'label.name' } },
      }),
      intake({
        bindingId: 'elsewhere',
        selector: {
          kind: 'label.changed',
          actions: ['added'],
          repository: { host: 'gitlab.example.com', path: 'owner/repo' },
          predicates: [{ field: 'label.name', equals: 'factory' }],
        },
      }),
      binding(),
    ]);
    expect(labelReads(plugin)).toEqual([
      { bindingId: 'factory-intake', repo, label: 'factory' },
      { bindingId: 'factory-intake', repo, label: 'urgent' },
      { bindingId: 'pr-labels', repo, label: 'factory' },
    ]);
    expect(unserved(plugin)).toEqual([
      { bindingId: 'anywhere', reason: 'the selector names no repository to list' },
      { bindingId: 'any-label', reason: 'the selector names no label' },
      { bindingId: 'removed-only', reason: 'only an added label is observed' },
      { bindingId: 'waking', reason: 'a label wake is not observed' },
      { bindingId: 'elsewhere', reason: "the selector's repository is not on github.com" },
      { bindingId: 'check-build', reason: 'a check.changed event is not observed' },
    ]);
    // Taking deliveries changes no read: a delivery rings for it.
    expect(labelReads(await source([intake()], true))).toEqual([
      { bindingId: 'factory-intake', repo, label: 'factory' },
    ]);
  });

  const onlyKind = (kind: 'issue' | 'pr', overrides: Record<string, unknown> = {}) =>
    intake({
      selector: {
        kind: 'label.changed',
        actions: ['added'],
        repository: repo,
        predicates: [
          { field: 'label.name', equals: 'factory' },
          { field: 'subject.kind', equals: kind },
        ],
      },
      ...overrides,
    });

  test('a labelled issue is one start, that its delivery leaves to the read; a pull request is not read', async () => {
    const issues = onlyKind('issue');
    const plugin = await source([issues]);
    const { forge, reads } = labelReader();
    const read = { bindingId: 'factory-intake', repo, label: 'factory' };
    const observed = await observing(plugin)({
      waits: [],
      labels: [{ ...read, seenSince: '2026-11-01T00:00:00Z' }],
      forge,
    });
    expect(reads).toEqual(['list factory', 'added issue 8', 'added issue 10']);
    expect(observed?.labelFailures).toEqual([
      {
        bindingId: 'factory-intake',
        label: 'factory',
        number: 10,
        reason: 'the forge records no add',
      },
    ]);
    const [accepted] = (observed?.labelAcceptances ?? []).map(entry => entry.acceptance);
    expect(observed?.labelAcceptances).toHaveLength(1);
    expect(observed?.acceptances).toEqual([]);
    expect(accepted?.receipt.deliveryId).toBe(
      'observe:label:github.com/owner/repo#8:555:factory-intake'
    );

    expect(accepted?.outcome).toBe('matched');
    expect(accepted?.bindings).toMatchObject([{ bindingId: 'factory-intake', itemKey: 'issue-8' }]);
    // The delivery of the same add only says which read is due.
    const payload = labelPayload({ issue: { number: 8, state: 'open' } });
    expect(await delivered([issues], 'issues', payload)).toMatchObject({
      starts: [],
      left: ['factory-intake'],
      changes: [{ kind: 'label', repo, label: 'factory' }],
    });

    // On the read's first sight, or when the add is older than it, the same add is recorded
    // under the same delivery, unmatched.
    const seeded = await observing(plugin)({
      waits: [],
      labels: [{ ...read, seenSince: null }],
      forge: labelReader().forge,
    });
    const older = await observing(plugin)({
      waits: [],
      labels: [{ ...read, seenSince: '2026-11-24T00:00:00Z' }],
      forge: labelReader().forge,
    });
    expect(older?.labelAcceptances.map(entry => entry.acceptance.outcome)).toEqual(['unmatched']);
    expect(seeded?.labelAcceptances.map(entry => entry.acceptance)).toMatchObject([
      { outcome: 'unmatched', bindings: [], receipt: { deliveryId: accepted?.receipt.deliveryId } },
    ]);
    expect(seeded?.labelAcceptances[0]?.acceptance.receipt.contentDigest).toBe(
      accepted?.receipt.contentDigest
    );
  });

  test('a labelled issue whose input mapping fails is recorded once as a refused start on its item', async () => {
    const broken = onlyKind('issue', {
      inputMapping: { labelId: { source: 'field', field: 'label.id' } },
    });
    const plugin = await source([broken]);
    const read = { bindingId: 'factory-intake', repo, label: 'factory' };
    const observed = await observing(plugin)({
      waits: [],
      labels: [{ ...read, seenSince: '2026-11-01T00:00:00Z' }],
      forge: labelReader().forge,
    });
    // Recorded, not reported as a pass failure: the receipt holds the refusal and its item.
    expect(observed?.labelFailures.map(failure => failure.reason)).toEqual([
      'the forge records no add',
    ]);
    expect(observed?.labelAcceptances.map(entry => entry.acceptance)).toMatchObject([
      {
        outcome: 'unmatched',
        bindings: [],
        receipt: { deliveryId: 'observe:label:github.com/owner/repo#8:555:factory-intake' },
        evaluatedBindings: [
          {
            bindingId: 'factory-intake',
            status: 'rejected',
            itemKey: 'issue-8',
            reason: expect.stringContaining('label.id'),
          },
        ],
        // Each add is its own event: only removing and adding the label starts it again.
        route: { kind: 'readd_label', label: 'factory' },
      },
    ]);
  });

  test('a labelled pull request is one start; an issue is not read', async () => {
    const prs = onlyKind('pr', { item: { field: 'subject.number', prefix: 'pr-' } });
    const plugin = await source([prs]);
    const { forge, reads } = labelReader();
    const observed = await observing(plugin)({
      waits: [],
      labels: [
        { bindingId: 'factory-intake', repo, label: 'factory', seenSince: '2026-11-01T00:00:00Z' },
      ],
      forge,
    });
    expect(reads).toEqual(['list factory', 'added pr 9']);
    expect(observed?.labelFailures).toEqual([]);
    const [accepted] = (observed?.labelAcceptances ?? []).map(entry => entry.acceptance);
    expect(observed?.labelAcceptances).toHaveLength(1);
    expect(accepted?.receipt.deliveryId).toBe(
      'observe:label:github.com/owner/repo#9:556:factory-intake'
    );
    expect(accepted?.outcome).toBe('matched');
    expect(accepted?.bindings.map(start => start.itemKey)).toEqual(['pr-9']);
  });

  // Issue 8 only, whose add the reader records, so a pass reads nothing else.
  const limitedTo = (...logins: string[]) =>
    intake({
      selector: {
        kind: 'label.changed',
        actions: ['added'],
        repository: repo,
        subject: { kind: 'issue', number: 8 },
        predicates: [
          { field: 'label.name', equals: 'factory' },
          { field: 'label.actor.login', in: logins },
        ],
      },
    });

  test('a label read names the labellers its binding admits, and none when it admits all', async () => {
    const plugin = await source([
      limitedTo('Maintainer', 'other'),
      intake({ bindingId: 'open' }),
      intake({
        bindingId: 'nobody',
        selector: {
          kind: 'label.changed',
          actions: ['added'],
          repository: repo,
          predicates: [
            { field: 'label.name', equals: 'factory' },
            { field: 'label.actor.login', in: ['a', 'B'] },
            { field: 'label.actor.login', equals: 'c' },
          ],
        },
      }),
      intake({
        bindingId: 'both',
        selector: {
          kind: 'label.changed',
          actions: ['added'],
          repository: repo,
          predicates: [
            { field: 'label.name', equals: 'factory' },
            { field: 'label.actor.login', in: ['a', 'B', 'b'] },
            { field: 'label.actor.login', in: ['b', 'c'] },
          ],
        },
      }),
    ]);
    expect(labelReads(plugin)).toEqual([
      { bindingId: 'factory-intake', repo, label: 'factory', labellers: ['Maintainer', 'other'] },
      { bindingId: 'open', repo, label: 'factory' },
      { bindingId: 'nobody', repo, label: 'factory', labellers: [] },
      { bindingId: 'both', repo, label: 'factory', labellers: ['B'] },
    ]);
  });

  test('a label added by someone the binding does not admit starts nothing and leaves no receipt', async () => {
    const read = {
      bindingId: 'factory-intake',
      repo,
      label: 'factory',
      seenSince: '2026-11-01T00:00:00Z',
    };
    const stranger = await observing(await source([limitedTo('someone-else')]))({
      waits: [],
      labels: [read],
      forge: labelReader().forge,
    });
    // Not a refusal and not a failure: the add is simply not this binding's.
    expect(stranger?.labelAcceptances).toEqual([]);
    expect(stranger?.labelFailures).toEqual([]);
    // The labeller is `maintainer`; the binding names `MAINTAINER`.
    const listed = await observing(await source([limitedTo('MAINTAINER')]))({
      waits: [],
      labels: [read],
      forge: labelReader().forge,
    });
    expect(listed?.labelAcceptances.map(entry => entry.acceptance.outcome)).toEqual(['matched']);
  });

  test('a selector that names no kind observes issues and pull requests', async () => {
    const plugin = await source([intake()]);
    const { forge, reads } = labelReader();
    const observed = await observing(plugin)({
      waits: [],
      labels: [
        { bindingId: 'factory-intake', repo, label: 'factory', seenSince: '2026-11-01T00:00:00Z' },
      ],
      forge,
    });
    expect(reads).toEqual(['list factory', 'added issue 8', 'added pr 9', 'added issue 10']);
    expect(
      observed?.labelAcceptances.map(entry => [
        entry.acceptance.receipt.deliveryId,
        entry.acceptance.outcome,
      ])
    ).toEqual([
      ['observe:label:github.com/owner/repo#8:555:factory-intake', 'matched'],
      ['observe:label:github.com/owner/repo#9:556:factory-intake', 'matched'],
    ]);
  });
});

describe('GitHub source plugin label bindings, observed through the engine', () => {
  const repo = { host: 'github.com', path: 'owner/repo' };
  const later = () => new Date(Date.now() + 60_000).toISOString();
  const intake = (overrides: Record<string, unknown> = {}) =>
    binding({
      bindingId: 'intake',
      selector: {
        kind: 'label.changed',
        actions: ['added'],
        repository: repo,
        predicates: [{ field: 'label.name', equals: 'factory' }],
      },
      inputMapping: { number: { source: 'field', field: 'subject.number' } },
      item: { field: 'subject.number', prefix: 'issue-' },
      ...overrides,
    });
  const roots: string[] = [];
  afterAll(async () => {
    await Promise.all(roots.map(removeTempTree));
  });

  /**
   * One install: its receipts, the open labelled items with their latest add (issues unless
   * marked `pr`), and a pass.
   */
  function install() {
    const receipts = new Map<string, SourceReceiptAcceptance>();
    const issues = new Map<number, { id: string; at: string; kind?: 'pr' }>();
    // Open issues by when they were created, for opened-issue reads.
    const opened = new Map<number, string>();
    const reads: string[] = [];
    // Items whose label events the forge cannot read.
    const failing = new Set<number>();
    const known = { users: (_id: string) => true };
    const forge = {
      ...refusingForge(),
      async issuesWithLabel(input: { repo: typeof repo; label: string }) {
        reads.push(`list ${input.label}`);
        return {
          ...input,
          items: [...issues].map(([number, entry]) => ({
            ref: { repo, number },
            kind: entry.kind ?? ('issue' as const),
            url: `https://github.com/owner/repo/issues/${String(number)}`,
            state: 'open' as const,
          })),
        };
      },
      async labelAdded(input: {
        repo: typeof repo;
        kind: 'issue' | 'pr';
        number: number;
        label: string;
      }) {
        reads.push(`added ${String(input.number)}`);
        if (failing.has(input.number)) throw new Error('events unavailable');
        const added = issues.get(input.number);
        return {
          subject: { kind: input.kind, ref: { repo, number: input.number } },
          name: input.label,
          added: added ? { id: added.id, at: added.at, actor: null } : null,
        };
      },
      async issuesOpened(input: { repo: typeof repo; since: string }) {
        reads.push(`opened since ${input.since}`);
        return {
          ...input,
          items: [...opened]
            .filter(([, createdAt]) => Date.parse(createdAt) >= Date.parse(input.since))
            .map(([number, createdAt]) => ({
              ref: { repo, number },
              kind: 'issue' as const,
              url: `https://github.com/owner/repo/issues/${String(number)}`,
              state: 'open' as const,
              createdAt,
              author: { host: 'github.com', id: '77', login: 'reporter', type: 'user' as const },
            })),
        };
      },
    };
    const pass = async (bindings: Bound[]) => {
      const root = await mkdtemp(join(tmpdir(), 'archon-label-observe-'));
      roots.push(root);
      const directory = join(root, 'events');
      await writeEventFiles(
        [
          {
            sourceInstanceId: 'github-primary',
            module: join(import.meta.dir, 'source-plugin.ts'),
            config: { version: 1, host: 'github.com' },
            bindings: configured(bindings),
            observe: { everySeconds: 15 },
          },
        ],
        directory
      );
      const sources = await loadTestSourceHost(directory, {
        acceptReceipt: async input => {
          const deliveryId = input.receipt.deliveryId ?? input.receipt.id;
          const replay = receipts.has(deliveryId);
          if (!replay) receipts.set(deliveryId, input);
          return { receiptId: deliveryId, replay };
        },
        isKnownUser: async id => known.users(id),
        hasDeliveryReceipt: async (_source, deliveryId) => receipts.has(deliveryId),
        bells: { ring: async () => undefined, recent: async () => [] },
        getReceipt: async id => {
          const found = [...receipts.values()].find(receipt => receipt.receipt.id === id);
          return found
            ? {
                ...found.receipt,
                itemKey: null,
                retries: null,
                firedSource: null,
                outcome: found.outcome,
                reason: null,
                bindings: [],
                damagedBindings: [],
              }
            : null;
        },
      });
      const observer = createItemWaitObserver({
        record: unrecorded,
        sources,
        store: {
          listOpenItemWaits: async () => [],
          recordItemWaitReason: async () => undefined,
          getItem: async () => null,
          getWorkflowRun: async () => null,
          getCodebase: async () => null,
        },
        forge,
      });
      const [report] = await observer.pass(new Date());
      return report;
    };
    const matched = () =>
      [...receipts.values()]
        .filter(receipt => receipt.outcome === 'matched')
        .map(receipt => receipt.receipt.deliveryId);
    return { receipts, issues, opened, failing, reads, known, pass, matched };
  }

  test('an issue reopened after the first sight does not start the label it already had', async () => {
    const observed = install();
    // Issue 7 is closed when the binding is first seen, so the first pass lists nothing.
    await observed.pass([intake()]);
    observed.issues.set(7, { id: 'event-7', at: '2020-01-01T00:00:00Z' });
    expect((await observed.pass([intake()]))?.error).toBeUndefined();
    expect(observed.matched()).toEqual([]);
    // Removed and added again after the first sight, it starts.
    observed.issues.set(7, { id: 'event-8', at: later() });
    await observed.pass([intake()]);
    expect(observed.matched()).toEqual(['observe:label:github.com/owner/repo#7:event-8:intake']);
  });

  test('a label added while the first pass has a failed read starts once the read recovers', async () => {
    const observed = install();
    // Issue 5 carries the label before the binding is first seen, and its events fail to read.
    observed.issues.set(5, { id: 'event-5', at: '2020-01-01T00:00:00Z' });
    observed.failing.add(5);
    expect((await observed.pass([intake()]))?.error).toContain('events unavailable');
    // Issue 7 is labelled before the pass on which issue 5 reads again.
    observed.issues.set(7, { id: 'event-7', at: later() });
    observed.failing.clear();
    expect((await observed.pass([intake()]))?.error).toBeUndefined();
    expect(observed.matched()).toEqual(['observe:label:github.com/owner/repo#7:event-7:intake']);
  });

  const triage = (overrides: Record<string, unknown> = {}) =>
    binding({
      bindingId: 'triage',
      selector: { kind: 'issue.lifecycle', actions: ['opened'], repository: repo },
      inputMapping: { number: { source: 'field', field: 'subject.number' } },
      item: { field: 'subject.number', prefix: 'issue-' },
      ...overrides,
    });

  test('an issue opened after the binding is first seen starts once, also after a restart', async () => {
    const observed = install();
    // Issue 3 is open before the binding is first seen. The first pass reads no issues.
    observed.opened.set(3, '2020-01-01T00:00:00Z');
    expect((await observed.pass([triage()]))?.error).toBeUndefined();
    expect(observed.reads).toEqual([]);

    // Each pass is a new process, so the second one is also a restarted watch.
    observed.opened.set(9, later());
    expect((await observed.pass([triage()]))?.receipts).toEqual([
      'observe:issue-opened:github.com/owner/repo#9:triage',
    ]);
    const receipt = observed.receipts.get('observe:issue-opened:github.com/owner/repo#9:triage');
    expect(receipt?.bindings).toMatchObject([{ bindingId: 'triage', itemKey: 'issue-9' }]);
    expect(receipt?.receipt.sourceActor).toEqual({ source: 'github-primary', id: '77' });

    // Listed again, it is a replay and starts nothing; issue 3 never starts.
    expect((await observed.pass([triage()]))?.receipts).toEqual([]);
    expect(observed.matched()).toEqual(['observe:issue-opened:github.com/owner/repo#9:triage']);
  });

  test('every binding the source cannot observe is reported, with why', async () => {
    const observed = install();
    const comments = binding({
      bindingId: 'comments',
      selector: { kind: 'comment.changed', actions: ['created'], repository: repo },
      inputMapping: { number: { source: 'field', field: 'subject.number' } },
      item: { field: 'subject.number', prefix: 'issue-' },
    });
    const closing = triage({
      bindingId: 'closing',
      selector: { kind: 'issue.lifecycle', actions: ['closed'], repository: repo },
    });
    expect((await observed.pass([triage(), closing, comments]))?.unservedBindings).toEqual([
      { bindingId: 'closing', reason: 'only an opened issue is observed' },
      { bindingId: 'comments', reason: 'a comment.changed event is not observed' },
    ]);
  });

  test('changing the item mapping does not start an add already recorded', async () => {
    const observed = install();
    await observed.pass([intake()]);
    observed.issues.set(7, { id: 'event-7', at: later() });
    await observed.pass([intake()]);
    const remapped = intake({ item: { field: 'subject.number', prefix: 'ticket-' } });
    expect((await observed.pass([remapped]))?.receipts).toEqual([]);
    expect(observed.matched()).toHaveLength(1);
  });

  test('a binding that cannot start does not stop a new binding from being seen', async () => {
    const observed = install();
    const stale = intake({ runAsUserId: 'removed-user' });
    await observed.pass([stale]);
    observed.known.users = id => id !== 'removed-user';
    observed.issues.set(7, { id: 'event-7', at: later() });
    const fresh = intake({ bindingId: 'fresh' });
    expect((await observed.pass([stale, fresh]))?.error).toContain('unknown run-as user');
    // A label added after the fresh binding's first sight starts it.
    observed.issues.set(8, { id: 'event-8', at: later() });
    await observed.pass([stale, fresh]);
    expect(observed.matched()).toEqual(['observe:label:github.com/owner/repo#8:event-8:fresh']);
  });

  test('a label added to a pull request starts its binding once on the pull request', async () => {
    const observed = install();
    const prs = intake({
      selector: {
        kind: 'label.changed',
        actions: ['added'],
        repository: repo,
        predicates: [
          { field: 'label.name', equals: 'factory' },
          { field: 'subject.kind', equals: 'pr' },
        ],
      },
      item: { field: 'subject.number', prefix: 'pr-' },
    });
    // Pull request 6 has the label when the binding is first seen, so it starts nothing.
    observed.issues.set(6, { id: 'event-6', at: '2020-01-01T00:00:00Z', kind: 'pr' });
    await observed.pass([prs]);
    observed.issues.set(7, { id: 'event-7', at: later(), kind: 'pr' });
    observed.issues.set(8, { id: 'event-8', at: later() });
    observed.reads.length = 0;
    expect((await observed.pass([prs]))?.error).toBeUndefined();
    // Issue 8 is never read: the binding selects pull requests.
    expect(observed.reads).toEqual(['list factory', 'added 6', 'added 7']);
    expect(observed.matched()).toEqual(['observe:label:github.com/owner/repo#7:event-7:intake']);
    expect(
      observed.receipts.get('observe:label:github.com/owner/repo#7:event-7:intake')?.bindings
    ).toMatchObject([{ bindingId: 'intake', itemKey: 'pr-7' }]);
    // The same add on the next pass is a replay; removed and added again, it starts again.
    expect((await observed.pass([prs]))?.receipts).toEqual([]);
    observed.issues.set(7, { id: 'event-9', at: later(), kind: 'pr' });
    await observed.pass([prs]);
    expect(observed.matched()).toEqual([
      'observe:label:github.com/owner/repo#7:event-7:intake',
      'observe:label:github.com/owner/repo#7:event-9:intake',
    ]);
  });
});

describe('GitHub source plugin leaving a delivery to the reads', () => {
  const repo = { host: 'github.com', path: 'owner/repo' };
  const labelled = (actions: string[]) =>
    binding({
      bindingId: 'labelled',
      selector: {
        kind: 'label.changed',
        actions,
        repository: repo,
        predicates: [{ field: 'label.name', equals: 'factory' }],
      },
      inputMapping: {},
    });
  const comments = binding({
    bindingId: 'comments',
    selector: { kind: 'comment.changed', actions: ['created'], repository: repo },
    inputMapping: {},
  });
  const opened = binding({
    bindingId: 'opened',
    selector: { kind: 'issue.lifecycle', actions: ['opened', 'closed'], repository: repo },
    inputMapping: {},
  });
  const settled = binding({
    bindingId: 'settled',
    selector: { kind: 'checks.settled', actions: ['settled'] },
    inputMapping: {},
    wake: { workflow: 'host', wait: 'checks', about: { field: 'checks.revision' } },
  });
  const issue = (action: string, extra: Record<string, unknown> = {}) =>
    JSON.stringify({
      action,
      repository: { full_name: 'owner/repo' },
      sender: { id: 1, login: 'someone' },
      issue: { number: 7, state: 'open' },
      ...extra,
    });

  test('an event with no read starts its binding from the delivery, also beside one that has', async () => {
    const both = labelled(['added', 'removed']);
    const removed = issue('unlabeled', { label: { id: 1, name: 'factory' } });
    expect(await delivered([both], 'issues', removed)).toMatchObject({
      starts: ['labelled'],
      changes: [],
    });
    expect(await delivered([opened], 'issues', issue('closed'))).toMatchObject({
      starts: ['opened'],
      changes: [],
    });
    expect(await delivered([opened], 'issues', issue('opened'))).toMatchObject({
      starts: [],
      left: ['opened'],
      changes: [{ kind: 'opened-issues', repo }],
    });
    const comment = issue('created', { comment: { id: 5, user: { id: 1, login: 'someone' } } });
    // With no binding a read serves, the source rings nothing.
    expect(await delivered([comments], 'issue_comment', comment)).toMatchObject({
      starts: ['comments'],
      changes: undefined,
    });
  });

  test('a check rings once it completes, or in any phase for a binding that wakes on a check', async () => {
    const anyCheck = binding({
      selector: { kind: 'check.changed', actions: ['changed'] },
      wake: { workflow: 'host', wait: 'checks', about: { field: 'check.revision' } },
    });
    const running = JSON.stringify(checkRunPayload());
    const commit = { kind: 'commit', repo, revision: 'opaque-revision-id' };
    expect((await delivered([settled], 'check_run', running)).changes).toEqual([]);
    expect((await delivered([anyCheck], 'check_run', running)).changes).toEqual([
      commit as { kind: 'commit'; repo: typeof repo; revision: string },
    ]);
    const status = JSON.stringify({
      id: 9,
      sha: 'opaque-revision-id',
      context: 'ci',
      state: 'success',
      branches: [{ name: 'dev' }, { name: 'topic' }],
      repository: { full_name: 'owner/repo' },
    });
    expect((await delivered([settled], 'status', status)).changes).toMatchObject([
      commit,
      { kind: 'branch', repo, branch: 'dev' },
      { kind: 'branch', repo, branch: 'topic' },
    ]);
  });

  test('a body sent again under another id or event name is the same delivery', async () => {
    const body = issue('unlabeled', { label: { id: 1, name: 'factory' } });
    const ids = await Promise.all([
      delivered([labelled(['removed'])], 'issues', body, 'delivery-1'),
      delivered([labelled(['removed'])], 'issues', body, 'delivery-2'),
      delivered([labelled(['removed'])], 'pull_request_review', body, 'delivery-3'),
    ]);
    expect(new Set(ids.map(result => result.deliveryId)).size).toBe(1);
  });

  test('names each binding no read serves and how it starts, and rings only when one is served', async () => {
    const wrongItem = binding({
      bindingId: 'reviewed',
      selector: { kind: 'review.changed', actions: ['submitted'] },
      inputMapping: {},
      item: { field: 'review.id', prefix: 'review-' },
      wake: { workflow: 'host', wait: 'review', about: { field: 'review.commit' } },
    });
    const plugin = await source([labelled(['removed']), comments, wrongItem, settled], true);
    const starts = '; it starts from its signed delivery to archon serve';
    expect(unserved(plugin)).toEqual([
      { bindingId: 'labelled', reason: `only an added label is observed${starts}` },
      { bindingId: 'comments', reason: `a comment.changed event is not observed${starts}` },
      {
        bindingId: 'reviewed',
        reason: `the binding's item is not mapped from the pull request's number${starts}`,
      },
    ]);
    expect(plugin.bells).toEqual({ remoteAliases: declaredAliases });
    expect((await source([comments], true)).bells).toBeUndefined();
    // Without a secret no delivery can ring, and it says what is missing.
    const silent = await source([settled]);
    expect(silent.bells).toBeUndefined();
    expect(silent.noBells).toContain('webhookSecretEnv');
  });

  test('a host that only observes needs no webhook secret, and one that receives does', async () => {
    const make = (observingOnly?: true) =>
      createGitHubWebhookSource({
        sourceInstanceId: 'github-primary',
        config: { version: 1, host: 'github.com', webhookSecretEnv: 'ARCHON_NO_SUCH_SECRET' },
        bindings: configured([settled]),
        ...(observingOnly && { observingOnly }),
      });
    const plugin = await make(true);
    expect(plugin.bells).toBeDefined();
    const body = JSON.stringify(checkRunPayload());
    const headers = { 'x-hub-signature-256': sign(body), 'x-github-event': 'check_run' };
    expect((await plugin.receive({ body, headers, receivedAt: '' })).status).toBe('rejected');
    expect(() => make()).toThrow('ARCHON_NO_SUCH_SECRET');
  });
});
