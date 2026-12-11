// @archon-test-isolated
/**
 * Provider admission against a real SQLite database: the capped wrapper, the
 * attempt-holder liveness rule, and cross-process exclusion.
 */
import { afterEach, beforeAll, beforeEach, describe, expect, spyOn, test } from 'bun:test';
import { existsSync } from 'node:fs';
import { mkdtemp, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Database } from 'bun:sqlite';
import { removeTempTree } from '@archon/paths/test-utils';
import {
  piDescriptor,
  getRegistration,
  isRegisteredProvider,
  registerProvider,
} from '@archon/providers';
import { registerBuiltinProviders } from '@archon/providers/in-process';
import type { MessageChunk, ProviderAdmissionEvent, SendQueryOptions } from '@archon/providers';
import { closeDatabase, getDatabase, resetDatabase } from '../db/connection';
import { SqliteAdapter } from '../db/adapters/sqlite';
import {
  listProviderAttemptHolders,
  providerResourceKey,
  releaseProviderAttempt,
  releaseProviderAttemptHolder,
  tryAdmitProviderAttempt,
} from '../db/provider-attempts';
import { currentProcessOwner, ProcessOwnerRecordError } from '@archon/paths/process-owner';
import { ConcurrencyConfigError } from '../config/concurrency-config';
import { processProviderRegistration } from '../providers/process-registration';
import { getAgentProvider, ProviderAdmissionAbortedError } from './provider-admission';

const PROVIDER = 'admission-fake';
const POLL_MS = 10;
const REPO_ROOT = join(import.meta.dir, '../../../..');

/** Scripted behavior of fake `sendQuery` calls, keyed by prompt: admission order is not call order. */
type Script = (options: SendQueryOptions | undefined) => AsyncGenerator<MessageChunk>;
const scripts = new Map<string, Script>();
let calls: (SendQueryOptions | undefined)[] = [];

beforeAll(() => {
  registerBuiltinProviders();
  const piArgv = [
    process.execPath,
    '--no-env-file',
    join(import.meta.dir, '../providers/fixtures/process-provider.ts'),
    'pi-gated',
  ] as const;
  registerProvider({
    ...processProviderRegistration(piDescriptor, piArgv),
    factory: () =>
      processProviderRegistration(piDescriptor, [...piArgv, join(root, 'turn')]).factory(),
  });
  if (isRegisteredProvider(PROVIDER)) return;
  const claude = getRegistration('claude');
  registerProvider({
    ...claude,
    id: PROVIDER,
    displayName: 'Admission fake',
    builtIn: false,
    factory: () => ({
      async diagnose() {
        return {
          checks: [
            { id: this.getType(), label: 'Provider', status: 'ok' as const, message: 'Ready' },
          ],
        };
      },
      async listModels({ signal }) {
        signal.throwIfAborted();
        return {
          state: 'models' as const,
          models: [{ id: `${this.getType()}/model`, label: 'Model' }],
        };
      },
      async resolveCredentialModel(request): Promise<string> {
        return `${this.getType()}/${request.model ?? 'default'}`;
      },
      checkCredential: async () => ({ state: 'not_checked' as const, source: 'native' as const }),
      getType: () => PROVIDER,
      getCapabilities: () => claude.capabilities,
      sendQuery: (prompt, _cwd, _resume, options) => {
        calls.push(options);
        const script = scripts.get(prompt);
        if (!script) throw new Error(`no scripted sendQuery for '${prompt}'`);
        return script(options);
      },
    }),
  });
});

let root = '';
const originalArchonHome = process.env.ARCHON_HOME;
const originalDatabaseUrl = process.env.DATABASE_URL;

async function writeCaps(caps: Record<string, number> | string): Promise<void> {
  const body =
    typeof caps === 'string'
      ? caps
      : `concurrency:\n  providers:\n${Object.entries(caps)
          .map(([id, n]) => `    ${id}: ${String(n)}\n`)
          .join('')}`;
  await writeFile(join(root, 'config.yaml'), body);
}

