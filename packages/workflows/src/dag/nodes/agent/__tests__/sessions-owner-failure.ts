import { afterEach, beforeEach, describe, expect, it } from 'bun:test';
import { mkdtemp, readFile, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { removeTempTree } from '@archon/paths/test-utils';
import {
  createMockDeps,
  dagOptions,
  mockClaudeCapabilities,
  mockGetAgentProviderDag,
  mockSendQueryDag,
} from '../../../test-utils';
import { executeDagWorkflow } from '../../../../dag-executor';
import { createFileWorkflowStore } from '../../../../file-store/store';
import { skipFsyncInThisFile } from '../../../../file-store/test-utils';
import { hydrateResumableRun } from '../../../../run-resume';
import { dagNodeSchema } from '../../../../schemas';

type FileStore = Awaited<ReturnType<typeof createFileWorkflowStore>>;
type PersistedEvent = Parameters<FileStore['persistWorkflowEvent']>[0];

/** The deterministic end of a round: counts rounds, and fails once at `failAt`. */
const check = (dependsOn: string[], failAt?: number) => ({
  id: 'check',
  depends_on: dependsOn,
  bash:
    'n=$(( $(cat counter 2>/dev/null || echo 0) + 1 ))\n' +
    (failAt === undefined
      ? ''
      : `if [ $n = ${String(failAt)} ] && [ ! -f failed ]; then touch failed; exit 1; fi\n`) +
    'echo $n > counter',
});

const source = { id: 'source', prompt: 'source' };
const resumer = (id: string, dependsOn: string[] = []) => ({
  id,
  prompt: id,
  context: { resume: 'source' },
  depends_on: dependsOn,
});
/** A group after `source` that runs `rounds` rounds, and `after`, which continues its export. */
const aroundGroup = (body: unknown[], rounds: number) => [
  source,
  {
    id: 'group',
    depends_on: ['source'],
    loop_group: {
      max_iterations: 5,
      until_bash: `test "$(cat counter)" = ${String(rounds)}`,
      nodes: body,
    },
  },
  resumer('after', ['group']),
];

const groupCompletion = (event: PersistedEvent): boolean =>
  event.step_name === 'group' && event.event_type === 'node_completed';

/** Owner sessions across a failure or kill resume of a loop_group (#6809). */
export function registerOwnerFailureResumeTests(): void {
  describe('loop_group owner sessions after a failure resume', () => {
    skipFsyncInThisFile();
    let root: string;
    let calls: { prompt: string; resume: string | undefined }[];
    /** The owner turn (one-based call) that ends in a provider failure. */
    let failOwnerCall: number | undefined;

    beforeEach(async () => {
      root = await mkdtemp(join(tmpdir(), 'owner-failure-'));
      calls = [];
      failOwnerCall = undefined;
      mockSendQueryDag.mockClear();
      mockGetAgentProviderDag.mockClear();
      mockGetAgentProviderDag.mockImplementation(() => ({
        sendQuery: mockSendQueryDag,
        checkCredential: async () => ({ state: 'not_checked' as const, source: 'native' as const }),
        listModels: async () => ({ state: 'unsupported' as const }),
        getType: () => 'claude',
        getCapabilities: mockClaudeCapabilities,
      }));
      // A session is named by the turns it holds, so an interrupted run and an uninterrupted
      // one that continue the same conversations report the same ids.
      mockSendQueryDag.mockImplementation(async function* (prompt, _cwd, resume, options) {
        calls.push({ prompt, resume });
        const turn = resume === undefined ? prompt : `${resume}>${prompt}`;
        const sessionId = resume !== undefined && options?.forkSession === false ? resume : turn;
        if (prompt === 'owner' && callsTo('owner').length === failOwnerCall) {
          yield {
            type: 'result',
            sessionId: `${sessionId}-failed`,
            isError: true,
            errors: ['refused'],
            failure: { class: 'auth', evidence: 'refused' },
          };
          return;
        }
        yield { type: 'agent_message_chunk', text: prompt };
        yield { type: 'result', sessionId, ...(resume !== undefined ? { resumed: true } : {}) };
      });
    });

    afterEach(async () => {
      await removeTempTree(root);
      mockSendQueryDag.mockImplementation(async function* () {
        yield { type: 'agent_message_chunk', text: 'DAG AI response' };
        yield { type: 'result', sessionId: 'dag-session-id' };
      });
    });

    const callsTo = (prompt: string) =>
      calls.filter(call => call.prompt === prompt).map(call => call.resume);

    /** Runs `nodes` in a new directory; `stopAt` loses that record, as a kill before it would. */
    async function start(nodes: unknown[], stopAt?: (event: PersistedEvent) => boolean) {
      calls = [];
      const cwd = await mkdtemp(join(root, 'run-'));
      const storeRoot = join(cwd, 'store');
      const store = await createFileWorkflowStore({ root: storeRoot });
      const created = await store.createWorkflowRun({ workflow_name: 'owners', user_message: '' });
      const run = await store.claimPendingWorkflowRun(created.id, cwd);
      if (!run) throw new Error('Claim failed');
      const workflow = { name: 'owners', nodes: nodes.map(node => dagNodeSchema.parse(node)) };
      if (stopAt) {
        const persist = store.persistWorkflowEvent.bind(store);
        store.persistWorkflowEvent = async event => {
          if (stopAt(event)) throw new Error('store unavailable');
          return persist(event);
        };
      }
      await executeDagWorkflow(
        dagOptions({ deps: createMockDeps(store), cwd, workflowRun: run, workflow })
      ).catch(() => undefined);
      if (stopAt) await store.failWorkflowRun(run.id, 'owner gone');

      const resume = async (): Promise<void> => {
        calls = [];
        const reopened = await createFileWorkflowStore({ root: storeRoot });
        const candidate = await reopened.getWorkflowRun(run.id);
        expect(candidate?.status).toBe('failed');
        const resumed = candidate && (await hydrateResumableRun({ store: reopened }, candidate));
        if (!resumed) throw new Error('Missing resume');
        await executeDagWorkflow({
          ...dagOptions({ deps: createMockDeps(reopened), cwd, workflowRun: run, workflow }),
          ...resumed,
          workflowRun: resumed.preCreatedRun,
        });
      };
      /** The run's status, and its latest record of the top-level group. */
      const outcome = async () => {
        const reopened = await createFileWorkflowStore({ root: storeRoot });
        const group = (await reopened.listWorkflowEvents(run.id))
          .filter(event => event.step_name === 'group' && event.event_type.startsWith('node_'))
          .at(-1);
        return {
          status: (await reopened.getWorkflowRun(run.id))?.status,
          error: group?.data.error,
          dropped: group?.data.session_dropped_branches,
        };
      };
      /** Removes a key from every stored record, as history from a binary before it has none. */
      const stripFromHistory = async (key: string): Promise<void> => {
        const log = join(storeRoot, 'runs', run.id, 'log.jsonl');
        const text = await readFile(log, 'utf8');
        expect(text).toContain(`"${key}"`);
        const strip = (name: string, value: unknown): unknown => (name === key ? undefined : value);
        const lines = text.trim().split('\n');
        await writeFile(
          log,
          lines.map(line => `${JSON.stringify(JSON.parse(line), strip)}\n`).join('')
        );
      };
      return { resume, outcome, stripFromHistory };
    }

    it("forks a named owner's round-two session when round three failed after its turn", async () => {
      const run = await start(aroundGroup([resumer('owner'), check(['owner'], 3)], 4));
      const roundTwo = 'source>owner>owner';
      expect(callsTo('owner')).toEqual(['source', 'source>owner', roundTwo]);

      await run.resume();
      // Round three re-runs whole, so its discarded turn is not in the branch either.
      expect(callsTo('owner')).toEqual([roundTwo, `${roundTwo}>owner`]);
      expect(await run.outcome()).toMatchObject({ status: 'completed' });
    });

    it('never continues an owner attempt that failed in round three', async () => {
      failOwnerCall = 3;
      const run = await start(aroundGroup([resumer('owner'), check(['owner'])], 3));
      expect(callsTo('owner')).toHaveLength(3);
      failOwnerCall = undefined;

      await run.resume();
      expect(callsTo('owner')).toEqual(['source>owner>owner']);
      expect(await run.outcome()).toMatchObject({ status: 'completed' });
    });

    it("continues a context: same node's round-two session in a run without an item", async () => {
      const same = { id: 'owner', prompt: 'owner', context: 'same' };
      failOwnerCall = 3;
      const run = await start([
        source,
        {
          id: 'group',
          depends_on: ['source'],
          loop_group: {
            max_iterations: 5,
            until_bash: 'test "$(cat counter)" = 3',
            nodes: [same, check(['owner'])],
          },
        },
      ]);
      expect(callsTo('owner')).toEqual([undefined, 'owner', 'owner']);
      failOwnerCall = undefined;

      await run.resume();
      expect(callsTo('owner')).toEqual(['owner']);
      expect(await run.outcome()).toMatchObject({ status: 'completed' });
    });

    const joined = [resumer('a'), resumer('b'), resumer('join', ['a', 'b']), check(['join'])];
    const nested = [
      {
        id: 'inner',
        loop_group: {
          max_iterations: 1,
          until_bash: 'true',
          nodes: [resumer('owner'), resumer('second', ['owner'])],
        },
      },
      check(['inner']),
    ];
    for (const [name, body, exported] of [
      ['owners a join resolved', joined, 'source>join>join'],
      ['a nested group', nested, 'source>owner>second'],
    ] as const) {
      it(`exports the same session as an uninterrupted run for ${name}, after a kill`, async () => {
        const whole = await start(aroundGroup([...body], 2));
        expect(callsTo('after')).toEqual([exported]);
        const expected = await whole.outcome();
        expect(expected.status).toBe('completed');

        // Every round finished; only the group's own completion never reached the store.
        const killed = await start(aroundGroup([...body], 2), groupCompletion);
        expect(callsTo('after')).toEqual([]);
        await killed.resume();
        expect(calls).toEqual([{ prompt: 'after', resume: exported }]);
        expect(await killed.outcome()).toEqual(expected);
      });
    }

    for (const [key, body, node] of [
      ['session_record', joined, 'a'],
      ['session_exports', nested, 'inner'],
    ] as const) {
      it(`fails the resume clearly when history lacks ${key}`, async () => {
        const run = await start(aroundGroup([...body], 2), groupCompletion);
        await run.stripFromHistory(key);

        await run.resume();
        const { status, error } = await run.outcome();
        expect(status).toBe('failed');
        expect(error).toContain(
          `Loop group 'group' cannot restore named owner sessions: iteration 1 node '${node}'`
        );
        expect(callsTo('a').concat(callsTo('owner'))).toEqual([]);
      });
    }
  });
}
