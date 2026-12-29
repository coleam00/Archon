import { describe, expect, test } from 'bun:test';
import { z } from 'zod';
import {
  createForgeInputBindingSchema,
  createForgeBindingSchema,
  forgeEventEnvelopeSchema,
  forgeEventSelectorSchema,
  mapForgeInputs,
  matchForgeEvent,
  settledChecks,
  sourceActorSchema,
} from './index';

describe('source actor account type', () => {
  const base = { host: 'github.com', id: '1', login: 'octo' };
  test('is optional and nullable, so records without it still validate', () => {
    expect(sourceActorSchema.parse(base)).toEqual(base);
    expect(sourceActorSchema.parse({ ...base, type: null }).type).toBeNull();
    for (const type of ['user', 'bot', 'organization'] as const)
      expect(sourceActorSchema.parse({ ...base, type }).type).toBe(type);
  });
  test('refuses a value outside the named kinds', () => {
    expect(sourceActorSchema.safeParse({ ...base, type: 'Bot' }).success).toBe(false);
  });
});

describe('settled checks', () => {
  const summary = (
    state: 'none' | 'pending' | 'green' | 'red' | 'gated' | 'unknown',
    counts: Partial<Record<'green' | 'red' | 'pending' | 'gated' | 'unknown', number>>
  ) => {
    const full = { green: 0, red: 0, pending: 0, gated: 0, unknown: 0, ...counts };
    const total = Object.values(full).reduce((sum, count) => sum + count, 0);
    return { state, counts: { total, ...full } };
  };
  // Every run finished, and the base requires nothing: a known empty required set.
  const done = { runsPending: false, required: { summary: summary('none', {}) } };
  test.each([
    ['one check still pending', summary('pending', { green: 2, pending: 1 }), done, null],
    ['a failure while another still runs', summary('red', { red: 1, pending: 1 }), done, null],
    ['all concluded green', summary('green', { green: 3 }), done, 'green'],
    ['all concluded with a failure', summary('red', { green: 2, red: 1 }), done, 'red'],
    [
      'a check concluded asking for an action',
      summary('gated', { green: 1, gated: 1 }),
      done,
      'gated',
    ],
    ['no checks registered yet', summary('none', {}), done, null],
    [
      'a plugin that does not say whether runs are pending',
      summary('green', { green: 1 }),
      { required: done.required },
      null,
    ],
    [
      'a plugin that did not establish the required set',
      summary('green', { green: 1 }),
      { runsPending: false, required: null },
      null,
    ],
    [
      'a required check that has not reported',
      summary('green', { green: 1 }),
      { runsPending: false, required: { summary: summary('pending', { green: 1, pending: 1 }) } },
      null,
    ],
    [
      'every required check concluded',
      summary('green', { green: 2 }),
      { runsPending: false, required: { summary: summary('green', { green: 1 }) } },
      'green',
    ],
    [
      'a CI run with no check reported yet',
      summary('green', { green: 1 }),
      { runsPending: true, required: done.required },
      null,
    ],
    [
      'a branch commit whose newest run was cancelled',
      summary('green', { green: 1 }),
      { ...done, runsCancelled: true },
      null,
    ],
  ] as const)('%s', (_name, checks, runs, expected) => {
    expect(settledChecks({ summary: checks, ...runs })).toBe(expected);
  });
});

