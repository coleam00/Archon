import { expect, test } from 'bun:test';
import {
  liveUsageLimits,
  nextUsageLimitReset,
  NO_STORED_CREDENTIALS,
  releasedUsageLimitRuns,
  usageLimitHolder,
  type CredentialChoice,
  type CredentialChoiceReader,
  type UsageLimit,
} from './provider-usage-limits';
import { type PreparedWorkflowLaunch } from './schemas/resource-start';
import { START_PROVIDERS_METADATA_KEY } from './schemas/prepared-launch';
import type { NodeCredential } from './schemas/node-execution';
import type { WorkflowRun } from './schemas/workflow-run';

const now = Date.parse('2026-12-08T12:00:00.000Z');

function limited(
  id: string,
  resumeAt: string,
  status: WorkflowRun['status'] = 'paused',
  codebaseId: string | null = null
) {
  return {
    id,
    status,
    codebase_id: codebaseId,
    metadata: {
      wait: {
        owner: 'node',
        nodeId: 'implement',
        kind: 'quota',
        pauseId: `${id}-limit`,
        waitingSince: '2026-12-08T11:00:00.000Z',
        resumeAt,
      },
    },
  } satisfies Pick<WorkflowRun, 'id' | 'status' | 'metadata' | 'codebase_id'>;
}

/**
 * Each run's waiting node failed on the provider `providers` names for it, with the credential
 * `credentials` names. A failure that names no provider still says in its text which provider
 * limited it: only the recorded provider counts.
 */
const failures =
  (
    providers: Record<string, string | undefined>,
    credentials: Record<string, NodeCredential> = {}
  ) =>
  async (ids: readonly string[]) =>
    new Map(
      ids.map(id => {
        const provider = providers[id];
        const credential = credentials[id];
        return [
          id,
          [
            {
              step_name: 'implement',
              data:
                provider === undefined
                  ? { error: 'Claude usage limit reached' }
                  : { provider, ...(credential ? { binding: { provider, credential } } : {}) },
            },
          ],
        ] as const;
      })
    );

const named = (name: string): NodeCredential => ({ vendor: 'anthropic', source: 'archon', name });
const native: NodeCredential = { vendor: 'anthropic', source: 'native' };

/** The install chooses `install`; project `client` chooses `project` when it is set. */
const defaults =
  (install: CredentialChoice, project?: CredentialChoice): CredentialChoiceReader =>
  codebaseId =>
    codebaseId === 'client' && project !== undefined ? project : install;

test('a provider is limited until the latest reset of a run waiting for it', async () => {
  const { limits } = await liveUsageLimits(
    [
      limited('early', '2026-12-08T13:00:00.000Z'),
      limited('late', '2026-12-08T15:00:00.000Z'),
      limited('codex', '2026-12-08T14:00:00.000Z'),
    ],
    now,
    failures({ early: 'claude', late: 'claude', codex: 'codex' }),
    NO_STORED_CREDENTIALS
  );
  expect(limits.map(limit => [limit.provider, limit.runId])).toEqual([
    ['claude', 'early'],
    ['claude', 'late'],
    ['codex', 'codex'],
  ]);
});

test('a passed reset, a run no longer paused or a failure naming no provider limits nothing', async () => {
  let read = false;
  expect(
    (
      await liveUsageLimits(
        [
          limited('passed', '2026-12-08T11:30:00.000Z'),
          limited('resumed', '2026-12-08T15:00:00.000Z', 'running'),
        ],
        now,
        async () => {
          read = true;
          return new Map();
        },
        NO_STORED_CREDENTIALS
      )
    ).limits
  ).toEqual([]);
  // No run waits, so no failure is read.
  expect(read).toBe(false);
  expect(
    (
      await liveUsageLimits(
        [limited('unnamed', '2026-12-08T15:00:00.000Z')],
        now,
        failures({ unnamed: undefined }),
        NO_STORED_CREDENTIALS
      )
    ).limits
  ).toEqual([]);
});