async function holderCount(): Promise<number> {
  const rows = await getDatabase().query<{ n: number }>(
    'SELECT COUNT(*) AS n FROM remote_agent_resource_slot_holders WHERE resource_key = $1',
    [providerResourceKey(PROVIDER)]
  );
  return Number(rows.rows[0]?.n ?? 0);
}

/** A stream that yields once, then waits for `release()` before finishing. */
function gated(): {
  script: Script;
  started: Promise<void>;
  release: () => void;
  closed: Promise<void>;
} {
  let release!: () => void;
  let markStarted!: () => void;
  let markClosed!: () => void;
  const gate = new Promise<void>(resolve => (release = resolve));
  const started = new Promise<void>(resolve => (markStarted = resolve));
  const closed = new Promise<void>(resolve => (markClosed = resolve));
  return {
    started,
    release,
    closed,
    script: async function* () {
      try {
        markStarted();
        yield { type: 'agent_message_chunk', text: 'working' };
        await gate;
        yield { type: 'result' };
      } finally {
        markClosed();
      }
    },
  };
}

/** Resolves once an attempt has been refused a slot and is polling for one. */
function waitingEvent(): {
  onAdmission: (event: ProviderAdmissionEvent) => void;
  reached: Promise<void>;
} {
  let markWaiting!: () => void;
  const reached = new Promise<void>(resolve => (markWaiting = resolve));
  return {
    reached,
    onAdmission: event => {
      if (event.state === 'waiting') markWaiting();
    },
  };
}

async function drain(stream: AsyncGenerator<MessageChunk>): Promise<void> {
  for await (const _ of stream) {
    // consume
  }
}

/**
 * Runs `read` while a second connection holds SQLite's writer lock, until `read` returns or a
 * second has passed. A read returns; anything that needs the lock is still waiting: `'blocked'`.
 */
async function whileWriterLocked<T>(read: () => Promise<T>): Promise<T | 'blocked'> {
  const writer = new Database(join(root, 'archon.db'));
  writer.run('BEGIN IMMEDIATE');
  try {
    return await Promise.race([read(), Bun.sleep(1000).then(() => 'blocked' as const)]);
  } finally {
    writer.run('ROLLBACK');
    writer.close();
  }
}

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), 'archon-provider-admission-'));
  process.env.ARCHON_HOME = root;
  delete process.env.DATABASE_URL;
  resetDatabase();
  scripts.clear();
  calls = [];
});

afterEach(async () => {
  await closeDatabase();
  if (originalArchonHome === undefined) delete process.env.ARCHON_HOME;
  else process.env.ARCHON_HOME = originalArchonHome;
  if (originalDatabaseUrl === undefined) delete process.env.DATABASE_URL;
  else process.env.DATABASE_URL = originalDatabaseUrl;
  await removeTempTree(root);
});