describe('authored forge bindings', () => {
  const parsed = forgeEventEnvelopeSchema.parse({
    schemaVersion: 1,
    sourceInstanceId: 'github-primary',
    deliveryId: 'd',
    contentDigest: 'digest',
    receivedAt: '2026-09-22T10:00:01Z',
    occurredAt: null,
    event: {
      kind: 'pr.lifecycle',
      action: 'opened',
      pr: { repo: { host: 'github.com', path: 'org/repo' }, number: 9 },
      state: 'open',
      draft: false,
      head: { objectId: 'opaque', branch: 'feature' },
      base: { objectId: 'base', branch: 'dev' },
    },
  });

  test('matches exact identity and variant predicates', () => {
    expect(
      matchForgeEvent(
        {
          kind: 'pr.lifecycle',
          actions: ['opened'],
          repository: { host: 'github.com', path: 'org/repo' },
          subject: { kind: 'pr', number: 9 },
          predicates: [{ field: 'pr.base.branch', equals: 'dev' }],
        },
        parsed.event
      )
    ).toBe(true);
    expect(
      matchForgeEvent(
        {
          kind: 'pr.lifecycle',
          actions: ['opened'],
          repository: { host: 'github.com', path: 'other' },
        },
        parsed.event
      )
    ).toBe(false);
  });

  test('admits a label event only from the named labellers, whatever their case', () => {
    const labelled = {
      kind: 'label.changed',
      action: 'added',
      subject: {
        kind: 'issue',
        ref: { repo: { host: 'github.com', path: 'org/repo' }, number: 7 },
      },
      label: { name: 'factory', id: null },
      actor: { host: 'github.com', id: '42', login: 'wirasm' },
    } as const;
    const only = (predicate: Record<string, unknown>) =>
      forgeEventSelectorSchema.parse({
        kind: 'label.changed',
        actions: ['added'],
        predicates: [{ field: 'label.name', equals: 'factory' }, predicate],
      });
    const listed = only({ field: 'label.actor.login', in: ['Wirasm', 'other'] });
    expect(matchForgeEvent(listed, labelled)).toBe(true);
    expect(matchForgeEvent(only({ field: 'label.actor.login', equals: 'WIRASM' }), labelled)).toBe(
      true
    );
    expect(matchForgeEvent(only({ field: 'label.actor.login', equals: 'octo' }), labelled)).toBe(
      false
    );
    expect(
      matchForgeEvent(only({ field: 'label.actor.login', equals: 'wirasm' }), {
        ...labelled,
        actor: { ...labelled.actor, login: 'Wirasm' },
      })
    ).toBe(true);
    expect(
      matchForgeEvent(listed, { ...labelled, actor: { ...labelled.actor, login: 'stranger' } })
    ).toBe(false);
    expect(matchForgeEvent(listed, { ...labelled, actor: null })).toBe(false);
    // Several labeller predicates all apply, a pack's own list and the install's: only a
    // login both admit, whatever its case, matches; one only either list admits does not.
    const both = forgeEventSelectorSchema.parse({
      kind: 'label.changed',
      actions: ['added'],
      predicates: [
        { field: 'label.actor.login', in: ['wirasm', 'pack-only'] },
        { field: 'label.actor.login', in: ['Wirasm', 'install-only'] },
      ],
    });
    const by = (login: string) => ({ ...labelled, actor: { ...labelled.actor, login } });
    expect(matchForgeEvent(both, by('WIRASM'))).toBe(true);
    expect(matchForgeEvent(both, by('pack-only'))).toBe(false);
    expect(matchForgeEvent(both, by('install-only'))).toBe(false);
    // Without the predicate a selector admits every labeller, as before.
    expect(
      matchForgeEvent(
        forgeEventSelectorSchema.parse({ kind: 'label.changed', actions: ['added'] }),
        { ...labelled, actor: null }
      )
    ).toBe(true);
    // The label name still compares exactly.
    expect(matchForgeEvent(listed, { ...labelled, label: { name: 'Factory', id: null } })).toBe(
      false
    );
  });

  test('refuses a labeller predicate off a label event, with both or neither of equals and in, or empty', () => {
    const selector = (kind: string, predicate: Record<string, unknown>) => ({
      kind,
      actions: kind === 'label.changed' ? ['added'] : ['created'],
      predicates: [{ field: 'label.actor.login', ...predicate }],
    });
    expect(
      forgeEventSelectorSchema.safeParse(selector('label.changed', { equals: 'a' })).success
    ).toBe(true);
    for (const rejected of [
      selector('comment.changed', { equals: 'a' }),
      selector('label.changed', { equals: 'a', in: ['b'] }),
      selector('label.changed', {}),
      selector('label.changed', { in: [] }),
      selector('label.changed', { equals: '' }),
    ])
      expect(forgeEventSelectorSchema.safeParse(rejected).success).toBe(false);
  });

  test('maps typed literals and direct fields and rejects missing facts', () => {
    const bindingSchema = createForgeInputBindingSchema(
      z.union([z.string(), z.number(), z.boolean(), z.null()])
    );
    const mapping = {
      attempts: bindingSchema.parse({ source: 'literal', value: 3 }),
      pr: bindingSchema.parse({ source: 'field', field: 'subject.number' }),
    };
    expect(mapForgeInputs(mapping, parsed.event)).toEqual({
      ok: true,
      inputs: { attempts: 3, pr: 9 },
    });
    expect(
      mapForgeInputs(
        { result: bindingSchema.parse({ source: 'field', field: 'check.result' }) },
        parsed.event
      )
    ).toEqual({
      ok: false,
      input: 'result',
      field: 'check.result',
      reason: 'Required event field check.result is unavailable',
    });
  });

  test('rejects selector and input fields that cannot exist on the selected variant', () => {
    const bindingSchema = createForgeBindingSchema(
      z.union([z.string(), z.number(), z.boolean(), z.null()])
    );
    expect(() =>
      bindingSchema.parse({
        selector: {
          kind: 'issue.lifecycle',
          actions: ['merged'],
          predicates: [{ field: 'check.result', equals: 'success' }],
        },
        inputs: { result: { source: 'field', field: 'check.result' } },
      })
    ).toThrow();
    expect(() =>
      bindingSchema.parse({
        selector: { kind: 'check.changed', actions: ['changed'] },
        inputs: { result: { source: 'field', field: 'check.result' } },
      })
    ).not.toThrow();
  });

  test('maps who changed a label and who wrote a comment', () => {
    const bindingSchema = createForgeInputBindingSchema(z.string());
    const subject = {
      kind: 'issue',
      ref: { repo: { host: 'github.com', path: 'org/repo' }, number: 7 },
    } as const;
    const octo = { host: 'github.com', id: '42', login: 'octo' };
    const field = (name: string) => bindingSchema.parse({ source: 'field', field: name });
    const labelled = {
      kind: 'label.changed',
      action: 'added',
      subject,
      label: { name: 'archon-triage', id: null },
      actor: octo,
    } as const;
    expect(
      mapForgeInputs({ id: field('label.actor.id'), login: field('label.actor.login') }, labelled)
    ).toEqual({ ok: true, inputs: { id: '42', login: 'octo' } });
    expect(
      mapForgeInputs({ id: field('label.actor.id') }, { ...labelled, actor: null })
    ).toMatchObject({ ok: false, field: 'label.actor.id' });
    const commented = {
      kind: 'comment.changed',
      action: 'created',
      subject,
      comment: { id: '900', author: octo },
    } as const;
    expect(
      matchForgeEvent(
        { kind: 'comment.changed', actions: ['created'], subject: { kind: 'issue', number: 7 } },
        commented
      )
    ).toBe(true);
    expect(
      mapForgeInputs(
        {
          number: field('subject.number'),
          comment: field('comment.id'),
          author: field('comment.author.login'),
        },
        commented
      )
    ).toEqual({ ok: true, inputs: { number: 7, comment: '900', author: 'octo' } });
    expect(() =>
      createForgeBindingSchema(z.string()).parse({
        selector: { kind: 'comment.changed', actions: ['created'] },
        inputs: { actor: { source: 'field', field: 'label.actor.login' } },
      })
    ).toThrow();
  });

  test('selects a review by its state and maps the commit it was made on', () => {
    const reviewed = {
      kind: 'review.changed',
      action: 'submitted',
      pr: { repo: { host: 'github.com', path: 'org/repo' }, number: 7 },
      review: {
        id: '300',
        state: 'approved',
        nativeState: 'APPROVED',
        commit: 'abc123',
        author: { host: 'github.com', id: '42', login: 'octo' },
      },
    } as const;
    const binding = createForgeBindingSchema(z.string()).parse({
      selector: {
        kind: 'review.changed',
        actions: ['submitted'],
        subject: { kind: 'pr', number: 7 },
        predicates: [{ field: 'review.state', in: ['approved', 'changes_requested'] }],
      },
      inputs: {
        number: { source: 'field', field: 'subject.number' },
        commit: { source: 'field', field: 'review.commit' },
      },
    });
    expect(matchForgeEvent(binding.selector, reviewed)).toBe(true);
    expect(
      matchForgeEvent(binding.selector, {
        ...reviewed,
        review: { ...reviewed.review, state: 'commented' },
      })
    ).toBe(false);
    expect(mapForgeInputs(binding.inputs, reviewed)).toEqual({
      ok: true,
      inputs: { number: 7, commit: 'abc123' },
    });
    expect(
      mapForgeInputs(binding.inputs, { ...reviewed, review: { ...reviewed.review, commit: null } })
    ).toMatchObject({ ok: false, field: 'review.commit' });
    expect(() =>
      createForgeBindingSchema(z.string()).parse({
        selector: {
          kind: 'review.changed',
          actions: ['submitted'],
          subject: { kind: 'issue', number: 7 },
        },
        inputs: {},
      })
    ).toThrow();
  });
});
