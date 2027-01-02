/**
 * Conformance for two Archon homes on one store, run by the SQLite and PostgreSQL integration
 * tests: a run belongs to the home that stored its workflow files, and only that home continues
 * it or says that they are gone. The runs carry real captures; two directories stand in for two
 * machines, and `ARCHON_HOME` says which one acts.
 */
import { expect, onTestFinished, test } from 'bun:test';
import { mkdir, mkdtemp, realpath, rename, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { removeTempTree } from '@archon/paths/test-utils';
import { registerBuiltinProviders } from '@archon/providers/in-process';
import type { IWorkflowEngine } from '@archon/workflows/engine-port';
import {
  finalizeWorkflowSource,
  prepareWorkflowSource,
  preparedWorkflowSourceRecord,
} from '@archon/workflows/run-source';
import { runAttention } from '@archon/workflows/schemas/run-attention';
import type { WorkflowRun } from '@archon/workflows/schemas/workflow-run';
import type { IWorkflowStore } from '@archon/workflows/store';
import { resumeStateRefusal } from '../operations/run-resume-refusal';
import {
  resumeRunContinuation,
  wakeDueWorkflowContinuations,
  type ContinuationAdmission,
} from '../workflows/continuation-resume';
import { createFileWorkflowHost } from '../workflows/file-host';
import { HeadlessPlatform } from '../workflows/headless-platform';
import type { Harness } from './item-asks.conformance';

const ASKED_AT = '2026-01-01T00:00:00.000Z';

type Home = 'a' | 'b';

async function twoHomes(makeHarness: () => Promise<Harness>) {
  const harness = await makeHarness();
  const { store } = harness;
  const previous = process.env.ARCHON_HOME;
  const dir = await realpath(await mkdtemp(join(tmpdir(), 'other-home-runs-')));
  onTestFinished(async () => {
    if (previous === undefined) delete process.env.ARCHON_HOME;
    else process.env.ARCHON_HOME = previous;
    await removeTempTree(dir);
    await harness.close();
  });
  registerBuiltinProviders();
  const project = join(dir, 'project');
  await mkdir(join(project, '.archon', 'workflows'), { recursive: true });
  await writeFile(
    join(project, '.archon', 'workflows', 'deliver.yaml'),
    'name: deliver\ndescription: d\nnodes:\n  - id: work\n    bash: echo hi\n'
  );
  const { deps: fileDeps } = await createFileWorkflowHost(join(dir, 'host'));
  const deps = {
    ...fileDeps,
    store,
    loadConfig: async () => ({
      assistant: 'claude',
      assistants: { claude: {}, codex: {} },
      commands: {},
      defaults: { loadDefaultCommands: false, loadDefaultWorkflows: false },
    }),
  };
  const use = (home: Home): void => {
    process.env.ARCHON_HOME = join(dir, home);
  };
  /** Claims the run through the store, as the engine does, and executes nothing. */
  const engine: Pick<IWorkflowEngine, 'resume'> = {
    resume: async ({ run, cursor }) => {
      const resumed = await store.resumeWorkflowRun(run.id, cursor);
      return {
        runId: resumed.id,
        settled: Promise.resolve({ success: true, workflowRunId: resumed.id }),
      };
    },
  };
  const resume = (
    run: Pick<WorkflowRun, 'id'>,
    cursor?: Parameters<typeof resumeRunContinuation>[3]
  ): Promise<ContinuationAdmission> =>
    resumeRunContinuation(
      { deps, engine: engine as IWorkflowEngine },
      run.id,
      async () => ({ kind: 'ready', platform: new HeadlessPlatform(), conversationId: run.id }),
      cursor
    );
  const read = async (id: string): Promise<WorkflowRun> => {
    const run = await store.getWorkflowRun(id);
    if (run === null) throw new Error(`no run ${id}`);
    return run;
  };
  return {
    dialect: harness.db.dialect,
    read,
    resume: async (home: Home, id: string) => {
      use(home);
      return resume({ id });
    },
    /** What one wake pass of `home` reports, by run. */
    pass: async (home: Home, now = new Date()) => {
      use(home);
      const outcomes = await wakeDueWorkflowContinuations(store, now, resume);
      return Object.fromEntries(outcomes.map(({ runId, kind }) => [runId, kind]));
    },
    /** Run `act` while home A's folder cannot be reached, as from another machine. */
    withoutHomeA: async <T>(act: () => Promise<T>): Promise<T> => {
      await rename(join(dir, 'a'), join(dir, 'a-elsewhere'));
      try {
        return await act();
      } finally {
        await rename(join(dir, 'a-elsewhere'), join(dir, 'a'));
      }
    },
    /** A run home A started, last on host `machine-a`, paused at a question that is answered. */
    pausedOnA: async ({
      deadlineAt,
      homeless = false,
    }: {
      deadlineAt?: string;
      homeless?: boolean;
    } = {}): Promise<{ id: string; root: string }> => {
      use('a');
      const prepared = await prepareWorkflowSource(deps, { sourceRoot: project });
      const { home_id: home, ...record } = preparedWorkflowSourceRecord(
        await finalizeWorkflowSource(deps, prepared, { cwd: project }),
        {}
      );
      const { id } = await store.createWorkflowRun({
        id: prepared.runId,
        workflow_name: 'deliver',
        user_message: '',
        working_path: project,
      });
      await store.claimPendingWorkflowRun(id);
      await store.updateWorkflowRun(id, {
        metadata: {
          workflow_source: homeless ? record : { ...record, home_id: home },
          execution_owner: { host: 'machine-a', pid: 1 },
        },
      });
      await pauseAtQuestion(store, id, deadlineAt);
      return { id, root: record.root };
    },
  };
}

/** Pause run `id` at a question: answered, or unanswered and due at `deadlineAt`. */
async function pauseAtQuestion(
  store: IWorkflowStore,
  id: string,
  deadlineAt: string | undefined
): Promise<void> {
  await store.pauseWorkflowRunForWait(
    id,
    {
      owner: 'node',
      nodeId: 'ask',
      kind: 'attention',
      waitingSince: ASKED_AT,
      message: 'Which base?',
      pauseId: 'ask-1',
      form: 'select',
      options: [{ id: 'main' }, { id: 'dev' }],
      ...(deadlineAt === undefined ? {} : { deadlineAt }),
    },
    { kind: 'started', stepName: 'ask' }
  );
  if (deadlineAt !== undefined) return;
  const { answered } = await store.answerAttentionWait(id, {
    pauseId: 'ask-1',
    answer: { decision: 'main', text: '' },
    answeredVia: 'cli',
    answeredAt: ASKED_AT,
  });
  expect(answered).toBe(true);
}

/** The refusal an operator's resume got, as the `runResume` operation returns it. */
function refusalOf(admission: ContinuationAdmission) {
  if (admission.kind !== 'refused') throw new Error(`the resume was ${admission.kind}`);
  return resumeStateRefusal(admission.refusal);
}

export function describeSqlOtherHomeRunConformance(makeHarness: () => Promise<Harness>): void {
  test.each(['hidden from', 'readable by'])(
    "a wake pass leaves another home's run alone, with its files %s this home, and its own home continues it at once",
    async files => {
      const homes = await twoHomes(makeHarness);
      const { id } = await homes.pausedOnA();
      const before = await homes.read(id);
      const now = new Date();
      const passOfB = () => homes.pass('b', now);
      expect(await (files === 'hidden from' ? homes.withoutHomeA(passOfB) : passOfB())).toEqual({});
      expect(await homes.read(id)).toEqual(before);
      expect(await homes.pass('a', now)).toEqual({ [id]: 'accepted' });
    }
  );

  test("a question past its deadline is expired by its run's own home", async () => {
    const homes = await twoHomes(makeHarness);
    const { id } = await homes.pausedOnA({ deadlineAt: '2026-01-02T00:00:00.000Z' });
    const before = await homes.read(id);
    expect(await homes.pass('b')).toEqual({});
    expect(await homes.read(id)).toEqual(before);
    expect(await homes.pass('a')).toEqual({ [id]: 'accepted' });
  });

  test("a resume of another home's run names its host and changes nothing", async () => {
    const homes = await twoHomes(makeHarness);
    const { id } = await homes.pausedOnA();
    const before = await homes.read(id);
    const refused = refusalOf(await homes.withoutHomeA(() => homes.resume('b', id)));
    expect(refused).toMatchObject({ code: 'other_home', host: 'machine-a' });
    expect(await homes.read(id)).toEqual(before);
  });

  test.each(['wake', 'resume'] as const)(
    'files deleted in the home that stored them fail the run on a %s there',
    async how => {
      const homes = await twoHomes(makeHarness);
      const { id, root } = await homes.pausedOnA();
      await rm(root);
      if (how === 'wake') expect(await homes.pass('a')).toEqual({ [id]: 'failed' });
      else expect(refusalOf(await homes.resume('a', id)).code).toBe('source_unavailable');
      const { status, metadata } = await homes.read(id);
      expect(status).toBe('failed');
      expect(metadata.stop_reason).toEqual({ reason: 'source_unavailable' });
    }
  );

  test('missing files of a run that names no home fail it only where no other home can have them', async () => {
    const homes = await twoHomes(makeHarness);
    // From the database, not from the store's own answer, which is under test.
    const shared = homes.dialect === 'postgres';
    const { id } = await homes.pausedOnA({ homeless: true });
    const now = new Date();
    await homes.withoutHomeA(async () => {
      if (!shared) {
        expect(await homes.pass('b', now)).toEqual({ [id]: 'failed' });
        expect((await homes.read(id)).status).toBe('failed');
        return;
      }
      expect(await homes.pass('b', now)).toEqual({ [id]: 'source_home_unknown' });
      expect(runAttention(await homes.read(id))).toMatchObject({
        kind: 'unreadable',
        reason: 'source_home_unknown',
      });
      // Said once: a later pass here leaves it to the machine that has the files.
      expect(await homes.pass('b', now)).toEqual({});
      expect(refusalOf(await homes.resume('b', id)).code).toBe('source_home_unknown');
    });
    if (shared) expect(await homes.pass('a', now)).toEqual({ [id]: 'accepted' });
  });
}