describe('provider admission wrapper', () => {
  test('an uncapped provider runs unchanged and never takes a slot', async () => {
    await writeCaps({ claude: 1 });
    const options: SendQueryOptions = { model: 'm' };
    scripts.set('p', async function* () {
      expect(await holderCount()).toBe(0);
      yield { type: 'result' };
    });
    await drain(getAgentProvider(PROVIDER, POLL_MS).sendQuery('p', '/tmp', undefined, options));
    expect(calls).toEqual([options]);
    expect(await holderCount()).toBe(0);
  });

  test('a cap of 1 serializes attempts, reports the wait and admits at the next default poll', async () => {
    await writeCaps({ [PROVIDER]: 1 });
    const first = gated();
    const second = gated();
    scripts.set('a', first.script).set('b', second.script);
    const events: ProviderAdmissionEvent[] = [];
    const waiting = waitingEvent();
    // The default one-second poll runs on a captured timer this test fires by hand.
    const polls: (() => void)[] = [];
    const realSetTimeout = globalThis.setTimeout;
    const timers = spyOn(globalThis, 'setTimeout').mockImplementation(((
      fn: () => void,
      ms?: number
    ) => {
      if (ms !== 1000) return realSetTimeout(fn, ms);
      polls.push(fn);
      return realSetTimeout(() => undefined, 0);
    }) as typeof setTimeout);
    const provider = getAgentProvider(PROVIDER);

    const firstRun = drain(provider.sendQuery('a', '/tmp'));
    await first.started;
    const secondRun = drain(
      provider.sendQuery('b', '/tmp', undefined, {
        onAdmission: event => {
          events.push(event);
          waiting.onAdmission(event);
        },
      })
    );
    await waiting.reached;
    expect(calls).toHaveLength(1);
    expect(events.map(e => e.state)).toEqual(['waiting']);
    expect(await holderCount()).toBe(1);

    try {
      for (let tries = 0; polls.length === 0; tries++) {
        if (tries > 200) throw new Error('the waiter did not poll at the one-second default');
        await Bun.sleep(5);
      }
      first.release();
      await firstRun;
      // The poll already asleep when the slot frees is the one that admits.
      polls[0]?.();
      await second.started;
      expect(polls).toHaveLength(1);
    } finally {
      timers.mockRestore();
    }
    expect(events.map(e => e.state)).toEqual(['waiting', 'admitted']);
    second.release();
    await secondRun;
    expect(events.map(e => e.state)).toEqual(['waiting', 'admitted', 'released']);
    expect(new Set(events.map(e => e.attemptId)).size).toBe(1);
    expect(events[0]).toMatchObject({ provider: PROVIDER, capacity: 1 });
    expect(await holderCount()).toBe(0);
  });

  test('aborting a waiter admits nothing and leaves no holder', async () => {
    await writeCaps({ [PROVIDER]: 1 });
    const first = gated();
    scripts.set('a', first.script);
    const provider = getAgentProvider(PROVIDER, POLL_MS);
    const firstRun = drain(provider.sendQuery('a', '/tmp'));
    await first.started;

    const controller = new AbortController();
    const waiting = waitingEvent();
    const waiter = drain(
      provider.sendQuery('b', '/tmp', undefined, {
        abortSignal: controller.signal,
        onAdmission: waiting.onAdmission,
      })
    );
    await waiting.reached;
    controller.abort();
    await expect(waiter).rejects.toBeInstanceOf(ProviderAdmissionAbortedError);
    expect(calls).toHaveLength(1);
    expect(await holderCount()).toBe(1);

    first.release();
    await firstRun;
    expect(await holderCount()).toBe(0);
  });

  test('a cancel that lands while the admission is in flight gives the slot straight back', async () => {
    await writeCaps({ [PROVIDER]: 1 });
    scripts.set('a', async function* () {
      yield { type: 'result' };
    });
    // Not aborted when the waiter checks before admitting, aborted by the time it is admitted.
    let reads = 0;
    const signal = {
      get aborted() {
        reads += 1;
        return reads > 1;
      },
      addEventListener: () => undefined,
      removeEventListener: () => undefined,
    } as unknown as AbortSignal;
    const events: ProviderAdmissionEvent[] = [];
    await expect(
      drain(
        getAgentProvider(PROVIDER, POLL_MS).sendQuery('a', '/tmp', undefined, {
          abortSignal: signal,
          onAdmission: event => events.push(event),
        })
      )
    ).rejects.toBeInstanceOf(ProviderAdmissionAbortedError);
    expect(calls).toHaveLength(0);
    expect(await holderCount()).toBe(0);
    expect(events.map(event => event.state)).toEqual(['released']);
  });

  test('the slot is released only after the provider stream has closed', async () => {
    await writeCaps({ [PROVIDER]: 1 });
    const order: string[] = [];
    scripts.set('a', async function* () {
      try {
        yield { type: 'agent_message_chunk', text: 'x' };
        yield { type: 'agent_message_chunk', text: 'never read' };
      } finally {
        order.push(`provider closed, holders=${String(await holderCount())}`);
      }
    });
    const stream = getAgentProvider(PROVIDER, POLL_MS).sendQuery('a', '/tmp');
    for await (const _ of stream) break; // consumer abandons mid-stream
    order.push(`after return, holders=${String(await holderCount())}`);
    expect(order).toEqual(['provider closed, holders=1', 'after return, holders=0']);
  });

  test('a failing attempt releases its slot and keeps its own error', async () => {
    await writeCaps({ [PROVIDER]: 1 });
    scripts.set('a', async function* () {
      yield { type: 'agent_message_chunk', text: 'x' };
      throw new Error('provider exploded');
    });
    await expect(drain(getAgentProvider(PROVIDER, POLL_MS).sendQuery('a', '/tmp'))).rejects.toThrow(
      'provider exploded'
    );
    expect(await holderCount()).toBe(0);
  });

  test('lowering the cap blocks new admissions and never revokes live holders', async () => {
    await writeCaps({ [PROVIDER]: 2 });
    const a = gated();
    const b = gated();
    const c = gated();
    scripts.set('a', a.script).set('b', b.script).set('c', c.script);
    const provider = getAgentProvider(PROVIDER, POLL_MS);
    const runA = drain(provider.sendQuery('a', '/tmp'));
    const runB = drain(provider.sendQuery('b', '/tmp'));
    await Promise.all([a.started, b.started]);

    await writeCaps({ [PROVIDER]: 1 });
    a.release();
    await runA;
    // C starts once only B holds: one live holder already meets the lowered cap, so
    // C's first poll is refused.
    const waiting = waitingEvent();
    const runC = drain(
      provider.sendQuery('c', '/tmp', undefined, { onAdmission: waiting.onAdmission })
    );
    await waiting.reached;
    expect(calls).toHaveLength(2);
    expect(await holderCount()).toBe(1);

    b.release();
    await runB;
    await c.started;
    c.release();
    await runC;
    expect(await holderCount()).toBe(0);
  });

  test('invalid cap config refuses the attempt before the provider starts', async () => {
    for (const config of [
      { 'no-such-provider': 1 },
      `concurrency:\n  providers:\n    ${PROVIDER}: 0\n`,
      `concurrency:\n  providers:\n    ${PROVIDER}: two\n`,
      'concurrency: [unclosed',
    ]) {
      await writeCaps(config);
      await expect(
        drain(getAgentProvider(PROVIDER, POLL_MS).sendQuery('a', '/tmp'))
      ).rejects.toBeInstanceOf(ConcurrencyConfigError);
    }
    expect(calls).toHaveLength(0);
  });

  test('a waiter admits against the cap as it is now, not as it was when it began', async () => {
    await writeCaps({ [PROVIDER]: 1 });
    const a = gated();
    const b = gated();
    const c = gated();
    scripts.set('a', a.script).set('b', b.script).set('c', c.script);
    const provider = getAgentProvider(PROVIDER, POLL_MS);
    const runA = drain(provider.sendQuery('a', '/tmp'));
    await a.started;
    const bWaiting = waitingEvent();
    const runB = drain(
      provider.sendQuery('b', '/tmp', undefined, { onAdmission: bWaiting.onAdmission })
    );
    await bWaiting.reached;
    expect(calls).toHaveLength(1);

    // Raised while B waits: B is admitted beside A.
    await writeCaps({ [PROVIDER]: 2 });
    await b.started;
    expect(await holderCount()).toBe(2);

    // Removed while C waits: C proceeds uncapped without a holder.
    await writeCaps({ [PROVIDER]: 2 });
    const cWaiting = waitingEvent();
    const cStates: ProviderAdmissionEvent['state'][] = [];
    const runC = drain(
      provider.sendQuery('c', '/tmp', undefined, {
        onAdmission: event => {
          cStates.push(event.state);
          cWaiting.onAdmission(event);
        },
      })
    );
    await cWaiting.reached;
    expect(calls).toHaveLength(2);
    await writeCaps({ claude: 1 });
    await c.started;
    expect(await holderCount()).toBe(2);
    expect(cStates).toEqual(['waiting', 'admitted']);

    for (const g of [a, b, c]) g.release();
    await Promise.all([runA, runB, runC]);
    expect(await holderCount()).toBe(0);
  });

  test('an empty concurrency or providers block means no caps', async () => {
    for (const config of ['concurrency:\n', 'concurrency:\n  providers:\n']) {
      await writeCaps(config);
      scripts.set('a', async function* () {
        yield { type: 'result' };
      });
      await drain(getAgentProvider(PROVIDER, POLL_MS).sendQuery('a', '/tmp'));
    }
    expect(calls).toHaveLength(2);
    expect(await holderCount()).toBe(0);
  });
});