test('a switch releases a limit only when its run would spend another credential', async () => {
  const runs = [
    limited('on-work', '2026-12-08T15:00:00.000Z'),
    limited('client-on-work', '2026-12-08T15:00:00.000Z', 'paused', 'client'),
    limited('on-login', '2026-12-08T15:00:00.000Z'),
    limited('unrecorded', '2026-12-08T15:00:00.000Z'),
  ];
  const read = failures(
    { 'on-work': 'claude', 'client-on-work': 'claude', 'on-login': 'claude', unrecorded: 'claude' },
    { 'on-work': named('work'), 'client-on-work': named('work'), 'on-login': native }
  );
  const released = (choices: CredentialChoiceReader) =>
    releasedUsageLimitRuns(runs, now, read, choices).then(ids => [...ids].sort());

  // Nothing switched: every limit still binds.
  expect(await released(defaults({ kind: 'named', name: 'work' }))).toEqual(['on-login']);
  expect(await released(NO_STORED_CREDENTIALS)).toEqual(['client-on-work', 'on-work']);
  // The install moves to `personal`; the project that keeps `work` stays limited. A limit
  // whose credential was never recorded is released by nothing.
  expect(
    await released(defaults({ kind: 'named', name: 'personal' }, { kind: 'named', name: 'work' }))
  ).toEqual(['on-login', 'on-work']);
  // A default naming a removed credential is no switch.
  expect(await released(defaults({ kind: 'refused' }))).toEqual([]);
  // The live limits are the ones no switch released.
  const { limits } = await liveUsageLimits(
    runs,
    now,
    read,
    defaults({ kind: 'named', name: 'personal' }, { kind: 'named', name: 'work' })
  );
  expect(limits.map(limit => limit.runId).sort()).toEqual(['client-on-work', 'unrecorded']);
});

test('a start is held by a limit on a provider it records whose credential its project spends, the latest reset first', () => {
  const launch = (providers?: string[], codebaseId = 'codebase'): PreparedWorkflowLaunch => ({
    version: 2,
    run: {
      id: crypto.randomUUID(),
      workflow_name: 'build',
      codebase_id: codebaseId,
      user_message: '',
      metadata: providers === undefined ? {} : { [START_PROVIDERS_METADATA_KEY]: providers },
    },
    execution: { cwd: '/project', conversationId: 'conversation', isolation: { kind: 'in-place' } },
  });
  const limit = (
    provider: string,
    runId: string,
    resumeAt: string,
    credential?: NodeCredential
  ): UsageLimit => ({
    provider,
    runId,
    codebaseId: null,
    resumeAt,
    ...(credential ? { credential } : {}),
  });
  const unrecorded = {
    limits: [
      limit('claude', 'a', '2026-12-08T15:00:00.000Z'),
      limit('codex', 'b', '2026-12-08T16:00:00.000Z'),
    ],
    choices: NO_STORED_CREDENTIALS,
  };
  expect(usageLimitHolder(unrecorded, launch(['claude', 'codex']))?.runId).toBe('b');
  expect(usageLimitHolder(unrecorded, launch(['claude']))?.runId).toBe('a');
  expect(usageLimitHolder(unrecorded, launch(['pi']))).toBeUndefined();
  expect(usageLimitHolder(unrecorded, launch())).toBeUndefined();

  // Two credentials of one vendor are limited; the install spends `personal`, project
  // `client` keeps `work`.
  const credentials = {
    limits: [
      limit('claude', 'work-run', '2026-12-08T15:00:00.000Z', named('work')),
      limit('claude', 'personal-run', '2026-12-08T14:00:00.000Z', named('personal')),
    ],
    choices: defaults({ kind: 'named', name: 'personal' }, { kind: 'named', name: 'work' }),
  };
  expect(usageLimitHolder(credentials, launch(['claude']))?.runId).toBe('personal-run');
  expect(usageLimitHolder(credentials, launch(['claude'], 'client'))?.runId).toBe('work-run');
  // A project that spends a credential no limit names is not held.
  expect(
    usageLimitHolder(
      { ...credentials, choices: defaults({ kind: 'named', name: 'spare' }) },
      launch(['claude'])
    )
  ).toBeUndefined();
});

test("the next usage-limit reset is the earliest held wait's, past resets and other runs aside", () => {
  const attention = {
    ...limited('asking', '2026-12-08T12:01:00.000Z'),
    metadata: { wait: { ...limited('asking', '').metadata.wait, kind: 'attention' } },
  };
  expect(
    nextUsageLimitReset(
      [
        limited('later', '2026-12-08T14:00:00.000Z'),
        limited('sooner', '2026-12-08T13:00:00.000Z'),
        limited('past', '2026-12-08T11:30:00.000Z'),
        limited('running', '2026-12-08T12:05:00.000Z', 'running'),
        attention,
      ],
      now
    )
  ).toBe(Date.parse('2026-12-08T13:00:00.000Z'));
  expect(nextUsageLimitReset([limited('past', '2026-12-08T11:30:00.000Z')], now)).toBeUndefined();
});
