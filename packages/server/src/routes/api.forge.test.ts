import { describe, expect, expectTypeOf, spyOn, test } from 'bun:test';
import { mkdir, mkdtemp, readFile, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { OpenAPIHono, type z } from '@hono/zod-openapi';
import { maskRemoteCredentials } from '@archon/paths/git-remote';
import { trackTempRoots } from '@archon/paths/test-utils';
import type { ChangeLookup, ChangeMergeState, WorkItemAnswer } from '@archon/adapters/forge-host';
import {
  forgeSubjectsResponseSchema,
  registerForgeRoutes,
  type DeliveredRun,
  type ForgeRouteDeps,
} from './api.forge';
import { getLog } from './api-route-kit';
import {
  CHANGES_KEPT,
  changeEntry,
  forgeAnswerFile,
  issueEntry,
  keepBounded,
  changeKey,
  digestKey,
  issueKey,
  type Kept,
} from './forge-answer-file';

const track = trackTempRoots();

const PR = 'https://github.com/coleam00/archon-factory-console/pull/112';
const REMOTE = 'https://github.com/coleam00/archon-factory-console.git';

function appWith(opts: {
  runs: Record<string, DeliveredRun>;
  state?: (lookup: ChangeLookup) => Promise<ChangeMergeState>;
  title?: (n: number) => Promise<string>;
  now?: () => number;
  answerFile?: string;
}) {
  const asked = { changes: 0, issues: 0 };
  const answerFileAt = opts.answerFile;
  const deps: ForgeRouteDeps = {
    remote: async id => (id === 'p' ? REMOTE : undefined),
    deliveredRun: async run => opts.runs[run] ?? null,
    changeMergeState: async lookup => {
      asked.changes++;
      return (
        opts.state?.(lookup) ??
        Promise.resolve({ url: PR, merged: false, mergedAt: null, number: 112 })
      );
    },
    viewWorkItem: async number => {
      asked.issues++;
      const title = await (opts.title?.(number) ?? Promise.resolve(`Issue ${String(number)}`));
      return { number, title, state: 'open', url: `${REMOTE}/issues/${String(number)}` };
    },
    waitMs: 20,
    now: opts.now,
    answerFile: answerFileAt === undefined ? undefined : forgeAnswerFile(() => answerFileAt),
  };
  const app = new OpenAPIHono();
  registerForgeRoutes(app, deps);
  const read = async (query: string) => {
    const res = await app.request(`/api/forge/subjects?codebaseId=p&${query}`);
    const json: unknown = await res.json();
    const parsed = forgeSubjectsResponseSchema.safeParse(json);
    return { status: res.status, body: parsed.success ? parsed.data : { issues: [], changes: [] } };
  };
  return { read, asked };
}

const delivered = (recorded: DeliveredRun['recorded']): DeliveredRun => ({
  codebaseId: 'p',
  audits: [],
  branches: async () => ['archon/task-1'],
  recorded,
});
const MERGED_AT = '2026-11-20T12:00:00.000Z';
const url = `changeRun=r1&changeUrl=${encodeURIComponent(PR)}`;

describe('GET /api/forge/subjects', () => {
  test('a change whose item recorded its merge is merged without asking the forge whether', async () => {
    const { read, asked } = appWith({
      runs: { r1: delivered({ change: PR, at: '2026-11-20T12:00:00Z' }) },
      state: async () => ({ url: PR, merged: true, mergedAt: null, number: 112 }),
    });
    const { body } = await read(url);
    expect(body.changes).toEqual([
      { run: 'r1', url: PR, merged: true, mergedAt: '2026-11-20T12:00:00Z', number: null },
    ]);
    // Only the pull request's number is asked, once, without waiting.
    await new Promise(resolve => setTimeout(resolve, 5));
    expect((await read(url)).body.changes[0]?.number).toBe(112);
    expect(asked.changes).toBe(1);
  });

  test('an unrecorded change asks once within the cache time, then refreshes until it merged', async () => {
    let clock = 0;
    let merged = false;
    const { read, asked } = appWith({
      runs: { r1: delivered(null) },
      now: () => clock,
      state: async () => ({ url: PR, merged, mergedAt: merged ? MERGED_AT : null, number: 112 }),
    });
    expect((await read(url)).body.changes[0]).toMatchObject({ merged: false, number: 112 });
    clock = 30_000;
    await read(url);
    expect(asked.changes).toBe(1);
    // A minute on, the change merged on the forge: the stale answer is served once while it
    // refreshes, and the next read has the merge.
    merged = true;
    clock = 60_000;
    expect((await read(url)).body.changes[0]?.merged).toBe(false);
    await new Promise(resolve => setTimeout(resolve, 5));
    expect((await read(url)).body.changes[0]).toMatchObject({ merged: true, mergedAt: MERGED_AT });
    expect(asked.changes).toBe(2);
    // A merge does not come undone: it is never asked again.
    clock = 10_000_000;
    await read(url);
    expect(asked.changes).toBe(2);
  });

  test('a forge that throws answers unknown, and the read still answers', async () => {
    const { read } = appWith({
      runs: { r1: delivered(null) },
      state: async () => {
        throw new Error('forge down');
      },
    });
    const { status, body } = await read(url);
    expect(status).toBe(200);
    expect(body.changes[0]).toMatchObject({ url: PR, merged: 'unknown' });
  });

  test('a slow forge answers pending, and the next read has its answer', async () => {
    const { read } = appWith({
      runs: { r1: delivered(null) },
      state: () =>
        new Promise(resolve =>
          setTimeout(() => resolve({ url: PR, merged: true, mergedAt: null, number: 112 }), 60)
        ),
    });
    expect((await read(url)).body.changes[0]?.merged).toBe('pending');
    await new Promise(resolve => setTimeout(resolve, 80));
    expect((await read(url)).body.changes[0]?.merged).toBe(true);
  });

  test('a run that named no URL with no branch on its item has no change', async () => {
    const { read } = appWith({
      runs: { r2: { codebaseId: 'p', audits: [], branches: async () => [], recorded: null } },
    });
    expect((await read('branchRun=r2')).body.changes).toEqual([]);
  });

  test('a merge the item recorded answers only for the change it names', async () => {
    const PR113 = PR.replace('/112', '/113');
    const { read, asked } = appWith({
      runs: { r1: delivered({ change: PR, at: MERGED_AT }) },
      state: async () => ({ url: PR113, merged: false, mergedAt: null, number: 113 }),
    });
    const { body } = await read(`changeRun=r1&changeUrl=${encodeURIComponent(PR113)}`);
    expect(body.changes).toEqual([
      { run: 'r1', url: PR113, merged: false, mergedAt: null, number: 113 },
    ]);
    expect(asked.changes).toBe(1);
  });

  test('a change URL is looked up in the project remote, and an unknown answer says why', async () => {
    const seen: ChangeLookup[] = [];
    const reason = `the change at ${PR} is not in this project's repository`;
    const { read } = appWith({
      runs: { r1: delivered(null) },
      state: async lookup => {
        seen.push(lookup);
        return { url: null, merged: 'unknown', mergedAt: null, number: null, reason };
      },
    });
    expect((await read(url)).body.changes).toEqual([
      { run: 'r1', url: PR, merged: 'unknown', mergedAt: null, number: null, reason },
    ]);
    expect(seen).toEqual([{ kind: 'url', url: PR, audits: [], remote: REMOTE }]);
  });

  test('a change URL of a run of another project answers nothing, and the forge is not asked', async () => {
    const { read, asked } = appWith({
      runs: { r1: { ...delivered(null), codebaseId: 'other' } },
    });
    expect((await read(url)).body.changes).toEqual([]);
    expect(asked.changes).toBe(0);
  });

  test('a run that named no URL answers only for its own project', async () => {
    const { read, asked } = appWith({
      runs: { r3: { ...delivered({ change: PR, at: MERGED_AT }), codebaseId: 'other' } },
    });
    expect((await read('branchRun=r3')).body.changes).toEqual([]);
    expect(asked.changes).toBe(0);
  });

  test('at most eight change lookups run at once, and every one settles into the cache', async () => {
    let inFlight = 0;
    let most = 0;
    const gates: (() => void)[] = [];
    const urls = Array.from({ length: 20 }, (_, i) => PR.replace('/112', `/${String(200 + i)}`));
    const { read, asked } = appWith({
      runs: { r1: delivered(null) },
      state: async lookup => {
        inFlight++;
        most = Math.max(most, inFlight);
        await new Promise<void>(resolve => gates.push(resolve));
        inFlight--;
        const at = lookup.kind === 'url' ? lookup.url : PR;
        return { url: at, merged: true, mergedAt: MERGED_AT, number: 112 };
      },
    });
    const query = urls.map(u => `changeRun=r1&changeUrl=${encodeURIComponent(u)}`).join('&');
    const first = await read(query);
    expect(first.body.changes.every(change => change.merged === 'pending')).toBe(true);
    expect(most).toBe(8);
    while (asked.changes < urls.length || gates.length > 0) {
      gates.splice(0).forEach(open => open());
      await Bun.sleep(1);
    }
    expect(most).toBe(8);
    expect((await read(query)).body.changes.every(change => change.merged === true)).toBe(true);
  });

  test("an issue's title is answered, then served from the cache", async () => {
    const { read, asked } = appWith({ runs: {} });
    const first = await read('issue=111&issue=111');
    expect(first.body.issues).toEqual([
      {
        number: 111,
        title: 'Issue 111',
        state: 'open',
        url: `${REMOTE}/issues/111`,
        pending: false,
      },
    ]);
    await read('issue=111');
    expect(asked.issues).toBe(1);
  });

  test('a failed issue lookup is asked again after ten minutes, an answer is kept six hours', async () => {
    let at = Date.parse('2026-11-26T12:00:00.000Z');
    const asked: number[] = [];
    let failing = true;
    const app = new OpenAPIHono();
    registerForgeRoutes(app, {
      remote: async () => REMOTE,
      deliveredRun: async () => null,
      changeMergeState: async () => ({ url: PR, merged: false, mergedAt: null, number: 112 }),
      viewWorkItem: async number => {
        asked.push(number);
        if (failing && number === 7) return { number, unknown: 'gh: rate limited' };
        return {
          number,
          title: `Issue ${String(number)}`,
          state: 'open',
          url: `${REMOTE}/issues/1`,
        };
      },
      waitMs: 20,
      now: () => at,
    });
    const titles = async (): Promise<(string | null)[]> => {
      const res = await app.request('/api/forge/subjects?codebaseId=p&issue=7&issue=8');
      return forgeSubjectsResponseSchema.parse(await res.json()).issues.map(i => i.title);
    };
    expect(await titles()).toEqual([null, 'Issue 8']);
    failing = false;
    at += 11 * 60_000;
    // The failure is past its life and is asked again behind the stale answer; the answer is not.
    expect(await titles()).toEqual([null, 'Issue 8']);
    await Bun.sleep(10);
    expect(await titles()).toEqual(['Issue 7', 'Issue 8']);
    expect(asked).toEqual([7, 8, 7]);
  });

  test('refuses a changeRun without its changeUrl', async () => {
    const { read } = appWith({ runs: {} });
    expect((await read('changeRun=r1')).status).toBe(400);
  });
});

describe('GET /api/forge/subjects with an answer file', () => {
  const NOW = Date.parse('2026-11-25T12:00:00.000Z');
  const issue5 = { number: 5, title: 'Kept title', state: 'open', url: `${REMOTE}/issues/5` };
  async function fileWith(body: unknown): Promise<string> {
    const dir = track(await mkdtemp(join(tmpdir(), 'forge-answers-')));
    const path = join(dir, 'cache', 'forge-subjects.json');
    await mkdir(dirname(path), { recursive: true });
    await writeFile(path, typeof body === 'string' ? body : JSON.stringify(body));
    return path;
  }

  test('a restarted server answers from the file without asking the forge', async () => {
    const answerFile = await fileWith({
      version: 2,
      issues: { [issueKey(REMOTE, 5)]: { value: issue5, at: NOW } },
      changes: {
        [changeKey(REMOTE, PR)]: {
          value: { url: PR, merged: true, mergedAt: MERGED_AT, number: 112 },
          at: NOW,
        },
      },
    });
    const { read, asked } = appWith({
      runs: { r1: delivered(null) },
      now: () => NOW + 1000,
      answerFile,
    });
    const { body } = await read(`issue=5&${url}`);
    expect(body.issues[0]?.title).toBe('Kept title');
    expect(body.changes[0]).toMatchObject({ merged: true, mergedAt: MERGED_AT, number: 112 });
    expect(asked).toEqual({ changes: 0, issues: 0 });
  });

  test("a change kept for another project's remote, or by its bare URL, is not served", async () => {
    const answerFile = await fileWith({
      version: 2,
      changes: {
        [changeKey('https://github.com/someone/elsewhere.git', PR)]: {
          value: { url: PR, merged: true, mergedAt: MERGED_AT, number: 112 },
          at: NOW,
        },
        // How a server before the change was scoped kept it.
        [PR]: { value: { url: PR, merged: true, mergedAt: MERGED_AT, number: 112 }, at: NOW },
      },
    });
    const { read, asked } = appWith({
      runs: { r1: delivered(null) },
      now: () => NOW,
      answerFile,
    });
    expect((await read(url)).body.changes[0]).toMatchObject({ merged: false, number: 112 });
    expect(asked.changes).toBe(1);
  });

  test('the newest answers are kept: a full cache drops its oldest for a new one', async () => {
    const changeAt = (n: number) => PR.replace('/112', `/${String(1000 + n)}`);
    const changes = Object.fromEntries(
      Array.from({ length: CHANGES_KEPT + 1 }, (_, n) => [
        changeKey(REMOTE, changeAt(n)),
        { value: { url: changeAt(n), merged: true, mergedAt: MERGED_AT, number: 112 }, at: n },
      ])
    );
    const answerFile = await fileWith({ version: 2, changes });
    const file = forgeAnswerFile(() => answerFile);
    await file.load();
    // The file held one more than is kept: the oldest answer went on load.
    expect(file.changes.size).toBe(CHANGES_KEPT);
    expect(file.changes.has(changeKey(REMOTE, changeAt(0)))).toBe(false);
    const app = new OpenAPIHono();
    registerForgeRoutes(app, {
      remote: async () => REMOTE,
      deliveredRun: async () => delivered(null),
      changeMergeState: async () => ({ url: PR, merged: false, mergedAt: null, number: 112 }),
      viewWorkItem: async number => ({ number, unknown: 'unused' }),
      waitMs: 20,
      now: () => NOW,
      answerFile: file,
    });
    await app.request(`/api/forge/subjects?codebaseId=p&${url}`);
    // A new answer is kept, and the oldest the cache held makes room for it.
    expect(file.changes.size).toBe(CHANGES_KEPT);
    expect(file.changes.has(changeKey(REMOTE, PR))).toBe(true);
    expect(file.changes.has(changeKey(REMOTE, changeAt(1)))).toBe(false);
    expect(file.changes.has(changeKey(REMOTE, changeAt(2)))).toBe(true);
  });

  test('an old answer is served while it is asked again', async () => {
    const answerFile = await fileWith({
      version: 2,
      issues: { [issueKey(REMOTE, 5)]: { value: issue5, at: NOW - 7 * 3600_000 } },
    });
    const { read, asked } = appWith({ runs: {}, now: () => NOW, answerFile });
    expect((await read('issue=5')).body.issues[0]?.title).toBe('Kept title');
    expect(asked.issues).toBe(1);
    await Bun.sleep(10);
    expect((await read('issue=5')).body.issues[0]?.title).toBe('Issue 5');
  });

  test('stale answers refresh two at a time, behind the answers already shown', async () => {
    const stale = Object.fromEntries(
      [1, 2, 3, 4, 5].map(n => [
        issueKey(REMOTE, n),
        { value: { ...issue5, number: n, title: `Kept ${String(n)}` }, at: NOW - 7 * 3600_000 },
      ])
    );
    const answerFile = await fileWith({ version: 2, issues: stale });
    let inFlight = 0;
    let most = 0;
    const { read } = appWith({
      runs: {},
      now: () => NOW,
      answerFile,
      title: async n => {
        inFlight++;
        most = Math.max(most, inFlight);
        await Bun.sleep(5);
        inFlight--;
        return `Issue ${String(n)}`;
      },
    });
    const { body } = await read('issue=1&issue=2&issue=3&issue=4&issue=5');
    expect(body.issues.map(entry => entry.title)).toEqual([
      'Kept 1',
      'Kept 2',
      'Kept 3',
      'Kept 4',
      'Kept 5',
    ]);
    await Bun.sleep(60);
    expect(most).toBe(2);
  });

  test('what the route learns is written, and a restarted server answers from it', async () => {
    const dir = track(await mkdtemp(join(tmpdir(), 'forge-answers-')));
    const path = join(dir, 'cache', 'forge-subjects.json');
    const ask = (file: ReturnType<typeof forgeAnswerFile>) => {
      const asked = { issues: 0 };
      const app = new OpenAPIHono();
      registerForgeRoutes(app, {
        remote: async () => REMOTE,
        deliveredRun: async () => null,
        changeMergeState: async () => ({ url: PR, merged: false, mergedAt: null, number: 112 }),
        viewWorkItem: async number => {
          asked.issues++;
          return { number, title: 'Learned', state: 'open', url: `${REMOTE}/issues/7` };
        },
        waitMs: 20,
        answerFile: file,
      });
      return { app, asked };
    };
    const first = forgeAnswerFile(() => path);
    const before = ask(first);
    await before.app.request('/api/forge/subjects?codebaseId=p&issue=7');
    expect(before.asked.issues).toBe(1);
    await first.flush();

    const after = ask(forgeAnswerFile(() => path));
    const res = await after.app.request('/api/forge/subjects?codebaseId=p&issue=7');
    const body = forgeSubjectsResponseSchema.parse(await res.json());
    expect(body.issues[0]?.title).toBe('Learned');
    expect(after.asked.issues).toBe(0);
  });

  test('a kept failure is shown at once after a restart and asked again behind it', async () => {
    const answerFile = await fileWith({
      version: 2,
      issues: {
        [issueKey(REMOTE, 5)]: { value: issue5, at: NOW },
        [issueKey(REMOTE, 9)]: {
          value: { number: 9, unknown: 'gh: not found' },
          at: NOW - 11 * 60_000,
        },
      },
    });
    // A forge slower than the read's wait: a first lookup would answer `pending`.
    const { read, asked } = appWith({
      runs: {},
      now: () => NOW,
      answerFile,
      title: async n => {
        await Bun.sleep(100);
        return `Issue ${String(n)}`;
      },
    });
    const { body } = await read('issue=5&issue=9');
    expect(body.issues.map(entry => [entry.title, entry.pending])).toEqual([
      ['Kept title', false],
      [null, false],
    ]);
    expect(asked.issues).toBe(1);
  });

  test('a file an earlier server wrote is not served and its keys are not written back', async () => {
    const CREDENTIALED = 'https://user:tok@github.com/coleam00/archon-factory-console.git';
    const kept = { value: issue5, at: NOW };
    const merged = { value: { url: PR, merged: true, mergedAt: MERGED_AT, number: 112 }, at: NOW };
    const answerFile = await fileWith({
      version: 1,
      issues: {
        [`${CREDENTIALED}#5`]: kept,
        ['https://***@github.com/coleam00/archon-factory-console.git#6']: kept,
        [`${REMOTE}#7`]: kept,
      },
      changes: {
        [`${REMOTE}|${PR}`]: merged,
        // An scp-style remote as written can begin like a key of this server.
        [`run:acme/app.git|${PR}?token=canary-run`]: merged,
        [`sha256:acme/app.git|${PR}?token=canary-sha`]: merged,
      },
    });
    const file = forgeAnswerFile(() => answerFile);
    const asked: string[] = [];
    const app = new OpenAPIHono();
    registerForgeRoutes(app, {
      remote: async () => REMOTE,
      deliveredRun: async () => delivered(null),
      changeMergeState: async () => {
        asked.push('change');
        return { url: PR, merged: false, mergedAt: null, number: 112 };
      },
      viewWorkItem: async number => {
        asked.push(`issue ${String(number)}`);
        return { number, title: 'Learned', state: 'open', url: PR };
      },
      waitMs: 20,
      now: () => NOW,
      answerFile: file,
    });
    const res = await app.request(
      `/api/forge/subjects?codebaseId=p&issue=5&issue=6&issue=7&${url}`
    );
    const body = forgeSubjectsResponseSchema.parse(await res.json());
    expect(body.changes[0]).toMatchObject({ merged: false });
    expect(asked.sort()).toEqual(['change', 'issue 5', 'issue 6', 'issue 7']);
    await file.flush();
    const written = await readFile(answerFile, 'utf8');
    for (const old of ['tok', '***', REMOTE, 'canary-run', 'canary-sha'])
      expect(written).not.toContain(old);
  });

  test.each([
    [
      'a clean remote whose path equals a credential value',
      'https://github.com/entsecret123/app.git',
      PR,
    ],
    ['a clean remote named like a token', 'https://github.com/acme/ghs_ABCDEFGHIJ.git', PR],
    ['a change URL holding a `|`', REMOTE, `${PR}?filter=a|b`],
  ])('a change an older server kept for %s hits after a restart', async (_, remote, change) => {
    const answerFile = await fileWith({
      version: 2,
      changes: {
        [changeKey(remote, change)]: {
          value: { url: change, merged: true, mergedAt: MERGED_AT, number: 112 },
          at: NOW,
        },
      },
    });
    const previous = process.env.GH_ENTERPRISE_TOKEN;
    process.env.GH_ENTERPRISE_TOKEN = 'entsecret123';
    try {
      let asked = 0;
      const app = new OpenAPIHono();
      registerForgeRoutes(app, {
        remote: async () => remote,
        deliveredRun: async () => delivered(null),
        changeMergeState: async () => {
          asked++;
          return { url: change, merged: false, mergedAt: null, number: 112 };
        },
        viewWorkItem: async number => ({ number, title: 'x', state: 'open', url: change }),
        waitMs: 20,
        now: () => NOW + 1000,
        answerFile: forgeAnswerFile(() => answerFile),
      });
      const res = await app.request(
        `/api/forge/subjects?codebaseId=p&changeRun=r1&changeUrl=${encodeURIComponent(change)}`
      );
      const body = forgeSubjectsResponseSchema.parse(await res.json());
      expect(body.changes[0]).toMatchObject({ merged: true, mergedAt: MERGED_AT });
      expect(asked).toBe(0);
    } finally {
      if (previous === undefined) delete process.env.GH_ENTERPRISE_TOKEN;
      else process.env.GH_ENTERPRISE_TOKEN = previous;
    }
  });

  test('two projects whose remotes differ only before an `@` in the path keep apart', async () => {
    const remotes: Record<string, string> = {
      one: 'https://github.com/acme/one@v2.git',
      two: 'https://github.com/acme/two@v2.git',
    };
    const dir = track(await mkdtemp(join(tmpdir(), 'forge-answers-')));
    const file = forgeAnswerFile(() => join(dir, 'forge-subjects.json'));
    const asked: (string | null)[] = [];
    const app = new OpenAPIHono();
    registerForgeRoutes(app, {
      remote: async id => remotes[id],
      deliveredRun: async () => null,
      changeMergeState: async () => ({ url: PR, merged: false, mergedAt: null, number: 112 }),
      viewWorkItem: async (number, remote) => {
        asked.push(remote);
        return { number, title: remote ?? '', state: 'open', url: `${remote}/issues/5` };
      },
      waitMs: 20,
      now: () => NOW,
      answerFile: file,
    });
    const title = async (id: string) => {
      const res = await app.request(`/api/forge/subjects?codebaseId=${id}&issue=5`);
      return forgeSubjectsResponseSchema.parse(await res.json()).issues[0]?.title;
    };
    expect(await title('one')).toBe(remotes.one);
    expect(await title('two')).toBe(remotes.two);
    expect(asked).toEqual([remotes.one, remotes.two]);
    await file.flush();
    const written = await readFile(join(dir, 'forge-subjects.json'), 'utf8');
    expect(Object.keys(JSON.parse(written).issues)).toEqual([
      issueKey(remotes.one, 5),
      issueKey(remotes.two, 5),
    ]);
  });

  // The forge's failures echo what they were asked with, as a forge's errors can.
  async function failingLookups(remote: string, change: string, echoed = '') {
    const dir = track(await mkdtemp(join(tmpdir(), 'forge-answers-')));
    const path = join(dir, 'forge-subjects.json');
    const file = forgeAnswerFile(() => path);
    const warn = spyOn(getLog(), 'warn');
    try {
      const app = new OpenAPIHono();
      registerForgeRoutes(app, {
        remote: async () => remote,
        deliveredRun: async () => delivered(null),
        changeMergeState: async () => {
          throw new Error(`cannot read ${change} in ${remote}${echoed}`);
        },
        viewWorkItem: async number => ({ number, unknown: `gh: ${remote} not found${echoed}` }),
        waitMs: 20,
        now: () => NOW,
        answerFile: file,
      });
      const res = await app.request(
        `/api/forge/subjects?codebaseId=p&issue=5&changeRun=r1&changeUrl=${encodeURIComponent(change)}`
      );
      const body = forgeSubjectsResponseSchema.parse(await res.json());
      await file.flush();
      const warned = warn.mock.calls.filter(
        ([, event]) => event === 'forge_issue_unknown' || event === 'forge_change_state_unknown'
      );
      expect(warned.map(([, event]) => event).sort()).toEqual([
        'forge_change_state_unknown',
        'forge_issue_unknown',
      ]);
      return { body, written: await readFile(path, 'utf8'), warned };
    } finally {
      warn.mockRestore();
    }
  }

  test.each([
    ['a login', 'https://tok123@github.com/o/r.git', 'tok123'],
    ['a query token', 'https://github.com/o/r.git?access_token=canary-q', 'canary-q'],
    ['a password holding a `#`', 'https://user:a#canary-h@git.example/o/r', 'canary-h'],
    ['a password holding a `/`', 'https://user:12/pw-canary@git.example/a', 'pw-canary'],
  ])('a remote with %s reaches no key, file, warning or answer', async (_, remote, canary) => {
    const { body, written, warned } = await failingLookups(remote, PR);
    expect(written).not.toContain(canary);
    expect(JSON.stringify(warned)).not.toContain(canary);
    expect(JSON.stringify(body)).not.toContain(canary);
    for (const [fields] of warned)
      expect(fields).toMatchObject({ remote: maskRemoteCredentials(remote) });
  });

  test('a change URL with a token reaches no key, file, warning or answer', async () => {
    const { body, written, warned } = await failingLookups(REMOTE, `${PR}?token=canary-c`);
    expect(written).not.toContain('canary-c');
    expect(JSON.stringify(warned)).not.toContain('canary-c');
    expect(JSON.stringify(body)).not.toContain('canary-c');
    expect(body.changes[0]?.run).toBe('r1');
  });

  test('a failure naming an env secret or an installation token keeps neither', async () => {
    const previous = process.env.GH_ENTERPRISE_TOKEN;
    process.env.GH_ENTERPRISE_TOKEN = 'entsecret123';
    try {
      const { body, written, warned } = await failingLookups(
        REMOTE,
        PR,
        ': failed with entsecret123 and ghs_ABCDEF'
      );
      for (const secret of ['entsecret123', 'ghs_ABCDEF']) {
        expect(written).not.toContain(secret);
        expect(JSON.stringify(warned)).not.toContain(secret);
        expect(body.changes[0]?.reason).not.toContain(secret);
      }
    } finally {
      if (previous === undefined) delete process.env.GH_ENTERPRISE_TOKEN;
      else process.env.GH_ENTERPRISE_TOKEN = previous;
    }
  });

  test('a link the forge answers with keeps no token in the file or the answer', async () => {
    const dir = track(await mkdtemp(join(tmpdir(), 'forge-answers-')));
    const path = join(dir, 'forge-subjects.json');
    const file = forgeAnswerFile(() => path);
    const app = new OpenAPIHono();
    registerForgeRoutes(app, {
      remote: async () => REMOTE,
      deliveredRun: async () => delivered(null),
      changeMergeState: async () => ({
        url: `${PR}?token=canary-f`,
        merged: true,
        mergedAt: MERGED_AT,
        number: 112,
      }),
      viewWorkItem: async number => ({
        number,
        title: 'Linked',
        state: 'open',
        url: `${REMOTE}/issues/5?token=canary-i`,
      }),
      waitMs: 20,
      now: () => NOW,
      answerFile: file,
    });
    // A branch run names no URL: the only URL is the one the forge answers with.
    const res = await app.request('/api/forge/subjects?codebaseId=p&issue=5&branchRun=r1');
    const body = forgeSubjectsResponseSchema.parse(await res.json());
    await file.flush();
    expect(body.changes[0]).toMatchObject({ run: 'r1', merged: true, number: 112 });
    for (const canary of ['canary-f', 'canary-i']) {
      expect(JSON.stringify(body)).not.toContain(canary);
      expect(await readFile(path, 'utf8')).not.toContain(canary);
    }
  });

  test("a credentialed remote's answers are served after a restart without asking again", async () => {
    const CREDENTIALED = 'https://user:tok@github.com/acme/app.git';
    const dir = track(await mkdtemp(join(tmpdir(), 'forge-answers-')));
    const path = join(dir, 'forge-subjects.json');
    const server = (file: ReturnType<typeof forgeAnswerFile>, asked: string[]) => {
      const app = new OpenAPIHono();
      registerForgeRoutes(app, {
        remote: async () => CREDENTIALED,
        deliveredRun: async () => delivered(null),
        changeMergeState: async () => {
          asked.push('change');
          return { url: PR, merged: true, mergedAt: MERGED_AT, number: 112 };
        },
        viewWorkItem: async number => {
          asked.push('issue');
          return { number, title: 'Learned', state: 'open', url: PR };
        },
        waitMs: 20,
        now: () => NOW,
        answerFile: file,
      });
      return app;
    };
    const first = forgeAnswerFile(() => path);
    const before: string[] = [];
    await server(first, before).request(`/api/forge/subjects?codebaseId=p&issue=5&${url}`);
    expect(before.sort()).toEqual(['change', 'issue']);
    await first.flush();

    const after: string[] = [];
    const res = await server(
      forgeAnswerFile(() => path),
      after
    ).request(`/api/forge/subjects?codebaseId=p&issue=5&${url}`);
    const body = forgeSubjectsResponseSchema.parse(await res.json());
    expect(body.issues[0]?.title).toBe('Learned');
    expect(body.changes[0]).toMatchObject({ merged: true, mergedAt: MERGED_AT });
    expect(after).toEqual([]);
  });

  test('remotes that differ only in host case and port keep apart', async () => {
    const remotes: Record<string, string> = {
      upper: 'https://GIT.EXAMPLE:443/o/r.git',
      lower: 'https://git.example/o/r.git',
    };
    const asked: (string | null)[] = [];
    const app = new OpenAPIHono();
    registerForgeRoutes(app, {
      remote: async id => remotes[id],
      deliveredRun: async () => null,
      changeMergeState: async () => ({ url: PR, merged: false, mergedAt: null, number: 112 }),
      viewWorkItem: async (number, remote) => {
        asked.push(remote);
        return { number, title: remote ?? '', state: 'open', url: PR };
      },
      waitMs: 20,
      now: () => NOW,
    });
    for (const id of ['upper', 'lower']) {
      const res = await app.request(`/api/forge/subjects?codebaseId=${id}&issue=5`);
      expect(forgeSubjectsResponseSchema.parse(await res.json()).issues[0]?.title).toBe(
        remotes[id]
      );
    }
    expect(asked).toEqual([remotes.upper, remotes.lower]);
  });

  test('a file that does not parse is an empty cache', async () => {
    const answerFile = await fileWith('{ not json');
    const { read, asked } = appWith({ runs: {}, answerFile });
    expect((await read('issue=5')).body.issues[0]?.title).toBe('Issue 5');
    expect(asked.issues).toBe(1);
  });

  test('keys and entries this server does not know are ignored, the rest kept', async () => {
    const answerFile = await fileWith({
      version: 2,
      written: 'by a newer server',
      issues: {
        [issueKey(REMOTE, 5)]: { value: { ...issue5, labels: ['x'] }, at: NOW, source: 'gh' },
        [issueKey(REMOTE, 6)]: { value: { number: 6, shape: 'unknown' }, at: NOW },
      },
    });
    const { read, asked } = appWith({ runs: {}, now: () => NOW, answerFile });
    const { body } = await read('issue=5&issue=6');
    expect(body.issues.map(entry => entry.title)).toEqual(['Kept title', 'Issue 6']);
    expect(asked.issues).toBe(1);
  });
});

describe('forgeAnswerFile', () => {
  test('the cache schemas hold exactly the forge answers they keep', () => {
    // The schemas restate the forge types for the cache file. Assignment checks only one way,
    // so a field added to a forge type and missing here would be stripped on every load.
    expectTypeOf<z.output<typeof issueEntry>>().toEqualTypeOf<Kept<WorkItemAnswer>>();
    expectTypeOf<z.output<typeof changeEntry>>().toEqualTypeOf<Kept<ChangeMergeState>>();
  });

  test('writes what it learned, failures with their time too, for the next server to load', async () => {
    const dir = track(await mkdtemp(join(tmpdir(), 'forge-answers-')));
    const path = join(dir, 'cache', 'forge-subjects.json');
    const issueAt = (n: number) => issueKey('r', n);
    const change = changeKey('r', PR);
    const first = forgeAnswerFile(() => path);
    await first.load();
    first.issues.set(issueAt(1), {
      value: { number: 1, title: 'One', state: 'open', url: 'u1' },
      at: 7,
    });
    first.issues.set(issueAt(2), { value: { number: 2, unknown: 'not found' }, at: 7 });
    first.changes.set(change, {
      value: { url: PR, merged: false, mergedAt: null, number: 112 },
      at: 8,
    });
    first.changes.set('run:x', {
      value: { url: null, merged: 'unknown', mergedAt: null, number: null, reason: 'down' },
      at: 8,
    });
    first.changed();
    await first.flush();

    const next = forgeAnswerFile(() => path);
    await next.load();
    expect([...next.issues]).toEqual([
      [issueAt(1), { value: { number: 1, title: 'One', state: 'open', url: 'u1' }, at: 7 }],
      [issueAt(2), { value: { number: 2, unknown: 'not found' }, at: 7 }],
    ]);
    expect([...next.changes]).toEqual([
      [change, { value: { url: PR, merged: false, mergedAt: null, number: 112 }, at: 8 }],
      [
        'run:x',
        {
          value: { url: null, merged: 'unknown', mergedAt: null, number: null, reason: 'down' },
          at: 8,
        },
      ],
    ]);
  });
});

describe('keepBounded', () => {
  test('drops the oldest answer past the bound, and an answer kept again counts as new', () => {
    const kept = new Map<string, Kept<string>>();
    keepBounded(kept, 'a', { value: 'a', at: 1 }, 2);
    keepBounded(kept, 'b', { value: 'b', at: 2 }, 2);
    keepBounded(kept, 'a', { value: 'a2', at: 3 }, 2);
    keepBounded(kept, 'c', { value: 'c', at: 4 }, 2);
    expect([...kept.keys()]).toEqual(['a', 'c']);
  });
});

describe('digestKey', () => {
  test('is the sha256 digest of the remote exactly as registered', () => {
    // A stored format: the literal is written out, not computed the way the code computes it.
    expect(digestKey('https://github.com/o/r.git')).toBe(
      'sha256:bc3fbd4dd8dbadfc9793e2a816228cf8fa84d7954992c487a510aced135fecdf'
    );
    expect(digestKey('https://github.com/o/r.git')).toBe(digestKey('https://github.com/o/r.git'));
  });

  test.each([
    ['https://github.com/acme/one@v2.git', 'https://github.com/acme/two@v2.git'],
    ['https://a:1@github.com/acme/app.git', 'https://b:2@github.com/acme/app.git'],
    ['https://GIT.EXAMPLE:443/o/r.git', 'https://git.example/o/r.git'],
    ['git@github.com:acme/app.git', 'deploy@github.com:acme/app.git'],
  ])('%s and %s get distinct keys', (one, other) => {
    expect(digestKey(one)).not.toBe(digestKey(other));
  });

  test.each([
    ['https://tok123@github.com/o/r.git', 'tok123'],
    ['https://github.com/o/r.git?access_token=canary', 'canary'],
  ])('%s holds no readable part of its remote', (remote, secret) => {
    expect(digestKey(remote)).not.toContain(secret);
  });
});