describe('attempt holder liveness', () => {
  async function insertAttempt(owner: {
    host: string;
    pid: number;
    instance: string;
  }): Promise<string> {
    const id = crypto.randomUUID();
    expect(
      (await tryAdmitProviderAttempt({ provider: PROVIDER, capacity: 99, attemptId: id, owner }))
        .admitted
    ).toBe(true);
    return id;
  }

  test('a waiter behind a full slot takes no write lock until a holder leaves', async () => {
    const holder = await insertAttempt(currentProcessOwner);
    const next = crypto.randomUUID();
    const attempt = () =>
      tryAdmitProviderAttempt({ provider: PROVIDER, capacity: 1, attemptId: next });
    expect(await whileWriterLocked(attempt)).toEqual({ admitted: false, live: 1 });

    await releaseProviderAttempt(PROVIDER, holder);
    expect(await attempt()).toEqual({ admitted: true, live: 1 });
  });

  // Waiting attempts are not queued among themselves: the first check after a slot frees takes it.
  describe('a poll that overlaps a release', () => {
    const attempt = (attemptId: string) =>
      tryAdmitProviderAttempt({ provider: PROVIDER, capacity: 1, attemptId });

    /** A full slot of one holder, with two attempts already refused and waiting. */
    async function waitingBehind(): Promise<{ holder: string; first: string; second: string }> {
      const holder = await insertAttempt(currentProcessOwner);
      const [first, second] = [crypto.randomUUID(), crypto.randomUUID()];
      for (const id of [first, second])
        expect(await attempt(id)).toEqual({ admitted: false, live: 1 });
      return { holder, first, second };
    }

    test('a release counts from its commit: a poll during it waits for the next release', async () => {
      const { holder, first, second } = await waitingBehind();
      const other = new Database(join(root, 'archon.db'));
      try {
        other.run('BEGIN IMMEDIATE');
        other.run('DELETE FROM remote_agent_resource_slot_holders WHERE holder_id = ?', [holder]);
        // The poll reads without the writer lock, so it returns at once and still sees the holder.
        expect(
          await Promise.race([attempt(first), Bun.sleep(1000).then(() => 'blocked' as const)])
        ).toEqual({ admitted: false, live: 1 });
        other.run('COMMIT');
      } finally {
        other.close();
      }
      expect(await attempt(second)).toEqual({ admitted: true, live: 1 });
      // The earlier waiter is refused again and keeps waiting; nothing fails it.
      expect(await attempt(first)).toEqual({ admitted: false, live: 1 });
    });
  });

  test('a same-host holder whose process is gone is released at the next admission', async () => {
    const child = Bun.spawn(['bun', '-e', '0']);
    await child.exited;
    await insertAttempt({ ...currentProcessOwner, pid: child.pid });
    // A restarted process can get its old pid back; its instance token differs.
    await insertAttempt({ ...currentProcessOwner, instance: crypto.randomUUID() });

    const next = crypto.randomUUID();
    expect(
      await tryAdmitProviderAttempt({ provider: PROVIDER, capacity: 1, attemptId: next })
    ).toEqual({
      admitted: true,
      live: 1,
    });
    expect((await listProviderAttemptHolders()).map(h => h.attemptId)).toEqual([next]);
  });

  test('an owner on another host stays held until the operator releases it', async () => {
    const remote = await insertAttempt({ host: 'another-host', pid: 1, instance: 'x' });
    const local = await insertAttempt(currentProcessOwner);
    expect(
      await tryAdmitProviderAttempt({
        provider: PROVIDER,
        capacity: 2,
        attemptId: crypto.randomUUID(),
      })
    ).toEqual({ admitted: false, live: 2 });

    const holders = await listProviderAttemptHolders();
    expect(holders.find(h => h.attemptId === remote)).toMatchObject({ ownerOnThisHost: false });
    expect(await releaseProviderAttemptHolder(local)).toBe('owner_running');
    expect(await releaseProviderAttemptHolder(remote)).toBe('released');
    expect(await releaseProviderAttemptHolder(remote)).toBe('not_found');
    expect((await listProviderAttemptHolders()).map(h => h.attemptId)).toEqual([local]);
  });

  test('a holder is listed with its stored acquisition time in ISO 8601 UTC', async () => {
    const holder = await insertAttempt(currentProcessOwner);
    // The column holds datetime('now') text: UTC with no zone marker.
    await getDatabase().query(
      `UPDATE remote_agent_resource_slot_holders SET acquired_at = '2026-01-01 00:00:00'
        WHERE holder_id = $1`,
      [holder]
    );
    const [listed] = await listProviderAttemptHolders();
    expect(listed).toMatchObject({ attemptId: holder, acquiredAt: '2026-01-01T00:00:00.000Z' });
    // Read side only: the stored text is not rewritten.
    const stored = await getDatabase().query<{ acquired_at: string }>(
      'SELECT acquired_at FROM remote_agent_resource_slot_holders WHERE holder_id = $1',
      [holder]
    );
    expect(stored.rows[0]?.acquired_at).toBe('2026-01-01 00:00:00');
  });

  test.each([-999999, 1.5])(
    'a holder row with pid %p blocks admission but is listed and released on its own',
    async pid => {
      const live = await insertAttempt(currentProcessOwner);
      const corrupt = await insertAttempt({ ...currentProcessOwner, pid });
      const source = `resource slot '${providerResourceKey(PROVIDER)}' holder '${corrupt}'`;
      const error = await tryAdmitProviderAttempt({
        provider: PROVIDER,
        capacity: 99,
        attemptId: crypto.randomUUID(),
      }).catch((thrown: unknown) => thrown);
      expect(error).toBeInstanceOf(ProcessOwnerRecordError);
      expect((error as ProcessOwnerRecordError).source).toBe(source);

      const holders = await listProviderAttemptHolders();
      expect(holders.find(h => h.attemptId === live)?.owner).toEqual(currentProcessOwner);
      const listed = holders.find(h => h.attemptId === corrupt);
      expect(listed?.owner).toBeNull();
      expect(listed && listed.owner === null ? listed.invalidOwner : undefined).toContain(source);

      expect(await releaseProviderAttemptHolder(live)).toBe('owner_running');
      expect(await releaseProviderAttemptHolder(corrupt)).toBe('released');
      expect((await listProviderAttemptHolders()).map(h => h.attemptId)).toEqual([live]);
    }
  );
});

