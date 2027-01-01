import { InvalidCodebaseDefaultCwdError } from '../utils/codebase-path';
import { SourceReceiptDigestConflictError } from '@archon/workflows/resource-start-store';
import { afterEach, describe, expect, mock, test } from 'bun:test';
import { execFileSync } from 'node:child_process';
import { mkdtemp, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { readEventFiles } from './event-files';
import { removeTempTree } from '@archon/paths/test-utils';
import type { SourceReceiptAcceptance } from '@archon/workflows/schemas/resource-start';
import type { StoredItemWait } from '@archon/workflows/schemas/item-wait';
import type { ObservedItemWait } from '@archon/workflows/webhook-source-plugin';
import {
  loadTestSourceHost,
  type TestSource,
  unrecorded,
  writeEventFiles,
} from './event-files.test-fixture';
import {
  createItemWaitObserver,
  type ItemWaitObserverStore,
  type WebhookSourceHostDependencies,
} from './source-plugins';

const roots: string[] = [];
afterEach(async () => {
  await Promise.all(roots.splice(0).map(removeTempTree));
});

function acceptance(
  sourceInstanceId = 'source-1'
): Extract<SourceReceiptAcceptance, { outcome: 'matched' }> {
  return {
    receipt: {
      id: '11111111-1111-4111-8111-111111111111',
      sourceInstanceId,
      deliveryId: 'delivery-1',
      contentDigest: 'sha256:digest',
      receivedAt: '2026-01-01T00:00:00.000Z',
      occurredAt: null,
      sourceActor: null,
    },
    outcome: 'matched',
    bindings: [
      {
        bindingId: 'binding-1',
        bindingRevision: null,
        hostId: 'host-1',
        runAsUserId: 'user-1',
        resource: 'repo:one',
        capacity: 1,
        overlap: 'queue',
        launch: {
          cwd: '/tmp/repo',
          workflowName: 'work',
          inputs: {},
          isolation: { kind: 'in-place' },
        },
      },
    ],
  };
}

/** A store that accepts every receipt: a test passes only the parts its case is about. */
function deps(over: Partial<WebhookSourceHostDependencies> = {}): WebhookSourceHostDependencies {
  return {
    acceptReceipt: async () => ({ receiptId: 'unused', replay: false }),
    isKnownUser: async () => true,
    hasDeliveryReceipt: async () => false,
    getReceipt: async () => null,
    bells: { ring: async () => undefined, recent: async () => [] },
    ...over,
  };
}

/** Owned files for one source, running `module`; `source` changes its entry. */
async function sourceFiles(module: string, source: Partial<TestSource> = {}): Promise<string> {
  const root = await mkdtemp(join(tmpdir(), 'archon-webhook-source-'));
  roots.push(root);
  const modulePath = join(root, 'source.ts');
  await writeFile(modulePath, module, 'utf8');
  const directory = join(root, 'events');
  await writeEventFiles(
    [{ sourceInstanceId: 'source-1', module: modulePath, config: {}, ...source }],
    directory
  );
  return directory;
}

/** A source that answers every delivery with `result`. */
const fixture = async (result: unknown): Promise<{ directory: string }> => ({
  directory: await sourceFiles(
    'export default ({ config }) => ({ receive: async () => config });\n',
    { config: result }
  ),
});

const delivery = () => ({ body: '', headers: {}, receivedAt: new Date().toISOString() });

/** Every message in an error's cause chain: the wrapper names the stage, the cause the rule. */
async function refusalText(promise: Promise<unknown>): Promise<string> {
  const error: unknown = await promise.then(
    () => undefined,
    (thrown: unknown) => thrown
  );
  let text = '';
  for (let current: unknown = error; current instanceof Error; current = current.cause)
    text += `${current.message}\n`;
  return text;
}

describe('webhook source plugin host', () => {
  test('loads an operator module outside the repository and persists before acknowledging', async () => {
    const { directory } = await fixture({ status: 'received', acceptance: acceptance() });
    let release: (() => void) | undefined;
    const persisted = new Promise<void>(resolve => (release = resolve));
    const acceptReceipt = mock(async () => {
      await persisted;
      return { receiptId: acceptance().receipt.id, replay: false };
    });
    const host = await loadTestSourceHost(directory, deps({ acceptReceipt }));

    const result = host.receive('source-1', {
      body: 'raw',
      headers: { authorization: 'secret' },
      receivedAt: new Date().toISOString(),
    });
    let acknowledged = false;
    void result.then(() => (acknowledged = true));
    await Promise.resolve();
    expect(acknowledged).toBe(false);
    release?.();
    expect(await result).toBe('accepted');
    expect(acceptReceipt).toHaveBeenCalledTimes(1);
  });

  test('an archon: module loads the bundled plugin of that name, and an unknown one is refused', async () => {
    const bundled = {
      'archon:fake': async () => ({
        default: ({ config }: { config: unknown }) => ({ receive: async () => config }),
      }),
    };
    const load = async (module: string) =>
      loadTestSourceHost(await sourceFiles('', { module }), deps(), { bundled });
    expect((await load('archon:fake')).hasSource('source-1')).toBe(true);
    await expect(load('archon:missing')).rejects.toThrow('archon:missing');
  });

  // Refused, not dropped: a handler that tries to pick a config or models is a mistake worth
  // naming, and either half alone is enough to make it.
  test.each([
    ['the run config layer', { config: { path: '/srv/archon/one-off.yaml' } }],
    ['the models', { models: { tiers: { large: 'codex/gpt-6.1-sol' } } }],
  ])('a source plugin cannot choose %s of the start it hands over', async (_half, overrides) => {
    const overridden = acceptance();
    Object.assign(overridden.bindings[0], { startOverrides: overrides });
    const { directory } = await fixture({ status: 'received', acceptance: overridden });
    const acceptReceipt = mock(async () => ({ receiptId: 'unused', replay: false }));
    const host = await loadTestSourceHost(directory, deps({ acceptReceipt }));
    expect(await refusalText(host.receive('source-1', delivery()))).toContain(
      'cannot choose a run config or models'
    );
    expect(acceptReceipt).not.toHaveBeenCalled();
  });

  test('does not persist unauthenticated or unknown-user receipts', async () => {
    const unauthenticated = await fixture({ status: 'rejected', reason: 'unauthenticated' });
    const acceptReceipt = mock(async () => ({ receiptId: 'unused', replay: false }));
    const first = await loadTestSourceHost(
      unauthenticated.directory,
      deps({ acceptReceipt, isKnownUser: mock(async () => false) })
    );
    expect(await first.receive('source-1', delivery())).toBe('unauthenticated');

    const unknownUser = await fixture({ status: 'received', acceptance: acceptance() });
    const second = await loadTestSourceHost(
      unknownUser.directory,
      deps({ acceptReceipt, isKnownUser: mock(async () => false) })
    );
    await expect(second.receive('source-1', delivery())).rejects.toThrow('unknown run-as user');
    expect(acceptReceipt).not.toHaveBeenCalled();
  });

  const duplicateBinding = acceptance();
  duplicateBinding.evaluatedBindings = [
    { bindingId: 'binding-1', bindingRevision: null, status: 'rejected', reason: 'not selected' },
  ];
  test.each([
    ['an acceptance for another source', acceptance('source-2'), 'another source'],
    ['a matched receipt with no binding', { ...acceptance(), bindings: [] }, 'failed to normalize'],
    [
      'an unmatched receipt with a binding',
      { ...acceptance(), outcome: 'unmatched' },
      'failed to normalize',
    ],
    ['a duplicate binding identity', duplicateBinding, 'failed to normalize'],
  ])('refuses %s before persistence', async (_case, invalid, token) => {
    const { directory } = await fixture({ status: 'received', acceptance: invalid });
    const acceptReceipt = mock(async () => ({ receiptId: 'unused', replay: false }));
    const host = await loadTestSourceHost(directory, deps({ acceptReceipt }));
    await expect(host.receive('source-1', delivery())).rejects.toThrow(token);
    expect(acceptReceipt).not.toHaveBeenCalled();
  });

  test('returns malformed only after the durable receipt is accepted', async () => {
    const malformed: SourceReceiptAcceptance = {
      ...acceptance(),
      outcome: 'malformed',
      bindings: [],
    };
    const { directory } = await fixture({ status: 'received', acceptance: malformed });
    const acceptReceipt = mock(async () => ({ receiptId: malformed.receipt.id, replay: false }));
    const host = await loadTestSourceHost(directory, deps({ acceptReceipt }));
    expect(await host.receive('source-1', delivery())).toBe('malformed');
    expect(acceptReceipt).toHaveBeenCalledTimes(1);
  });

  test('acknowledges a recorded delivery even after its run-as user is removed', async () => {
    const { directory } = await fixture({ status: 'received', acceptance: acceptance() });
    const acceptReceipt = mock(async () => ({ receiptId: 'first', replay: true }));
    const isKnownUser = mock(async () => false);
    const host = await loadTestSourceHost(
      directory,
      deps({
        acceptReceipt,
        isKnownUser,
        hasDeliveryReceipt: async (sourceInstanceId, deliveryId) =>
          sourceInstanceId === 'source-1' && deliveryId === 'delivery-1',
      })
    );
    expect(await host.receive('source-1', delivery())).toBe('accepted');
    // The store, not the lookup, still decides replay versus conflict.
    expect(acceptReceipt).toHaveBeenCalledTimes(1);
    expect(isKnownUser).not.toHaveBeenCalled();
  });

  const change = {
    kind: 'commit' as const,
    repo: { host: 'github.com', path: 'owner/repo' },
    revision: 'c0ffee',
  };

  test('a delivery rings for what it says changed, also when it is a replay, once it is recorded', async () => {
    const { directory } = await fixture({
      status: 'received',
      acceptance: acceptance(),
      changes: [change],
    });
    const steps: unknown[] = [];
    let replay = false;
    const host = await loadTestSourceHost(
      directory,
      deps({
        acceptReceipt: async () => {
          steps.push('recorded');
          return { receiptId: 'first', replay };
        },
        bells: { ring: async (...rung) => void steps.push(rung), recent: async () => [] },
      })
    );
    await host.receive('source-1', delivery());
    replay = true;
    await host.receive('source-1', delivery());
    const rung = ['source-1', [change]];
    expect(steps).toEqual(['recorded', rung, 'recorded', rung]);
  });

  test('a delivery whose bell cannot be rung is not acknowledged', async () => {
    const { directory } = await fixture({
      status: 'received',
      acceptance: acceptance(),
      changes: [change],
    });
    const ring = async (): Promise<never> => {
      throw new Error('the store is away');
    };
    const host = await loadTestSourceHost(
      directory,
      deps({ bells: { ring, recent: async () => [] } })
    );
    await expect(host.receive('source-1', delivery())).rejects.toThrow('the store is away');
  });

  test('a delivery that may only ring records and starts nothing, and no refusal tells of a source', async () => {
    const reply = `export default ({ config }) => ({
      receive: async ({ headers }) =>
        headers.signed ? config.result : { status: 'rejected', reason: 'unauthenticated' },
      observe: async () => ({}),
      ...(config.rings && { bells: { remoteAliases: {} } }),
    });\n`;
    const acceptReceipt = mock(async () => ({ receiptId: 'unused', replay: false }));
    const rung: unknown[] = [];
    const load = async (rings: boolean) =>
      loadTestSourceHost(
        await sourceFiles(reply, {
          observe: { everySeconds: 180 },
          // A matched start, which `receive` would admit.
          config: {
            rings,
            result: { status: 'received', acceptance: acceptance(), changes: [change] },
          },
        }),
        deps({
          acceptReceipt,
          bells: { ring: async (...bell) => void rung.push(bell), recent: async () => [] },
        })
      );
    const signed = { ...delivery(), headers: { signed: 'yes' } };
    const host = await load(true);
    expect(await host.ring('source-1', signed)).toBe('rung');
    expect(rung).toEqual([['source-1', [change]]]);

    expect(await host.ring('source-1', delivery())).toBe('refused');
    expect(await host.ring('unknown', signed)).toBe('refused');
    expect(await (await load(false)).ring('source-1', signed)).toBe('refused');
    expect(rung).toHaveLength(1);
    expect(acceptReceipt).not.toHaveBeenCalled();
  });

  test('a source whose deliveries only ring is refused without observe, naming the fix', async () => {
    const load = async (observe?: { everySeconds: number }) =>
      loadTestSourceHost(
        await sourceFiles(
          'export default () => ({ receive: async () => ({}), observe: async () => ({}), bells: { remoteAliases: {} } });\n',
          { ...(observe && { observe }) }
        ),
        deps()
      );
    await expect(load()).rejects.toThrow('archon event source set source-1 --every 180');
    expect((await load({ everySeconds: 180 })).observing).toMatchObject([
      { bells: { remoteAliases: {} } },
    ]);
  });

  test('maps only typed delivery conflicts', async () => {
    const { directory } = await fixture({ status: 'received', acceptance: acceptance() });
    const host = await loadTestSourceHost(
      directory,
      deps({
        acceptReceipt: async () => {
          throw new SourceReceiptDigestConflictError('conflict');
        },
      })
    );
    expect(await host.receive('source-1', delivery())).toBe('conflict');
  });

  test('does not acknowledge a receipt whose durable acceptance fails', async () => {
    const { directory } = await fixture({ status: 'received', acceptance: acceptance() });
    const cause = new Error('Delivery identity was reused with different verified content');
    const host = await loadTestSourceHost(
      directory,
      deps({
        acceptReceipt: async () => {
          throw cause;
        },
      })
    );
    await expect(host.receive('source-1', delivery())).rejects.toMatchObject({
      message: expect.stringContaining('persistence failed'),
      cause,
    });
  });
});

const REVISION = 'a'.repeat(40);
const REMOTE = 'https://user:synthetic-secret@github.com/owner/repo.git';
const UPSTREAM = 'https://github.com/upstream/repo';

/**
 * A source that observes: it reads the checks at `revision` (by default the first wait's
 * `about`) and returns `acceptances`, each with a fresh receipt id as a plugin would.
 */
async function observingFixture(
  plugin: {
    acceptances: unknown[];
    labelAcceptances?: unknown[];
    revision?: string;
    prNumber?: number;
    prChecks?: boolean;
    /** Read this branch's head instead of a commit or pull request. */
    branch?: string;
    sinceCommit?: string;
    /** Read at this URL instead of the wait's registered remote, without asking the engine. */
    remote?: string;
    /** Ask the engine where to read for a binding that pins this repository. */
    pinned?: { repo: { host: string; path: string }; cwd: string };
    failed?: unknown[];
    failOnce?: boolean;
    catchReads?: boolean;
    reads?: number;
    /** Declare the wake `host`/`checks` as one whose waits are still read past the deadline. */
    readPastDeadline?: boolean;
  },
  observe = { everySeconds: 60 }
) {
  return sourceFiles(
    `export default ({ config }) => {
  let failedOnce = false;
  return {
  receive: async () => ({ status: 'rejected', reason: 'unauthenticated' }),
  bindings: [{
    bindingId: 'binding-1', event: 'checks', workflow: 'host', cwd: '/tmp/repo', delivered: false,
    reads: [{ kind: 'wait' }],
    wake: { workflow: 'host', wait: 'checks', ...(config.readPastDeadline && { readPastDeadline: true }) },
  }],
  observe: async ({ waits, forge, pinnedRead }) => {
    const once = async () => {
      const asked = config.pinned && (await pinnedRead({ wait: waits[0], ...config.pinned }));
      if (asked && asked.kind !== 'read') throw new Error(asked.reason ?? asked.kind);
      const remote = config.remote ?? asked?.remote ?? waits[0].remote;
      const pr = { remote, number: config.prNumber };
      if (config.branch) await forge.branchChecks({ remote, branch: config.branch, sinceCommit: config.sinceCommit });
      else if (config.prNumber && config.prChecks) await forge.prChecks({ ...pr, revision: config.revision ?? waits[0].about });
      else if (config.prNumber) await forge.prReviews(pr);
      else await forge.commitChecks({ remote, revision: config.revision ?? waits[0].about });
    };
    const caught = [];
    if (config.catchReads) {
      for (let i = 0; i < (config.reads ?? 1); i++) {
        try { await once(); }
        catch (error) {
          caught.push({ wait: { workflowName: waits[0].workflowName, event: waits[0].event, about: waits[0].about, itemKey: waits[0].itemKey }, reason: error.message });
        }
      }
    } else await once();
    const failing = config.failOnce === true && !failedOnce;
    failedOnce = true;
    return {
      acceptances: config.acceptances.map(a => ({ ...a, receipt: { ...a.receipt, id: crypto.randomUUID() } })),
      labelAcceptances: (config.labelAcceptances ?? []).map(l => ({
        ...l,
        acceptance: { ...l.acceptance, receipt: { ...l.acceptance.receipt, id: crypto.randomUUID() } },
      })),
      unserved: [],
      failed: [...(failing || config.failOnce !== true ? (config.failed ?? []) : []), ...caught],
    };
  },
};
};\n`,
    { config: plugin, observe }
  );
}

function waitStore(
  waits: Partial<StoredItemWait>[],
  itemKey = 'pr-7',
  checkout = '/nonexistent/checkout'
): ItemWaitObserverStore {
  return {
    listOpenItemWaits: async () =>
      waits.map(wait => ({
        id: 'wait-1',
        itemId: 'item-1',
        runId: 'run-1',
        workflowName: 'host',
        position: 0,
        event: 'checks',
        about: REVISION,
        subject: null,
        sinceCommit: null,
        cannotEndReason: null,
        openedAt: '2026-01-01T00:00:00.000Z',
        deadlineAt: new Date(Date.now() + 86_400_000).toISOString(),
        closed: null,
        ...wait,
      })),
    recordItemWaitReason: async () => undefined,
    getItem: (async () => ({ key: itemKey })) as never,
    getWorkflowRun: (async () => ({ codebase_id: 'codebase-1' })) as never,
    getCodebase: (async () => ({ repository_url: REMOTE, default_cwd: checkout })) as never,
  };
}

function forgeReader() {
  const reads: (
    | { remote: string; revision: string }
    | { remote: string; branch: string; sinceCommit?: string }
    | { remote: string; number: number }
  )[] = [];
  return {
    reads,
    commitChecks: async (input: { remote: string; revision: string }) => {
      reads.push(input);
      return {} as never;
    },
    branchChecks: async (input: { remote: string; branch: string }) => {
      reads.push(input);
      return {} as never;
    },
    prReviews: async (input: { remote: string; number: number }) => {
      reads.push(input);
      return {} as never;
    },
    prChecks: async (input: { remote: string; number: number }) => {
      reads.push(input);
      return {} as never;
    },
    issuesWithLabel: async (): Promise<never> => {
      throw new Error('no label read expected');
    },
    labelAdded: async (): Promise<never> => {
      throw new Error('no label read expected');
    },
    issuesOpened: async (): Promise<never> => {
      throw new Error('no opened-issue read expected');
    },
  };
}

describe("an observing source cannot choose a start's config or models", () => {
  const observer = async (plugin: { acceptances: unknown[]; labelAcceptances?: unknown[] }) => {
    const directory = await observingFixture(plugin);
    const acceptReceipt = mock(async () => ({ receiptId: 'unused', replay: false }));
    const sources = await loadTestSourceHost(directory, deps({ acceptReceipt }));
    return {
      acceptReceipt,
      // A thrown observation is a report line, not a rejection: the pass keeps going.
      pass: async (): Promise<string> => {
        const observer = createItemWaitObserver({
          record: unrecorded,
          sources,
          store: waitStore([{}]),
          forge: forgeReader(),
        });
        const lines = await observer.pass(new Date());
        return lines.map(line => line.error ?? '').join('\n');
      },
    };
  };

  test('an acceptance in `acceptances` is refused, naming that field', async () => {
    const overridden = acceptance();
    Object.assign(overridden.bindings[0], {
      startOverrides: { config: { path: '/srv/archon/one-off.yaml' } },
    });
    const { acceptReceipt, pass } = await observer({ acceptances: [overridden] });
    const text = await pass();
    expect(text).toContain('cannot choose a run config or models');
    expect(text).toContain('acceptances');
    expect(acceptReceipt).not.toHaveBeenCalled();
  });

  test('an acceptance inside `labelAcceptances` is refused, naming that field', async () => {
    const overridden = acceptance();
    Object.assign(overridden.bindings[0], {
      startOverrides: { models: { tiers: { large: 'codex/gpt-6.1-sol' } } },
    });
    const { acceptReceipt, pass } = await observer({
      acceptances: [],
      labelAcceptances: [{ bindingId: 'binding-1', label: 'ready', acceptance: overridden }],
    });
    const text = await pass();
    expect(text).toContain('cannot choose a run config or models');
    expect(text).toContain('labelAcceptances');
    expect(acceptReceipt).not.toHaveBeenCalled();
  });
});

describe('observing open item waits', () => {
  test('with no open waits, no source is called and nothing reads the forge', async () => {
    const directory = await observingFixture({ acceptances: [acceptance()] });
    const acceptReceipt = mock(async () => ({ receiptId: 'unused', replay: false }));
    const sources = await loadTestSourceHost(directory, deps({ acceptReceipt }));
    const forge = forgeReader();
    const observer = createItemWaitObserver({
      record: unrecorded,
      sources,
      store: waitStore([]),
      forge,
    });
    expect(observer.observing).toMatchObject([
      { sourceInstanceId: 'source-1', everySeconds: 60, labels: [], openedIssues: [] },
    ]);
    expect(await observer.pass(new Date())).toEqual([]);
    expect(forge.reads).toEqual([]);
    expect(acceptReceipt).not.toHaveBeenCalled();
  });

  test("a wait of a project whose stored path is not absolute is left out, and another project's is still observed", async () => {
    const directory = await observingFixture({ acceptances: [] });
    const sources = await loadTestSourceHost(directory, deps());
    const store = waitStore([
      { id: 'wait-1', runId: 'broken' },
      { id: 'wait-2', runId: 'healthy' },
    ]);
    const observer = createItemWaitObserver({
      record: unrecorded,
      sources,
      store: {
        ...store,
        getWorkflowRun: (async (id: string) => ({ codebase_id: id })) as never,
        getCodebase: async id => {
          if (id === 'broken') throw new InvalidCodebaseDefaultCwdError(id, 'code/broken');
          return store.getCodebase(id);
        },
      },
      forge: forgeReader(),
    });
    expect(await observer.pass(new Date())).toMatchObject([{ source: 'source-1', waits: 1 }]);
  });

  test('the forge is asked only about a commit an open wait names', async () => {
    const directory = await observingFixture({
      acceptances: [acceptance()],
      revision: 'b'.repeat(40),
    });
    const acceptReceipt = mock(async () => ({ receiptId: 'unused', replay: false }));
    const sources = await loadTestSourceHost(directory, deps({ acceptReceipt }));
    const forge = forgeReader();
    const observer = createItemWaitObserver({
      record: unrecorded,
      sources,
      store: waitStore([{}]),
      forge,
    });
    const [report] = await observer.pass(new Date());
    expect(report).toMatchObject({ source: 'source-1', waits: 1, reads: 0, receipts: [] });
    expect(report?.error).toContain('No open wait names commit');
    expect(report?.error).not.toContain('synthetic-secret');
    expect(forge.reads).toEqual([]);
    expect(acceptReceipt).not.toHaveBeenCalled();
  });

  test.each([false, true])(
    'a pull request is read only when an open wait is on the item it names (checks: %p)',
    async prChecks => {
      const observeNumber = async (prNumber: number, itemKey?: string, revision?: string) => {
        const directory = await observingFixture({
          acceptances: [],
          prNumber,
          prChecks,
          revision,
        });
        const sources = await loadTestSourceHost(directory, deps());
        const forge = forgeReader();
        const observer = createItemWaitObserver({
          record: unrecorded,
          sources,
          store: waitStore([{}], itemKey),
          forge,
        });
        const [report] = await observer.pass(new Date());
        return { report, reads: forge.reads };
      };
      // The wait is on item pr-7. Checks are read at the commit the wait names.
      const read = prChecks
        ? { remote: REMOTE, number: 7, revision: REVISION }
        : { remote: REMOTE, number: 7 };
      expect(await observeNumber(7)).toMatchObject({ report: { reads: 1 }, reads: [read] });
      const refused = await observeNumber(8);
      expect(refused.reads).toEqual([]);
      expect(refused.report?.error).toContain('No open wait is on pull request 8');
      expect(refused.report?.error).not.toContain('synthetic-secret');
      // A mapping whose prefix ends in a digit (`pr2` and 7 make `pr27`) still names 7.
      expect((await observeNumber(7, 'pr27')).reads).toEqual([read]);
      if (!prChecks) return;
      // A pull request's checks at a commit no open wait names are refused too.
      const otherCommit = await observeNumber(7, undefined, 'b'.repeat(40));
      expect(otherCommit.reads).toEqual([]);
      expect(otherCommit.report?.error).toContain('No open wait names commit');
      expect(otherCommit.report?.error).not.toContain('synthetic-secret');
    }
  );

  test("a branch's head is read only when an open wait is about that branch", async () => {
    const observeBranch = async (
      branch: string,
      about: StoredItemWait['about'],
      since: { asked?: string; waited?: string } = {}
    ) => {
      const directory = await observingFixture({
        acceptances: [],
        branch,
        sinceCommit: since.asked,
      });
      const sources = await loadTestSourceHost(directory, deps());
      const forge = forgeReader();
      const observer = createItemWaitObserver({
        record: unrecorded,
        sources,
        store: waitStore([{ about, sinceCommit: since.waited ?? null }]),
        forge,
      });
      const [report] = await observer.pass(new Date());
      return { report, reads: forge.reads };
    };
    expect(await observeBranch('dev', { branch: 'dev' })).toMatchObject({
      report: { reads: 1 },
      reads: [{ remote: REMOTE, branch: 'dev' }],
    });
    const other = await observeBranch('main', { branch: 'dev' });
    expect(other.reads).toEqual([]);
    expect(other.report?.error).toContain("No open wait is about branch 'main'");
    // A wait whose text is `dev` is about that value, not the branch.
    expect((await observeBranch('dev', 'dev')).reads).toEqual([]);
    // A read may count only from the commit the wait on that branch counts from.
    const dev = { branch: 'dev' };
    expect((await observeBranch('dev', dev, { asked: REVISION, waited: REVISION })).reads).toEqual([
      { remote: REMOTE, branch: 'dev', sinceCommit: REVISION },
    ]);
    const unnamed = await observeBranch('dev', dev, { asked: REVISION });
    expect(unnamed.reads).toEqual([]);
    expect(unnamed.report?.error).toContain(`is about branch 'dev' since '${REVISION}'`);
  });

  test("a pull request is read in a repository the wait's checkout has a remote at, and no other", async () => {
    // A fork clone: registered from the fork (REMOTE's spelling aside), with an upstream remote.
    const checkout = await mkdtemp(join(tmpdir(), 'archon-observe-checkout-'));
    roots.push(checkout);
    execFileSync('git', ['init', '-q', checkout]);
    execFileSync('git', ['-C', checkout, 'remote', 'add', 'origin', REMOTE]);
    execFileSync('git', ['-C', checkout, 'remote', 'add', 'upstream', UPSTREAM]);
    const observeWith = async (
      read: Pick<Parameters<typeof observingFixture>[0], 'remote' | 'pinned'>,
      cwd = checkout
    ) => {
      const directory = await observingFixture({
        acceptances: [],
        prNumber: 7,
        prChecks: true,
        ...read,
      });
      const sources = await loadTestSourceHost(directory, deps());
      const forge = forgeReader();
      const store = waitStore([{}], 'pr-7', cwd);
      const observer = createItemWaitObserver({ record: unrecorded, sources, store, forge });
      const [report] = await observer.pass(new Date());
      return { report, reads: forge.reads };
    };
    const pinned = (path: string, cwd = checkout) => ({
      pinned: { repo: { host: 'github.com', path }, cwd },
    });
    expect(await observeWith(pinned('upstream/repo'))).toMatchObject({
      report: { reads: 1 },
      reads: [{ remote: UPSTREAM, number: 7, revision: REVISION }],
    });
    const elsewhere = await observeWith(pinned('someone/else'));
    expect(elsewhere.reads).toEqual([]);
    expect(elsewhere.report?.error).toContain('points at github.com/someone/else');
    // A plugin that reads elsewhere without that answer is refused.
    const unasked = await observeWith({ remote: 'https://github.com/someone/else' });
    expect(unasked.reads).toEqual([]);
    expect(unasked.report?.error).toContain(
      "No open wait is on pull request 7 of 'https://github.com/someone/else'"
    );
    // A checkout whose remotes cannot be read refuses the read and says why.
    const missing = join(checkout, 'missing');
    const unreadable = await observeWith(pinned('upstream/repo', missing), missing);
    expect(unreadable.reads).toEqual([]);
    expect(unreadable.report?.error).toContain(`the remotes of '${missing}' cannot be read`);
  });

  test('a read the source could not make fails the pass, and what it did read is still admitted', async () => {
    const directory = await observingFixture({
      acceptances: [acceptance()],
      failed: [
        {
          wait: { workflowName: 'host', event: 'checks', about: 'c'.repeat(40), itemKey: 'pr-8' },
          reason: 'commit not found',
        },
      ],
    });
    const sources = await loadTestSourceHost(
      directory,
      deps({ acceptReceipt: async input => ({ receiptId: input.receipt.id, replay: false }) })
    );
    const observer = createItemWaitObserver({
      record: unrecorded,
      sources,
      store: waitStore([{}]),
      forge: forgeReader(),
    });
    const [report] = await observer.pass(new Date());
    expect(report?.receipts).toHaveLength(1);
    expect(report?.error).toContain("on item 'pr-8': commit not found");
  });

  test('observes a source again only once its interval has passed', async () => {
    const directory = await observingFixture({ acceptances: [acceptance()] });
    const sources = await loadTestSourceHost(
      directory,
      deps({ acceptReceipt: async input => ({ receiptId: input.receipt.id, replay: false }) })
    );
    const forge = forgeReader();
    const observer = createItemWaitObserver({
      record: unrecorded,
      sources,
      store: waitStore([{}]),
      forge,
    });
    const start = Date.parse('2026-01-01T00:00:00.000Z');
    expect(await observer.pass(new Date(start))).toHaveLength(1);
    expect(await observer.pass(new Date(start + 59_000))).toEqual([]);
    expect(await observer.pass(new Date(start + 60_000))).toHaveLength(1);
    expect(forge.reads).toEqual([
      { remote: REMOTE, revision: REVISION },
      { remote: REMOTE, revision: REVISION },
    ]);
  });

  test('admits an observed acceptance as a delivered one: run-as gate, replay and conflict', async () => {
    const directory = await observingFixture({ acceptances: [acceptance()] });
    const forge = forgeReader();
    const observe = async (dependencies: WebhookSourceHostDependencies) => {
      const sources = await loadTestSourceHost(directory, dependencies);
      const observer = createItemWaitObserver({
        record: unrecorded,
        sources,
        store: waitStore([{}]),
        forge,
      });
      return await observer.pass(new Date());
    };
    const acceptReceipt = mock(async () => ({ receiptId: 'first', replay: true }));
    const [unknown] = await observe(deps({ acceptReceipt, isKnownUser: async () => false }));
    expect(unknown?.error).toContain('unknown run-as user');
    expect(acceptReceipt).not.toHaveBeenCalled();

    // One acceptance refused does not hide another admitted in the same pass.
    const ghost = acceptance();
    ghost.receipt.deliveryId = 'delivery-ghost';
    ghost.bindings[0].runAsUserId = 'ghost';
    const mixedPath = await observingFixture({ acceptances: [ghost, acceptance()] });
    const mixed = await loadTestSourceHost(
      mixedPath,
      deps({
        acceptReceipt: async input => ({ receiptId: input.receipt.id, replay: false }),
        isKnownUser: async id => id !== 'ghost',
      })
    );
    const [partial] = await createItemWaitObserver({
      record: unrecorded,
      sources: mixed,
      store: waitStore([{}]),
      forge,
    }).pass(new Date());
    expect(partial?.receipts).toHaveLength(1);
    expect(partial?.error).toContain('unknown run-as user');

    // A replay is recorded already, so it is no receipt of this pass.
    const [replayed] = await observe(
      deps({ acceptReceipt, isKnownUser: async () => false, hasDeliveryReceipt: async () => true })
    );
    expect(replayed).toMatchObject({ receipts: [], conflicts: 0 });
    expect(replayed?.error).toBeUndefined();

    const [conflicting] = await observe(
      deps({
        acceptReceipt: async () => {
          throw new SourceReceiptDigestConflictError('conflict');
        },
      })
    );
    expect(conflicting).toMatchObject({ receipts: [], conflicts: 1 });
  });

  test('a host that receives no webhooks runs only the sources that observe, and names any that does not load', async () => {
    const directory = await observingFixture({ acceptances: [] });
    const [module = ''] = (await readEventFiles(directory)).sources.map(
      ({ entry }) => entry?.module
    );
    const add = (sourceInstanceId: string, named: string) =>
      writeEventFiles([{ sourceInstanceId, module: named, config: {} }], directory);
    await add('webhook-only', module);
    const { events, observing, hasSource } = await loadTestSourceHost(directory, deps(), {
      host: 'wake',
    });
    expect(observing.map(source => source.sourceInstanceId)).toEqual(['source-1']);
    expect(hasSource('webhook-only')).toBe(false);

    await add('missing', '/missing/source.ts');
    const { sources, faults } = await events.refresh();
    expect(sources.map(source => source.sourceInstanceId)).toEqual(['source-1']);
    expect(faults).toMatchObject([{ reason: expect.stringContaining('/missing/source.ts') }]);
  });

  test('a source without observe is never observed, and one whose plugin cannot is refused', async () => {
    const { directory } = await fixture({ status: 'rejected', reason: 'unauthenticated' });
    const sources = await loadTestSourceHost(directory, deps());
    const observer = createItemWaitObserver({
      record: unrecorded,
      sources,
      store: waitStore([{}]),
      forge: forgeReader(),
    });
    expect(observer.observing).toEqual([]);
    expect(await observer.pass(new Date())).toEqual([]);

    const observing = sourceFiles('export default () => ({ receive: async () => ({}) });\n', {
      observe: { everySeconds: 60 },
    });
    await expect(loadTestSourceHost(await observing, deps())).rejects.toThrow(
      'observe: its plugin cannot observe'
    );
  });
});

const LABEL_REPO = { host: 'github.com', path: 'owner/repo' };
const LABEL_READ = { bindingId: 'binding-1', repo: LABEL_REPO, label: 'factory' };

/**
 * A source with one declared label read. Each pass lists the label, reads when it was added
 * to each listed item, as the kind it was listed as (or to `asks`), and returns one
 * acceptance per item: unmatched while the read is seeding, matched otherwise. `listLabel` lists another label than declared.
 */
async function labelFixture(
  plugin: {
    listLabel?: string;
    asks?: { kind: 'issue' | 'pr'; number: number }[];
    reads?: unknown[];
  } = {}
) {
  return sourceFiles(
    `export default ({ config }) => ({
  receive: async () => ({ status: 'rejected', reason: 'unauthenticated' }),
  bindings: [
    ...(config.reads ?? [config.read]).map(({ bindingId, ...read }) => ({
      bindingId, event: 'label', workflow: 'work', cwd: '/tmp/repo', delivered: true,
      reads: [{ kind: 'label', ...read }],
    })),
    {
      bindingId: 'pr-binding', event: 'label', workflow: 'work', cwd: '/tmp/repo', delivered: true,
      reads: [], unserved: 'issues only',
    },
  ],
  observe: async ({ labels, forge }) => {
    const acceptances = [];
    const labelFailures = [];
    for (const read of labels) {
      let listed;
      try {
        listed = await forge.issuesWithLabel({ repo: read.repo, label: config.listLabel ?? read.label });
      } catch (error) {
        labelFailures.push({ bindingId: read.bindingId, label: read.label, reason: error.message });
        continue;
      }
      const asks = config.asks ?? listed.items.map(item => ({ kind: item.kind, number: item.ref.number }));
      for (const { kind, number } of asks) {
        let added;
        try {
          added = await forge.labelAdded({ repo: read.repo, kind, number, label: read.label });
        } catch (error) {
          labelFailures.push({ bindingId: read.bindingId, label: read.label, number, reason: error.message });
          continue;
        }
        if (added.added === null) {
          labelFailures.push({ bindingId: read.bindingId, label: read.label, number, reason: 'no add' });
          continue;
        }
        const deliveryId = 'observe:label:' + number + ':' + added.added.id + ':' + read.bindingId;
        const receipt = {
          id: crypto.randomUUID(),
          sourceInstanceId: 'source-1',
          deliveryId,
          contentDigest: deliveryId,
          receivedAt: '2026-01-01T00:00:00.000Z',
          occurredAt: null,
          sourceActor: null,
        };
        const binding = { ...config.binding, bindingId: read.bindingId };
        acceptances.push({
          bindingId: read.bindingId,
          label: read.label,
          acceptance:
            read.seenSince === null
              ? { receipt, outcome: 'unmatched', reason: 'seen', bindings: [] }
              : { receipt, outcome: 'matched', bindings: [binding] },
        });
      }
    }
    return { acceptances: [], labelAcceptances: acceptances, unserved: [], failed: [], labelFailures };
  },
});\n`,
    {
      config: { ...plugin, read: LABEL_READ, binding: acceptance().bindings[0] },
      observe: { everySeconds: 15 },
    }
  );
}

/**
 * A forge with open items carrying the label, each with its latest label-added event id, or
 * null while the forge records no add: issues, except the pull requests in `prs`. An item
 * in `updated` is listed with that `updatedAt`; any other is listed without one.
 */
function labelForge(
  issues: Map<number, string | null>,
  failing = new Set<number>(),
  updated = new Map<number, string>(),
  prs = new Set<number>()
) {
  const reads: string[] = [];
  return {
    ...forgeReader(),
    reads,
    issuesWithLabel: async ({ repo, label }: { repo: typeof LABEL_REPO; label: string }) => {
      reads.push(`list ${label}`);
      return {
        repo,
        label,
        items: [...issues.keys()].map(number => ({
          ref: { repo, number },
          kind: prs.has(number) ? ('pr' as const) : ('issue' as const),
          url: `https://github.com/owner/repo/issues/${String(number)}`,
          state: 'open' as const,
          ...(updated.has(number) ? { updatedAt: updated.get(number) } : {}),
        })),
      };
    },
    labelAdded: async ({
      repo,
      kind,
      number,
      label,
    }: {
      repo: typeof LABEL_REPO;
      kind: 'issue' | 'pr';
      number: number;
      label: string;
    }) => {
      reads.push(`added ${String(number)}`);
      if (failing.has(number)) throw new Error('events unavailable');
      return {
        subject: { kind, ref: { repo, number } },
        name: label,
        added:
          issues.get(number) === null
            ? null
            : { id: issues.get(number) ?? 'none', at: '2026-01-01T00:00:00Z', actor: null },
      };
    },
  };
}

/** Receipts kept by delivery id, replaying a recorded one as the store does. */
function receiptStore(knownUser: (id: string) => boolean = () => true) {
  const receipts = new Map<string, SourceReceiptAcceptance>();
  return {
    receipts,
    dependencies: {
      acceptReceipt: async (input: SourceReceiptAcceptance) => {
        const deliveryId = input.receipt.deliveryId ?? input.receipt.id;
        const replay = receipts.has(deliveryId);
        if (!replay) receipts.set(deliveryId, input);
        return { receiptId: deliveryId, replay };
      },
      isKnownUser: async (id: string) => knownUser(id),
      hasDeliveryReceipt: async (_source: string, deliveryId: string) => receipts.has(deliveryId),
      bells: { ring: async () => undefined, recent: async () => [] },
      getReceipt: async (id: string) => {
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
    },
  };
}

async function overdueObserver(waits: Partial<StoredItemWait>[], readPastDeadline = true) {
  const directory = await observingFixture({ acceptances: [], readPastDeadline });
  const sources = await loadTestSourceHost(directory, deps());
  const forge = forgeReader();
  const observed: ObservedItemWait[][] = [];
  const observer = createItemWaitObserver({
    record: unrecorded,
    sources: {
      ...sources,
      observe: (sourceInstanceId, passed, reader, pinnedRead) => {
        observed.push([...passed.waits]);
        return sources.observe(sourceInstanceId, passed, reader, pinnedRead);
      },
    },
    store: waitStore(waits),
    forge,
  });
  return { forge, observer, observed };
}

test('an overdue wait of a declared wake is read on every pass while it stays open', async () => {
  const { forge, observer, observed } = await overdueObserver([
    { deadlineAt: '2026-01-01T01:00:00.000Z' },
  ]);
  const deadline = Date.parse('2026-01-01T01:00:00.000Z');
  // Marked so the plugin reads it only for bindings whose event no webhook carries.
  for (const after of [0, 60_000, 120_000]) {
    const [report] = await observer.pass(new Date(deadline + after));
    // Still polled, so never reported as stopped; attention lists it as overdue.
    expect(report?.unserved).toEqual([]);
  }
  expect(observed.map(passed => passed.map(wait => wait.pastDeadline))).toEqual([
    [true],
    [true],
    [true],
  ]);
  expect(forge.reads).toHaveLength(3);
});

test('an overdue wait of a wake the source does not declare is not read, and reported at once', async () => {
  const { forge, observer, observed } = await overdueObserver(
    [{ deadlineAt: '2026-01-01T01:00:00.000Z' }],
    false
  );
  const [report] = await observer.pass(new Date('2026-01-01T02:00:00.000Z'));
  expect(observed).toEqual([]);
  expect(forge.reads).toEqual([]);
  expect(report?.unserved.map(entry => entry.reason)).toEqual([
    'deadline passed at 2026-01-01T01:00:00.000Z; polling stopped',
  ]);
});

test('active and overdue waits mixed: the overdue one is passed marked past its deadline', async () => {
  const { observer, observed } = await overdueObserver([
    { deadlineAt: '2026-01-01T01:00:00.000Z' },
    { deadlineAt: '2026-01-01T03:00:00.000Z', about: 'b'.repeat(40) },
  ]);
  const [report] = await observer.pass(new Date('2026-01-01T02:00:00.000Z'));
  expect(report?.waits).toBe(2);
  expect(observed[0]?.map(wait => wait.pastDeadline)).toEqual([undefined, true]);
});

async function backedOff(kind: string, failOnce = false) {
  const directory = await observingFixture(
    { acceptances: [acceptance()], catchReads: true },
    { everySeconds: 15 }
  );
  const sources = await loadTestSourceHost(
    directory,
    deps({ acceptReceipt: mock(async () => ({ receiptId: 'receipt-1', replay: false })) })
  );
  const forge = forgeReader();
  let calls = 0;
  const throwing = {
    ...forge,
    commitChecks: async (input: { remote: string; revision: string }) => {
      calls += 1;
      forge.reads.push(input);
      if (!failOnce || calls === 1) throw Object.assign(new Error('slow down'), { kind });
      return {
        repo: { host: 'github.com', path: 'owner/repo' },
        branch: null,
        revision: input.revision,
        units: [],
        summary: {
          state: 'none' as const,
          counts: { total: 0, green: 0, red: 0, pending: 0, gated: 0, unknown: 0 },
        },
      };
    },
  };
  const observer = createItemWaitObserver({
    record: unrecorded,
    sources,
    store: waitStore([{ deadlineAt: '2026-12-31T23:59:59.000Z' }]),
    forge: throwing,
  });
  return { forge, observer };
}

test.each(['rate_limited', 'unavailable'])(
  'a %s read pauses the source, and a later clean pass resumes',
  async kind => {
    const { forge, observer } = await backedOff(kind, true);
    const start = Date.parse('2026-06-01T00:00:00.000Z');
    const [first] = await observer.pass(new Date(start));
    expect(forge.reads).toHaveLength(1);
    expect(first?.receipts).toEqual(['receipt-1']);
    expect(first?.error).toContain('slow down');

    await observer.pass(new Date(start + 15_000));
    expect(forge.reads).toHaveLength(1);

    await observer.pass(new Date(start + 60_000));
    expect(forge.reads).toHaveLength(2);

    await observer.pass(new Date(start + 75_000));
    expect(forge.reads).toHaveLength(3);
  }
);

test('repeated temporary failures wait longer, once per pass', async () => {
  const { forge, observer } = await backedOff('rate_limited');
  const start = Date.parse('2026-06-01T00:00:00.000Z');
  await observer.pass(new Date(start));
  await observer.pass(new Date(start + 15_000));
  expect(forge.reads).toHaveLength(1);
  await observer.pass(new Date(start + 60_000));
  await observer.pass(new Date(start + 120_000));
  expect(forge.reads).toHaveLength(2);
  await observer.pass(new Date(start + 180_000));
  expect(forge.reads).toHaveLength(3);
});

test('a temporary failure stops later forge reads in the same pass', async () => {
  const directory = await observingFixture(
    { acceptances: [], catchReads: true, reads: 2 },
    { everySeconds: 15 }
  );
  const sources = await loadTestSourceHost(directory, deps());
  let calls = 0;
  const forge = {
    ...forgeReader(),
    commitChecks: async () => {
      calls += 1;
      throw Object.assign(new Error('slow down'), { kind: 'rate_limited' });
    },
  };
  const observer = createItemWaitObserver({
    record: unrecorded,
    sources,
    store: waitStore([{ deadlineAt: '2026-12-31T23:59:59.000Z' }]),
    forge,
  });
  await observer.pass(new Date('2026-06-01T00:00:00.000Z'));
  expect(calls).toBe(1);
});

test.each(['not_found', 'unspecified'] as const)(
  'a %s failure does not pause the source',
  async label => {
    const kind = label === 'unspecified' ? undefined : label;
    const directory = await observingFixture(
      { acceptances: [acceptance()], catchReads: true },
      { everySeconds: 15 }
    );
    const sources = await loadTestSourceHost(
      directory,
      deps({ acceptReceipt: mock(async () => ({ receiptId: 'receipt-1', replay: false })) })
    );
    const forge = forgeReader();
    const throwing = {
      ...forge,
      commitChecks: async (input: { remote: string; revision: string }) => {
        forge.reads.push(input);
        const error = new Error('missing');
        if (kind !== undefined) Object.assign(error, { kind });
        throw error;
      },
    };
    const observer = createItemWaitObserver({
      record: unrecorded,
      sources,
      store: waitStore([{ deadlineAt: '2026-12-31T23:59:59.000Z' }]),
      forge: throwing,
    });
    const start = Date.parse('2026-06-01T00:00:00.000Z');
    await observer.pass(new Date(start));
    await observer.pass(new Date(start + 15_000));
    expect(forge.reads).toHaveLength(2);
  }
);

test('an admission error does not pause the source', async () => {
  const directory = await observingFixture({ acceptances: [acceptance()] }, { everySeconds: 15 });
  const sources = await loadTestSourceHost(
    directory,
    deps({
      acceptReceipt: async () => {
        throw new Error('store down');
      },
    })
  );
  const forge = forgeReader();
  const observer = createItemWaitObserver({
    record: unrecorded,
    sources,
    store: waitStore([{ deadlineAt: '2026-12-31T23:59:59.000Z' }]),
    forge,
  });
  const start = Date.parse('2026-06-01T00:00:00.000Z');
  const [first] = await observer.pass(new Date(start));
  expect(first?.error).toContain('store down');
  await observer.pass(new Date(start + 15_000));
  expect(forge.reads).toHaveLength(2);
});

describe('observing label bindings', () => {
  const MARKER = 'observe:label-seen:binding-1:github.com/owner/repo:factory';

  test('a label already on an issue starts nothing; a later add starts once, and a re-add again', async () => {
    const directory = await labelFixture();
    const store = receiptStore();
    const sources = await loadTestSourceHost(directory, store.dependencies);
    const issues = new Map([[5, 'event-1']]);
    const forge = labelForge(issues);
    const observer = createItemWaitObserver({
      record: unrecorded,
      sources,
      store: waitStore([]),
      forge,
    });
    const matched = () =>
      [...store.receipts.values()].filter(receipt => receipt.outcome === 'matched').length;
    let now = Date.parse('2026-01-01T00:00:00.000Z');
    const pass = async () => {
      const reports = await observer.pass(new Date(now));
      now += 15_000;
      return reports;
    };

    // No wait is open, yet the declared read is observed, and first seen.
    const [first] = await pass();
    expect(first).toMatchObject({
      waits: 0,
      labels: 1,
      reads: 2,
      unservedBindings: [{ bindingId: 'pr-binding', reason: 'issues only' }],
    });
    expect(first?.error).toBeUndefined();
    expect(store.receipts.has(MARKER)).toBe(true);
    expect(matched()).toBe(0);

    // A second issue labelled after the first pass starts.
    issues.set(6, 'event-2');
    const [second] = await pass();
    expect(second?.receipts).toEqual(['observe:label:6:event-2:binding-1']);
    expect(matched()).toBe(1);

    // The same label state is a replay, which the report names apart from new receipts.
    expect((await pass())[0]).toMatchObject({
      receipts: [],
      replayed: ['observe:label:5:event-1:binding-1', 'observe:label:6:event-2:binding-1'],
    });

    // Removed and added again: the forge's new event is a new delivery.
    issues.set(6, 'event-3');
    expect((await pass())[0]?.receipts).toEqual(['observe:label:6:event-3:binding-1']);
    expect(matched()).toBe(2);
  });

  test('the forge lists only a declared label, and reads only items that list returned, by kind', async () => {
    const observeWith = async (plugin: Parameters<typeof labelFixture>[0]) => {
      const sources = await loadTestSourceHost(
        await labelFixture(plugin),
        receiptStore().dependencies
      );
      const listed = new Map([
        [5, 'event-1'],
        [7, 'event-2'],
      ]);
      const forge = labelForge(listed, new Set(), new Map(), new Set([7]));
      const observer = createItemWaitObserver({
        record: unrecorded,
        sources,
        store: waitStore([]),
        forge,
      });
      const [report] = await observer.pass(new Date());
      return { report, reads: forge.reads };
    };
    const undeclared = await observeWith({ listLabel: 'other' });
    expect(undeclared.reads).toEqual([]);
    expect(undeclared.report?.error).toContain("label 'other'");

    // Issue 5 and pull request 7 are listed; a number not listed, or asked as the other
    // kind, is refused.
    const listed = await observeWith({});
    expect(listed.reads).toEqual(['list factory', 'added 5', 'added 7']);
    expect(listed.report?.error).toBeUndefined();
    const unlisted = await observeWith({
      asks: [
        { kind: 'issue', number: 5 },
        { kind: 'pr', number: 7 },
        { kind: 'issue', number: 9 },
        { kind: 'pr', number: 5 },
        { kind: 'issue', number: 7 },
      ],
    });
    expect(unlisted.reads).toEqual(['list factory', 'added 5', 'added 7']);
    for (const refused of ['Issue 9 of', 'Pull request 5 of', 'Issue 7 of'])
      expect(unlisted.report?.error).toContain(refused);
  });

  test('one read whose acceptance cannot be admitted does not hold back another read', async () => {
    let userKnown = true;
    const store = receiptStore(() => userKnown);
    const issues = new Map([[5, 'event-1']]);
    const observe = async (reads: unknown[]) => {
      const sources = await loadTestSourceHost(await labelFixture({ reads }), store.dependencies);
      return await createItemWaitObserver({
        record: unrecorded,
        sources,
        store: waitStore([]),
        forge: labelForge(issues),
      }).pass(new Date());
    };
    // binding-1 is seen first; then its run-as user is removed and binding-2 is added.
    await observe([LABEL_READ]);
    expect(store.receipts.has(MARKER)).toBe(true);
    userKnown = false;
    issues.set(5, 'event-2');
    const otherRead = { bindingId: 'binding-2', repo: LABEL_REPO, label: 'urgent' };
    const [report] = await observe([LABEL_READ, otherRead]);
    // binding-1's new start cannot be admitted, yet binding-2 is still seen.
    expect(report?.error).toContain('unknown run-as user');
    expect(store.receipts.has('observe:label-seen:binding-2:github.com/owner/repo:urgent')).toBe(
      true
    );
  });

  test('a pass reads only the issues whose updatedAt changed since the last pass', async () => {
    const store = receiptStore();
    const sources = await loadTestSourceHost(await labelFixture(), store.dependencies);
    const issues = new Map([
      [5, 'event-1'],
      [6, 'event-2'],
      [7, 'event-3'],
    ]);
    const updated = new Map([
      [5, '2026-01-01T00:00:01Z'],
      [6, '2026-01-01T00:00:02Z'],
      [7, '2026-01-01T00:00:03Z'],
    ]);
    const forge = labelForge(issues, new Set(), updated);
    const observer = createItemWaitObserver({
      record: unrecorded,
      sources,
      store: waitStore([]),
      forge,
    });
    let now = Date.parse('2026-01-01T00:00:00.000Z');
    const pass = async () => {
      forge.reads.length = 0;
      const [report] = await observer.pass(new Date(now));
      now += 15_000;
      return { report, reads: [...forge.reads] };
    };

    expect((await pass()).reads).toEqual(['list factory', 'added 5', 'added 6', 'added 7']);

    // Nothing changed: only the list is read.
    const unchanged = await pass();
    expect(unchanged.reads).toEqual(['list factory']);
    expect(unchanged.report).toMatchObject({ reads: 1, receipts: [] });

    // Issue 6 is relabelled and issue 8 labelled while the host sleeps for an hour.
    issues.set(6, 'event-4');
    updated.set(6, '2026-01-01T00:30:00Z');
    issues.set(8, 'event-5');
    updated.set(8, '2026-01-01T00:40:00Z');
    now += 3_600_000;
    const woke = await pass();
    expect(woke.reads).toEqual(['list factory', 'added 6', 'added 8']);
    expect(woke.report?.receipts).toEqual([
      'observe:label:6:event-4:binding-1',
      'observe:label:8:event-5:binding-1',
    ]);
    expect(await pass()).toMatchObject({ reads: ['list factory'], report: { receipts: [] } });
  });

  test('an add the forge did not yet record is read again, and starts once it is', async () => {
    const sources = await loadTestSourceHost(await labelFixture(), receiptStore().dependencies);
    const issues = new Map<number, string | null>();
    const updated = new Map([[6, '2026-01-01T00:00:10Z']]);
    const forge = labelForge(issues, new Set(), updated);
    const observer = createItemWaitObserver({
      record: unrecorded,
      sources,
      store: waitStore([]),
      forge,
    });
    const start = Date.parse('2026-01-01T00:00:00.000Z');
    await observer.pass(new Date(start));

    // The list shows issue 6's label before its event is readable.
    issues.set(6, null);
    const [missing] = await observer.pass(new Date(start + 15_000));
    expect(missing?.error).toContain('on issue 6: no add');

    // The issue is unchanged, but the event is readable now.
    issues.set(6, 'event-1');
    forge.reads.length = 0;
    const [found] = await observer.pass(new Date(start + 30_000));
    expect(forge.reads).toEqual(['list factory', 'added 6']);
    expect(found?.receipts).toEqual(['observe:label:6:event-1:binding-1']);
  });

  test('an issue listed without updatedAt is read on every pass', async () => {
    const sources = await loadTestSourceHost(await labelFixture(), receiptStore().dependencies);
    const forge = labelForge(new Map([[5, 'event-1']]));
    const observer = createItemWaitObserver({
      record: unrecorded,
      sources,
      store: waitStore([]),
      forge,
    });
    const start = Date.parse('2026-01-01T00:00:00.000Z');
    await observer.pass(new Date(start));
    await observer.pass(new Date(start + 15_000));
    expect(forge.reads).toEqual(['list factory', 'added 5', 'list factory', 'added 5']);
  });

  test('a remembered add whose admission failed starts on the next unchanged pass', async () => {
    let userKnown = true;
    const store = receiptStore(() => userKnown);
    const sources = await loadTestSourceHost(await labelFixture(), store.dependencies);
    const issues = new Map([[5, 'event-1']]);
    const updated = new Map([[5, '2026-01-01T00:00:01Z']]);
    const forge = labelForge(issues, new Set(), updated);
    const observer = createItemWaitObserver({
      record: unrecorded,
      sources,
      store: waitStore([]),
      forge,
    });
    const start = Date.parse('2026-01-01T00:00:00.000Z');
    await observer.pass(new Date(start));

    issues.set(6, 'event-2');
    updated.set(6, '2026-01-01T00:00:10Z');
    userKnown = false;
    const [failed] = await observer.pass(new Date(start + 15_000));
    expect(failed?.error).toContain('unknown run-as user');

    userKnown = true;
    forge.reads.length = 0;
    const [retried] = await observer.pass(new Date(start + 30_000));
    expect(forge.reads).toEqual(['list factory']);
    expect(retried?.receipts).toEqual(['observe:label:6:event-2:binding-1']);
  });

  test('a restarted observer reads each issue once, and an add already recorded starts nothing', async () => {
    const store = receiptStore();
    const issues = new Map([[5, 'event-1']]);
    const updated = new Map([[5, '2026-01-01T00:00:01Z']]);
    const observer = async () =>
      createItemWaitObserver({
        record: unrecorded,
        sources: await loadTestSourceHost(await labelFixture(), store.dependencies),
        store: waitStore([]),
        forge,
      });
    const forge = labelForge(issues, new Set(), updated);
    const start = Date.parse('2026-01-01T00:00:00.000Z');
    const first = await observer();
    await first.pass(new Date(start));
    issues.set(6, 'event-2');
    updated.set(6, '2026-01-01T00:00:10Z');
    expect((await first.pass(new Date(start + 15_000)))?.[0]?.receipts).toEqual([
      'observe:label:6:event-2:binding-1',
    ]);

    forge.reads.length = 0;
    const [restarted] = await (await observer()).pass(new Date(start + 30_000));
    expect(forge.reads).toEqual(['list factory', 'added 5', 'added 6']);
    expect(restarted?.receipts).toEqual([]);
  });

  test('a source with only label bindings it cannot observe is reported, and reads nothing', async () => {
    const directory = await labelFixture({ reads: [] });
    const sources = await loadTestSourceHost(directory, receiptStore().dependencies);
    const forge = labelForge(new Map([[5, 'event-1']]));
    const observer = createItemWaitObserver({
      record: unrecorded,
      sources,
      store: waitStore([]),
      forge,
    });
    expect(await observer.pass(new Date())).toEqual([
      {
        source: 'source-1',
        cause: 'interval',
        waits: 0,
        labels: 0,
        openedIssues: 0,
        reads: 0,
        receipts: [],
        replayed: [],
        conflicts: 0,
        unserved: [],
        unservedBindings: [{ bindingId: 'pr-binding', reason: 'issues only' }],
        bindings: [],
      },
    ]);
    expect(forge.reads).toEqual([]);
  });

  test('a rate_limited label read pauses the source', async () => {
    const directory = await labelFixture();
    const sources = await loadTestSourceHost(directory, receiptStore().dependencies);
    const inner = labelForge(new Map([[5, 'event-1']]), new Set([5]));
    const forge = {
      ...inner,
      labelAdded: async (input: Parameters<typeof inner.labelAdded>[0]) => {
        try {
          return await inner.labelAdded(input);
        } catch (error) {
          throw Object.assign(error instanceof Error ? error : new Error(String(error)), {
            kind: 'rate_limited',
          });
        }
      },
    };
    const observer = createItemWaitObserver({
      record: unrecorded,
      sources,
      store: waitStore([]),
      forge,
    });
    const start = Date.parse('2026-06-01T00:00:00.000Z');
    const [first] = await observer.pass(new Date(start));
    expect(first?.error).toContain('events unavailable');
    const reads = forge.reads.length;
    expect(reads).toBeGreaterThan(0);
    await observer.pass(new Date(start + 15_000));
    expect(forge.reads).toHaveLength(reads);
  });
});

describe('observing opened issues', () => {
  const READ = { bindingId: 'triage', repo: LABEL_REPO };
  const MARKER = 'observe:issue-opened-seen:triage:github.com/owner/repo';

  /**
   * A source with one opened-issue read whose plugin lists from the `since` it is handed,
   * or from `askSince` when set, and records each `since` it was handed.
   */
  async function openedFixture(askSince?: string) {
    const directory = await sourceFiles(
      `export const handed = [];
export default ({ config }) => ({
  receive: async () => ({ status: 'rejected', reason: 'unauthenticated' }),
  bindings: [{
    bindingId: config.read.bindingId, event: 'opened', workflow: 'work', cwd: '/tmp/repo',
    delivered: true, reads: [{ kind: 'opened-issues', repo: config.read.repo }],
  }],
  observe: async ({ openedIssues, forge }) => {
    const openedIssueFailures = [];
    for (const read of openedIssues ?? []) {
      handed.push(read.since);
      try {
        await forge.issuesOpened({ repo: read.repo, since: config.askSince ?? read.since });
      } catch (error) {
        openedIssueFailures.push({ bindingId: read.bindingId, reason: error.message });
      }
    }
    return { acceptances: [], unserved: [], failed: [], labelAcceptances: [], labelFailures: [], openedIssueFailures };
  },
});\n`,
      {
        config: { read: READ, ...(askSince === undefined ? {} : { askSince }) },
        observe: { everySeconds: 15 },
      }
    );
    const { handed } = (await import(join(directory, '..', 'source.ts'))) as { handed: string[] };
    return { directory, handed };
  }

  function openedForge() {
    const asked: string[] = [];
    return {
      ...forgeReader(),
      asked,
      issuesOpened: async ({ repo, since }: { repo: typeof LABEL_REPO; since: string }) => {
        asked.push(since);
        return { repo, since, items: [] };
      },
    };
  }

  test('the first pass only records the cutoff; later passes list from it, then from the last clean pass', async () => {
    const { directory, handed } = await openedFixture();
    const store = receiptStore();
    const sources = await loadTestSourceHost(directory, store.dependencies);
    const forge = openedForge();
    const observer = createItemWaitObserver({
      record: unrecorded,
      sources,
      store: waitStore([]),
      forge,
    });
    const start = Date.parse('2026-01-01T00:00:00.000Z');

    const before = Date.now();
    const [first] = await observer.pass(new Date(start));
    expect(first).toMatchObject({ openedIssues: 1, reads: 0 });
    expect(handed).toEqual([]);
    const cutoff = store.receipts.get(MARKER)?.receipt.occurredAt ?? '';
    expect(Date.parse(cutoff)).toBeGreaterThanOrEqual(before - 1000);

    // A pass soon after lists from the cutoff: the last clean pass less the overlap is older.
    await observer.pass(new Date(start + 15_000));
    expect(handed).toEqual([cutoff]);
    expect(forge.asked).toEqual([cutoff]);

    // With a cutoff long past, a clean pass moves the next one up to its own start, less
    // ten minutes.
    store.receipts.set(MARKER, {
      ...(store.receipts.get(MARKER) as SourceReceiptAcceptance),
      receipt: {
        ...(store.receipts.get(MARKER) as SourceReceiptAcceptance).receipt,
        occurredAt: '2025-01-01T00:00:00.000Z',
      },
    });
    forge.asked.length = 0;
    const cleanAt = Date.now();
    await observer.pass(new Date(start + 30_000));
    await observer.pass(new Date(start + 45_000));
    expect(forge.asked[0]).toBe('2025-01-01T00:00:00.000Z');
    const moved = Date.parse(forge.asked[1] ?? '');
    expect(moved).toBeGreaterThanOrEqual(cleanAt - 600_000 - 1000);
    expect(moved).toBeLessThanOrEqual(Date.now() - 600_000);
  });

  test('a source that lists from another time than it was handed is refused', async () => {
    const { directory } = await openedFixture('2000-01-01T00:00:00.000Z');
    const store = receiptStore();
    const sources = await loadTestSourceHost(directory, store.dependencies);
    const forge = openedForge();
    const observer = createItemWaitObserver({
      record: unrecorded,
      sources,
      store: waitStore([]),
      forge,
    });
    const start = Date.parse('2026-01-01T00:00:00.000Z');
    await observer.pass(new Date(start));
    const [second] = await observer.pass(new Date(start + 15_000));
    expect(second?.error).toContain('2000-01-01T00:00:00.000Z');
    expect(forge.asked).toEqual([]);
  });
});
