/**
 * The order operation's conformance fixtures: every surface runs them through its own transport,
 * from `runOperatorConformance`. Two registered projects each have an order file a pack wrote;
 * an order by URL must reach the right one, and write what a fire of that file with the same
 * inputs writes. Nothing executes the admitted runs.
 */
import { describe, expect, test } from 'bun:test';
import { execFileSync } from 'node:child_process';
import { mkdir, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import type { ResolvedSubject } from '@archon/workflows/schemas/order-entry';
import { readOrderBindings } from '../workflows/trigger-files';
import type { ItemOrderDeps } from './item-order-operation';
import {
  CONFORMANCE_OPERATOR,
  type ConformanceHost,
  type SurfaceOutcome,
} from './operation.conformance';

const FORGE = 'git.example.test';
const WORKFLOW = 'order-probe';

/** The conformance host's reading of a URL, in place of a forge plugin. */
export function conformanceSubject(url: string): ResolvedSubject | { reason: string } {
  const read = /^https:\/\/git\.example\.test\/([^/]+\/[^/]+)\/(issues|pull)\/(\d+)$/.exec(url);
  if (read === null)
    return { reason: 'no forge plugin reads this URL as an issue or pull request' };
  const [, path = '', kind, number] = read;
  return {
    repo: { host: FORGE, path },
    subject: { kind: kind === 'pull' ? 'pr' : 'issue', number: Number(number), url },
  };
}

const issue = (repo: string, number: number) => `https://${FORGE}/acme/${repo}/issues/${number}`;

/** Registering projects and order files in the install `host` opens, and ordering through it. */
function orderInstall(host: ConformanceHost) {
  const triggers = () => join(host.home, 'triggers');

  async function operatorId(): Promise<string> {
    const user = await host.users.findOrCreateUserByPlatformIdentity('cli', CONFORMANCE_OPERATOR);
    if (user === null) throw new Error('The conformance operator was not created.');
    return user.id;
  }

  /** A checkout registered as a project of its own, with the probe workflow on main. */
  async function project(name: string): Promise<{ id: string; cwd: string }> {
    const cwd = join(host.home, `order-${name}`);
    await mkdir(join(cwd, '.archon', 'workflows'), { recursive: true });
    await writeFile(
      join(cwd, '.archon', 'workflows', `${WORKFLOW}.yaml`),
      `name: ${WORKFLOW}\ndescription: order probe\ninputs:\n  ref: { required: true }\n  link: { required: true }\n  note: {}\nnodes:\n  - id: hold\n    wait: { attention: hold, form: approval }\n`
    );
    const git = (...args: string[]) =>
      execFileSync('git', ['-C', cwd, '-c', 'user.email=t@e.com', '-c', 'user.name=T', ...args]);
    git('init', '-q', '-b', 'main');
    git('add', '.');
    git('commit', '-q', '-m', 'probe');
    const { createCodebase } = await import('../db/codebases');
    const { id } = await createCodebase({
      name: `order-${name}`,
      default_cwd: cwd,
      repository_url: `https://${FORGE}/acme/${name}`,
    });
    return { id, cwd };
  }

  /** The order file a pack writes for `repo`, registered as `file`. */
  async function register(
    file: string,
    repo: string,
    cwd: string,
    runAsUserId: string
  ): Promise<string> {
    const path = join(triggers(), `${file}.json`);
    await writeFile(
      path,
      JSON.stringify({
        version: 1,
        sourceInstanceId: file,
        binding: {
          bindingId: file,
          bindingRevision: null,
          hostId: host.hostId,
          runAsUserId,
          resource: file,
          capacity: 9,
          overlap: 'queue',
          launch: { cwd, workflowName: WORKFLOW, inputs: {}, isolation: { kind: 'default' } },
        },
        item: { field: 'ref' },
        order: {
          kind: 'issue',
          item: { field: 'subject.number', prefix: 'ticket-' },
          inputs: { link: { event: 'subject.url' } },
          accepts: ['note'],
        },
        pack: { key: 'probe', repository: `${FORGE}/acme/${repo}`, binding: 'order' },
      })
    );
    return path;
  }

  const order = (repo: string, number: number, extra: object = {}): Promise<SurfaceOutcome> =>
    host.call('itemOrder', { url: issue(repo, number), ...extra });

  return { triggers, operatorId, project, register, order };
}

/** The order operation's fixtures, over the install `host` opens. */
export function itemOrderConformance(host: ConformanceHost): void {
  describe('item order', () => {
    const { call } = host;
    const { triggers, operatorId, project, register, order } = orderInstall(host);

    let opened: Promise<{ east: { id: string }; west: { id: string; file: string } }> | undefined;
    /** Two projects, `east` and `west`, each with its own registered order file. */
    function projects() {
      opened ??= (async () => {
        const runAs = await operatorId();
        const east = await project('east');
        const west = await project('west');
        await register('order-east', 'east', east.cwd, runAs);
        return {
          east: { id: east.id },
          west: { id: west.id, file: await register('order-west', 'west', west.cwd, runAs) },
        };
      })();
      return opened;
    }

    const refused = (code: string, fields: object = {}): SurfaceOutcome =>
      ({
        ok: false,
        refusal: { code, message: expect.any(String), ...fields },
      }) as SurfaceOutcome;

    function resultOf(outcome: SurfaceOutcome): { receiptId: string; runId: string } {
      if (!outcome.ok) throw new Error(`The order was refused: ${outcome.refusal.message}`);
      return outcome.result as { receiptId: string; runId: string };
    }

    /**
     * A pending run on `item_key`, written to the store. It stands in for an order whose
     * acceptance the test does not prove: a real start costs dozens of git processes.
     */
    async function seedRun(codebase_id: string, item_key: string): Promise<string> {
      const run = { workflow_name: WORKFLOW, user_message: '', codebase_id, item_key };
      return (await host.store.createWorkflowRun(run)).id;
    }

    /** A stored receipt without what differs between any two: ids, times and where it stands. */
    async function stored(receiptId: string) {
      const receipt = await host.store.getStartReceipt(receiptId);
      if (receipt === null) throw new Error('The receipt is gone.');
      const { id: _id, receivedAt: _at, bindings, ...rest } = receipt;
      return {
        ...rest,
        bindings: bindings.map(({ intent, bindingId }) => ({ bindingId, intent })),
      };
    }

    /** What `archon trigger fire --binding <file>` records for `inputs`, prepared by no one. */
    async function fire(file: string, eventInputs: Record<string, string>): Promise<string> {
      const { fireBinding } = await import('../workflows/fire-binding');
      const found = (await readOrderBindings(triggers())).bindings.find(b => b.file === file);
      if (found === undefined) throw new Error(`${file} takes no orders.`);
      const deps: ItemOrderDeps = host.deps;
      return (await fireBinding(deps.itemOrder.host, { ...found, eventInputs, caller: null }))
        .receiptId;
    }

    test('an order by URL starts its own project’s binding, with the receipt a fire of that file writes', async () => {
      const { west } = await projects();
      const outcome = await order('west', 1);
      expect(outcome).toEqual({
        ok: true,
        result: {
          startId: expect.any(String),
          receiptId: expect.any(String),
          project: { id: west.id, name: 'order-west' },
          item: { projectKey: expect.stringContaining('west'), key: 'ticket-1' },
          bindingId: 'order-west',
          workflowName: WORKFLOW,
          status: 'admitted',
          runId: expect.any(String),
          start: expect.objectContaining({ outcome: 'matched' }),
        },
      });
      const { receiptId, runId } = resultOf(outcome);
      const run = await host.store.getWorkflowRun(runId);
      expect(run?.codebase_id).toBe(west.id);
      expect(run?.metadata).toMatchObject({ inputs: { ref: 'ticket-1', link: issue('west', 1) } });

      const ordered = await stored(receiptId);
      expect(ordered).toMatchObject({ itemKey: 'ticket-1', deliveryId: null, sourceActor: null });
      await host.store.cancelWorkflowRun(runId);
      const fired = await fire(west.file, { ref: 'ticket-1', link: issue('west', 1) });
      expect(ordered).toEqual(await stored(fired));
    });

    test('an accepted input and priority go with the order', async () => {
      await projects();
      const outcome = await order('east', 2, { priority: true, inputs: { note: 'first' } });
      const { runId } = resultOf(outcome);
      const run = await host.store.getWorkflowRun(runId);
      expect(run?.metadata).toMatchObject({ inputs: { ref: 'ticket-2', note: 'first' } });
      expect(await host.store.getItemPriority(run?.item_id ?? '')).not.toBeNull();
    });

    test('a URL the binding takes no order for is refused, and nothing is recorded', async () => {
      await projects();
      const { countItemStartReceipts } = host.store;
      expect(await call('itemOrder', { url: 'https://user:secret@elsewhere.test/3' })).toEqual(
        refused('url_unresolved', { message: expect.not.stringContaining('secret') })
      );
      expect(await call('itemOrder', { url: `https://${FORGE}/acme/west/pull/3` })).toEqual(
        refused('wrong_subject')
      );
      expect(await order('west', 3, { inputs: { ref: 'mine', extra: 'x' } })).toEqual(
        refused('undeclared_input', { accepts: ['note'] })
      );
      expect(await countItemStartReceipts('ticket-3')).toBe(0);
    });

    test('a repository no project is a checkout of, and one with no order binding, are told apart', async () => {
      await projects();
      expect(await order('nowhere', 4)).toEqual(refused('unknown_repository'));
      await project('bare');
      expect(await order('bare', 4)).toEqual(refused('no_order_binding'));
      // A binding whose own checkout is not registered names the checkout to register.
      const loose = join(host.home, 'order-unregistered');
      await mkdir(loose, { recursive: true });
      execFileSync('git', ['-C', loose, 'init', '-q']);
      const file = await register('order-loose', 'loose', loose, await operatorId());
      expect(await order('loose', 4)).toEqual(
        refused('unknown_repository', { message: expect.stringContaining(loose) })
      );
      await rm(file);
    });

    test('two order bindings for one repository are refused, naming both files', async () => {
      await projects();
      const { cwd } = await project('twice');
      const runAs = await operatorId();
      const files = [
        await register('order-twice-a', 'twice', cwd, runAs),
        await register('order-twice-b', 'twice', cwd, runAs),
      ];
      const outcome = await order('twice', 5);
      expect(outcome).toEqual(refused('several_order_bindings'));
      for (const file of files) expect(outcome.ok ? '' : outcome.refusal.message).toContain(file);
      await Promise.all(files.map(file => rm(file)));
    });

    test('a binding that runs as an unknown user is refused before anything is recorded', async () => {
      const { cwd } = await project('stranger');
      const file = await register('order-stranger', 'stranger', cwd, crypto.randomUUID());
      expect(await order('stranger', 6)).toEqual(refused('binding_unusable'));
      expect(await host.store.countItemStartReceipts('ticket-6')).toBe(0);
      await rm(file);
    });

    test('an item in work is refused, naming its run; the same key in another project is free', async () => {
      const { east } = await projects();
      await seedRun(east.id, 'ticket-7');
      // Accepted with the same key in work in the other project.
      const { runId } = resultOf(await order('west', 7));
      expect(await order('west', 7)).toEqual(
        refused('item_open', {
          // An end is refused while the run is live, so the run is stopped first.
          message: expect.stringMatching(new RegExp(`${runId}.*runCancel.*itemEnd`)),
          item: { projectKey: expect.any(String), key: 'ticket-7' },
          standing: expect.objectContaining({ state: 'queued', runId }),
        })
      );
    });

    test('an item whose work stopped is refused until it is ended, then ordered again', async () => {
      const { west } = await projects();
      await host.store.cancelWorkflowRun(await seedRun(west.id, 'ticket-10'));
      expect(await order('west', 10)).toEqual(
        refused('item_open', {
          item: expect.anything(),
          standing: expect.objectContaining({ state: 'stopped' }),
        })
      );
      const target = { project: 'order-west', item: 'ticket-10' };
      expect(await call('itemEnd', { ...target, reason: 'again' })).toMatchObject({ ok: true });
      expect((await order('west', 10)).ok).toBe(true);
    });

    test('a work order is refused until its open part is ended, and the refusal names that part', async () => {
      const { west } = await projects();
      const whole = { project: 'order-west', item: 'ticket-30' };
      const part = { project: 'order-west', item: 'ticket-31' };
      for (const { item } of [whole, part])
        await host.store.cancelWorkflowRun(await seedRun(west.id, item));
      expect(await call('linkRecord', { ...part, kind: 'part_of', to: whole.item })).toMatchObject({
        ok: true,
      });
      const namesPart = refused('item_open', {
        message: expect.stringMatching(/open parts, which alone close it: 'ticket-31'\./),
        item: expect.anything(),
        standing: expect.anything(),
      });
      expect(await order('west', 30)).toEqual(namesPart);
      // Its own end does not close it; its part's does.
      expect(await call('itemEnd', { ...whole, reason: 'again' })).toMatchObject({ ok: true });
      expect(await order('west', 30)).toEqual(namesPart);
      expect(await call('itemEnd', { ...part, reason: 'done by hand' })).toMatchObject({
        ok: true,
      });
      expect((await order('west', 30)).ok).toBe(true);
    });

    test('an item whose first start is not prepared yet is refused, naming the waiting start', async () => {
      const { west } = await projects();
      const waiting = await fire(west.file, { ref: 'ticket-8', link: issue('west', 8) });
      const startId = (await host.store.getStartReceipt(waiting))?.bindings[0]?.startId ?? '';
      expect(await order('west', 8)).toEqual(
        refused('item_open', {
          message: expect.stringContaining(`archon start withdraw --start ${startId}`),
          item: { projectKey: expect.any(String), key: 'ticket-8' },
          standing: { runId: null, state: 'queued', pack: null },
          startId,
          receiptId: waiting,
        })
      );
    });
  });
}

/**
 * Two orders of one item at once, which the store's guard settles. One surface proves it: the
 * others reach the same operation, and the CLI's calls share one process's console.
 */
export function itemOrderRaceConformance(host: ConformanceHost): void {
  const { operatorId, project, register, order } = orderInstall(host);
  test('of two orders made at once, one starts and the other is refused', async () => {
    const { cwd } = await project('race');
    await register('order-race', 'race', cwd, await operatorId());
    // Both orders wait here, past their count and their item read and before their write.
    const { records } = (host.deps as ItemOrderDeps).itemOrder.host;
    const { users } = records;
    const bothRead = Promise.withResolvers<void>();
    let reading = 0;
    records.users = {
      ...users,
      getUserById: async id => {
        reading += 1;
        if (reading === 2) bothRead.resolve();
        await bothRead.promise;
        return users.getUserById(id);
      },
    };
    let outcomes: SurfaceOutcome[];
    try {
      outcomes = await Promise.all([order('race', 9), order('race', 9)]);
    } finally {
      records.users = users;
    }
    expect(outcomes.filter(outcome => outcome.ok)).toHaveLength(1);
    // Whether the first start is prepared by then decides the other fields.
    expect(outcomes.flatMap(outcome => (outcome.ok ? [] : [outcome.refusal.code]))).toEqual([
      'item_open',
    ]);
    expect(await host.store.countItemStartReceipts('ticket-9')).toBe(1);
  });
}