describe('cross-process admission', () => {
  function spawnScript(script: string): ReturnType<typeof Bun.spawn> {
    return Bun.spawn(['bun', '-e', script], {
      cwd: REPO_ROOT,
      env: { ...process.env, DATABASE_URL: '', ARCHON_HOME: root },
      stdout: 'pipe',
      stderr: 'pipe',
    });
  }

  test('independent processes never exceed the cap', async () => {
    await writeCaps({ claude: 1 });
    // Prime the schema once so the children only contend for the slot.
    await getDatabase().query('SELECT 1');
    const script = `
      import { registerBuiltinProviders } from './packages/providers/src/in-process.ts';
      import { tryAdmitProviderAttempt, releaseProviderAttempt } from './packages/core/src/db/provider-attempts.ts';
      registerBuiltinProviders();
      const id = crypto.randomUUID();
      while (!(await tryAdmitProviderAttempt({ provider: 'claude', capacity: 1, attemptId: id })).admitted) {
        await Bun.sleep(5);
      }
      const start = performance.timeOrigin + performance.now();
      await Bun.sleep(60);
      const end = performance.timeOrigin + performance.now();
      await releaseProviderAttempt('claude', id);
      console.log(JSON.stringify({ start, end }));
    `;
    const children = Array.from({ length: 4 }, () => spawnScript(script));
    const intervals = await Promise.all(
      children.map(async child => {
        const [out, err, code] = await Promise.all([
          new Response(child.stdout as ReadableStream).text(),
          new Response(child.stderr as ReadableStream).text(),
          child.exited,
        ]);
        expect({ code, err }).toEqual({ code: 0, err: expect.any(String) });
        return JSON.parse(out.trim().split('\n').pop() ?? '') as { start: number; end: number };
      })
    );
    intervals.sort((x, y) => x.start - y.start);
    for (let i = 1; i < intervals.length; i++) {
      expect(intervals[i].start).toBeGreaterThanOrEqual(intervals[i - 1].end);
    }
  }, 30_000);

  test('a killed holder process is released by the next admission on this host', async () => {
    await getDatabase().query('SELECT 1');
    const child = spawnScript(`
      import { tryAdmitProviderAttempt } from './packages/core/src/db/provider-attempts.ts';
      await tryAdmitProviderAttempt({ provider: '${PROVIDER}', capacity: 1, attemptId: crypto.randomUUID() });
      console.log('held');
      await Bun.sleep(60_000);
    `);
    const reader = (child.stdout as ReadableStream<Uint8Array>).getReader();
    let output = '';
    while (!output.includes('held')) {
      const chunk = await reader.read();
      if (chunk.done) break;
      output += new TextDecoder().decode(chunk.value);
    }
    reader.releaseLock();
    expect(output).toContain('held');

    const blocked = await tryAdmitProviderAttempt({
      provider: PROVIDER,
      capacity: 1,
      attemptId: crypto.randomUUID(),
    });
    expect(blocked).toEqual({ admitted: false, live: 1 });

    child.kill('SIGKILL');
    await child.exited;
    const after = await tryAdmitProviderAttempt({
      provider: PROVIDER,
      capacity: 1,
      attemptId: crypto.randomUUID(),
    });
    expect(after).toEqual({ admitted: true, live: 1 });
  }, 30_000);
});

describe('schema upgrade', () => {
  test('a dev database with the run-only holder CHECK is rebuilt and keeps its holders', async () => {
    await closeDatabase();
    const path = join(root, 'narrow.db');
    const seed = new Database(path);
    seed.run(`CREATE TABLE remote_agent_resource_slots (
      resource_key TEXT PRIMARY KEY,
      capacity INTEGER NOT NULL DEFAULT 1 CHECK (capacity >= 1),
      updated_at TEXT NOT NULL DEFAULT (datetime('now')))`);
    seed.run(`CREATE TABLE remote_agent_resource_slot_holders (
      resource_key TEXT NOT NULL REFERENCES remote_agent_resource_slots(resource_key),
      holder_kind TEXT NOT NULL CHECK (holder_kind IN ('run')),
      holder_id TEXT NOT NULL,
      acquired_at TEXT NOT NULL DEFAULT (datetime('now')),
      PRIMARY KEY (resource_key, holder_kind, holder_id))`);
    seed.run("INSERT INTO remote_agent_resource_slots (resource_key) VALUES ('shared')");
    seed.run(
      "INSERT INTO remote_agent_resource_slot_holders (resource_key, holder_kind, holder_id, acquired_at) VALUES ('shared', 'run', 'r1', '2026-01-01 00:00:00')"
    );
    seed.close();

    const db = new SqliteAdapter(path);
    try {
      const holders = await db.query<Record<string, unknown>>(
        'SELECT resource_key, holder_kind, holder_id, acquired_at, owner_host FROM remote_agent_resource_slot_holders'
      );
      expect(holders.rows).toEqual([
        {
          resource_key: 'shared',
          holder_kind: 'run',
          holder_id: 'r1',
          acquired_at: '2026-01-01 00:00:00',
          owner_host: null,
        },
      ]);
      await db.query(
        `INSERT INTO remote_agent_resource_slot_holders
           (resource_key, holder_kind, holder_id, owner_host, owner_pid, owner_instance)
           VALUES ('shared', 'attempt', 'a1', 'h', 1, 'i')`
      );
    } finally {
      await db.close();
    }
  });
});

test('forwards the provider-owned credential model resolver with its receiver', async () => {
  const provider = getAgentProvider(PROVIDER);
  expect(await provider.resolveCredentialModel?.({ cwd: root, model: 'selected' })).toBe(
    `${PROVIDER}/selected`
  );
  expect(calls).toHaveLength(0);
  expect(await holderCount()).toBe(0);
});

test('forwards provider diagnostics and model listing without acquiring capacity', async () => {
  const provider = getAgentProvider(PROVIDER);
  expect(await provider.diagnose?.({ signal: new AbortController().signal })).toEqual({
    checks: [{ id: PROVIDER, label: 'Provider', status: 'ok', message: 'Ready' }],
  });
  expect(
    await provider.listModels({ scope: 'install', env: {}, signal: new AbortController().signal })
  ).toEqual({ state: 'models', models: [{ id: `${PROVIDER}/model`, label: 'Model' }] });
  const controller = new AbortController();
  controller.abort(new Error('cancelled'));
  const error = await provider
    .listModels({ scope: 'install', env: {}, signal: controller.signal })
    .catch((cause: unknown) => cause);
  expect(error).toEqual(new Error('cancelled'));
  expect(calls).toHaveLength(0);
  expect(await holderCount()).toBe(0);
});

test.each([{ pi: 1 }, { pi: 1, host: 2 }, { pi: 2, host: 1 }])(
  'Pi maxConcurrent $pi with host cap $host serializes real plugin processes and releases an aborted waiter',
  async ({ pi, host }) => {
    await writeFile(
      join(root, 'config.yaml'),
      `assistants:\n  pi:\n    maxConcurrent: ${pi}\n${host === undefined ? '' : `concurrency:\n  providers:\n    pi: ${host}\n`}`
    );
    const cleanup = new AbortController();
    const options = { abortSignal: cleanup.signal };
    const first = getAgentProvider('pi', POLL_MS).sendQuery('first', root, undefined, options);
    const secondWaiting = waitingEvent();
    const secondRun = getAgentProvider('pi', POLL_MS).sendQuery('second', root, undefined, {
      abortSignal: cleanup.signal,
      onAdmission: secondWaiting.onAdmission,
    });
    const waiting = waitingEvent();
    const abort = new AbortController();
    const cancelled = getAgentProvider('pi', POLL_MS).sendQuery('cancelled', root, undefined, {
      ...options,
      abortSignal: abort.signal,
      onAdmission: waiting.onAdmission,
    });
    const pending: Promise<unknown>[] = [];
    try {
      expect((await first.next()).value).toEqual({ type: 'agent_message_chunk', text: 'started' });
      const nextSecond = secondRun.next();
      const cancelledNext = cancelled.next();
      pending.push(
        nextSecond.catch(() => undefined),
        cancelledNext.catch(() => undefined)
      );
      expect(
        await Promise.race([
          secondWaiting.reached.then(() => 'waiting'),
          nextSecond.then(() => 'started'),
        ])
      ).toBe('waiting');
      await waiting.reached;
      expect(existsSync(join(root, 'turn.second.pid'))).toBe(false);
      expect(existsSync(join(root, 'turn.cancelled.pid'))).toBe(false);
      abort.abort();
      await expect(cancelledNext).rejects.toThrow(ProviderAdmissionAbortedError);
      await writeFile(join(root, 'turn.first.release'), 'release');
      await drain(first);
      expect((await nextSecond).value).toEqual({ type: 'agent_message_chunk', text: 'started' });
      await writeFile(join(root, 'turn.second.release'), 'release');
      await drain(secondRun);
      const rows = await listProviderAttemptHolders();
      expect(rows).toEqual([]);
    } finally {
      cleanup.abort();
      abort.abort();
      await Promise.all(pending);
      await Promise.allSettled([
        first.return(undefined),
        secondRun.return(undefined),
        cancelled.return(undefined),
      ]);
    }
  }
);
