import {
  GIT_CREDENTIAL_ENV_KEY,
  GIT_CREDENTIAL_PORT_ENV,
  GITHUB_APP_REPO_ENV,
  GITHUB_APP_URL_ENV,
  RUN_GITHUB_IDENTITY_HANDOFF_ENV,
} from '@archon/paths/github-token-env';
import { AppNotInstalledError, type IGitHubAppAuthProvider } from '@archon/core';
import { registerGitHubAppAuthProvider } from '@archon/core/github-auth/process-app';
import { beforeEach, describe, expect, spyOn, test } from 'bun:test';
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { tmpdir } from 'node:os';
import { getPluginsPath } from '@archon/paths';
import { trackTempRoots } from '@archon/paths/test-utils';
import { sourceForgePlugins } from '@archon/forge/host-plugins';
import * as connection from '@archon/core/db/connection';
import * as workflowEvents from '@archon/core/db/workflow-events';
import { renderHelp } from '../help';
import { loadCliEnv } from '../load-cli-env';
import { forgeCommand } from './forge';
import { dispatchForge, type ForgeOperationAudit } from '@archon/forge/dispatch';
import {
  contentDigest,
  forgeAuditResponse,
  type ForgeMutationFailure,
  type ForgeRequest,
  type ForgeResponse,
} from '@archon/forge/operations';
import { cliForgeResponseSchema, type CliForgeResponse } from '@archon/forge';

/** What a dispatch of `request` returns when the plugin answered `response`. */
function dispatched(
  request: ForgeRequest,
  response: ForgeResponse,
  target: ForgeOperationAudit['target'] = null,
  plugin: { name: string; version: string } | null = null
): Awaited<ReturnType<typeof dispatchForge>> {
  return {
    response,
    plugin,
    audit: {
      operationId: request.operationId,
      operation: request.op,
      target,
      plugin,
      result: forgeAuditResponse(response),
      retries: 0,
      durationMs: 1,
    },
  };
}

test('local resolve does not discover plugins and emits no-forge JSON', async () => {
  const output: unknown[] = [];
  const code = await forgeCommand(
    'resolve',
    { data: '{"remote":null}' },
    {
      readConfig: async () => ({
        plugins: [{ plugin: 'broken', command: join(tmpdir(), 'missing-forge.exe') }],
      }),
      write: async value => {
        output.push(value);
      },
      env: {},
    }
  );
  expect(code).toBe(0);
  expect(output[0]).toMatchObject({
    ok: true,
    result: { op: 'resolve', value: { forge: 'none' } },
  });
});

test('records qualified target and evaluated revision through the host audit', async () => {
  const observed: unknown[] = [];
  const ref = { repo: { host: 'forge.example', path: 'group/team/repo' }, number: 42 };
  const code = await forgeCommand(
    'checks',
    { data: JSON.stringify({ ref }) },
    {
      readConfig: async () => ({}),
      env: { WORKFLOW_ID: 'run-42' },
      dispatch: async request => {
        const response: ForgeResponse = {
          operationId: request.operationId,
          ok: true,
          result: {
            op: 'checks.state',
            value: {
              ref,
              revision: 'opaque-full-object-id',
              units: [],
              required: null,
              summary: {
                state: 'none',
                counts: { total: 0, green: 0, red: 0, pending: 0, gated: 0, unknown: 0 },
              },
            },
          },
        };
        return dispatched(request, response, ref, { name: 'test', version: '1' });
      },
      audit: async (audit, runId) => {
        observed.push({ audit, runId });
      },
      write: async value => {
        observed.push(value);
      },
    }
  );
  expect(code).toBe(0);
  expect(observed[0]).toMatchObject({
    runId: 'run-42',
    audit: { target: ref, result: { result: { value: { revision: 'opaque-full-object-id' } } } },
  });
});

test("a body the forge stored differently is said on the envelope and in the run's audit", async () => {
  const observed: unknown[] = [];
  const ref = { repo: { host: 'forge.example', path: 'team/repo' }, number: 7 };
  const code = await forgeCommand(
    'pr.edit',
    { data: JSON.stringify({ ref, headRevision: 'headsha', body: 'text  ' }) },
    {
      readConfig: async () => ({}),
      env: { WORKFLOW_ID: 'run-7' },
      dispatch: async request => {
        const result = dispatched(request, {
          operationId: request.operationId,
          ok: true,
          result: {
            op: 'pr.edit',
            value: {
              target: ref,
              outcome: 'applied',
              changed: true,
              pr: {
                schemaVersion: 1,
                ...ref,
                url: 'https://forge.example/team/repo/pull/7',
                head: 'feature',
                base: 'dev',
                is_draft: false,
                state: 'open',
                head_repo: ref.repo,
                head_revision: 'headsha',
                base_revision: null,
                maintainer_can_modify: null,
              },
              titleDigest: contentDigest('the stored title'),
              bodyDigest: contentDigest('the stored body'),
            },
          },
        });
        return { ...result, audit: { ...result.audit, bodyStored: 'differently' } };
      },
      audit: async audit => {
        observed.push(audit);
      },
      write: async value => {
        observed.push(value);
      },
    }
  );
  expect(code).toBe(0);
  expect(observed).toMatchObject([
    { bodyStored: 'differently' },
    { ok: true, bodyStored: 'differently', result: { op: 'pr.edit' } },
  ]);
});

test.each([
  { answer: 'applied', ok: true },
  { answer: 'failed', ok: false },
])('a write whose text was masked says so on the $answer answer', async ({ ok }) => {
  const output: unknown[] = [];
  const ref = { repo: { host: 'forge.example', path: 'team/repo' }, number: 7 };
  const comment = {
    ref,
    id: '1',
    url: 'https://forge.example/c/1',
    bodyDigest: contentDigest('x'),
  };
  await forgeCommand(
    'pr.thread.reply',
    { data: JSON.stringify({ ref, thread: 't', body: 'text' }) },
    {
      readConfig: async () => ({}),
      env: {},
      dispatch: async request => {
        const { operationId } = request;
        const target = ref;
        const result = dispatched(
          request,
          ok
            ? {
                operationId,
                ok,
                result: {
                  op: 'pr.thread.reply',
                  value: { target, outcome: 'applied', changed: true, thread: 't', comment },
                },
              }
            : {
                operationId,
                ok,
                error: { kind: 'forge_error', message: 'read back differently' },
                mutation: {
                  op: 'pr.thread.reply',
                  target,
                  outcome: 'verification_failed',
                  leaveBehind: 'a reply',
                },
              }
        );
        return { ...result, audit: { ...result.audit, textMasked: true } };
      },
      write: async value => {
        output.push(value);
      },
    }
  );
  expect(output).toMatchObject([{ ok, textMasked: true }]);
});

test('audit failure retains the known result and returns a distinct nonzero exit', async () => {
  const output: unknown[] = [];
  const code = await forgeCommand(
    'resolve',
    { data: '{"remote":null}' },
    {
      readConfig: async () => ({}),
      env: { WORKFLOW_ID: 'missing-run' },
      audit: async () => {
        throw new Error('unavailable');
      },
      write: async value => {
        output.push(value);
      },
    }
  );
  expect(code).toBe(2);
  expect(output[0]).toMatchObject({ ok: true, result: { value: { forge: 'none' } } });
});

const resolvedNone = (request: ForgeRequest) =>
  dispatched(request, {
    operationId: request.operationId,
    ok: true,
    result: { op: 'resolve', value: { kind: 'none', forge: 'none' } },
  });

test('the CLI does not inject a built-in producer into explicit plugin configuration', async () => {
  let configured: unknown;
  await forgeCommand(
    'resolve',
    { data: '{"remote":null}' },
    {
      readConfig: async () => ({ pluginDirs: [tmpdir()], scanPath: false }),
      dispatch: async (request, options) => {
        configured = options?.config;
        return resolvedNone(request);
      },
      write: async () => {},
      env: {},
    }
  );
  expect(configured).toEqual({ plugins: [], hosts: {}, pluginDirs: [tmpdir()], scanPath: false });
});

test('uses trusted discovery/runtime values while retaining repo credential values', async () => {
  let dispatchedOptions:
    | { env?: NodeJS.ProcessEnv; credentialEnv?: NodeJS.ProcessEnv; pluginsDir?: string }
    | undefined;
  await forgeCommand(
    'resolve',
    { data: '{"remote":null}', trustedEnv: { ARCHON_HOME: '/trusted', PATH: '/trusted/bin' } },
    {
      readConfig: async () => ({}),
      dispatch: async (request, options) => {
        dispatchedOptions = options;
        return resolvedNone(request);
      },
      write: async () => {},
      env: {
        ARCHON_HOME: '/repo-controlled',
        PATH: '/repo-controlled/bin',
        REPO_SELECTED_TOKEN: 'repo-credential',
      },
    }
  );

  expect(dispatchedOptions).toMatchObject({
    env: { ARCHON_HOME: '/trusted', PATH: '/trusted/bin' },
    // The trusted home as the engine resolves it.
    pluginsDir: getPluginsPath(resolve('/trusted')),
    credentialEnv: {
      ARCHON_HOME: '/repo-controlled',
      PATH: '/repo-controlled/bin',
      REPO_SELECTED_TOKEN: 'repo-credential',
    },
  });
});

const trackTempRoot = trackTempRoots();

test('reads an authored request from a file so no body reaches argv', async () => {
  const directory = trackTempRoot(mkdtempSync(join(tmpdir(), 'archon-forge-cli-')));
  const path = join(directory, 'request.json');
  const body = 'A pull request body\nwith authored prose';
  const repo = { host: 'forge.example', path: 'a/b' };
  writeFileSync(path, JSON.stringify({ ref: { repo, number: 4 }, headRevision: 'headsha', body }));
  let received: ForgeRequest | undefined;
  const output: unknown[] = [];
  const code = await forgeCommand(
    'pr.edit',
    { dataFile: { path, cwd: directory } },
    {
      readConfig: async () => ({}),
      dispatch: async request => {
        received = request;
        return dispatched(request, {
          operationId: request.operationId,
          ok: true,
          result: {
            op: 'pr.edit',
            value: {
              target: { repo, number: 4 },
              outcome: 'applied',
              changed: true,
              pr: {
                schemaVersion: 1,
                repo,
                number: 4,
                url: 'https://forge.example/a/b/pull/4',
                head: 'feature',
                base: 'dev',
                is_draft: false,
                state: 'open',
                head_repo: repo,
                head_revision: 'headsha',
                base_revision: 'basesha',
                maintainer_can_modify: null,
              },
              titleDigest: contentDigest('the stored title'),
              bodyDigest: contentDigest('the stored body'),
            },
          },
        });
      },
      write: async value => {
        output.push(value);
      },
      env: {},
    }
  );
  expect(code).toBe(0);
  expect(received).toMatchObject({ op: 'pr.edit', body });
  expect(output[0]).toMatchObject({ ok: true, result: { op: 'pr.edit' } });
});

/** A help template with only its target filled: every other value is a bare placeholder. */
function partlyFilledHelpTemplate(): string {
  const line = renderHelp('forge', 'workitem.edit-body')
    .split('\n')
    .find(l => l.includes("archon forge workitem.edit-body --data '"));
  const template = (line ?? '').slice((line ?? '').indexOf("'") + 1, -1);
  const partial = template
    .replace('<host>', '"forge.example"')
    .replace('<path>', '"a/b"')
    .replace('<number: integer>', '4');
  expect(partial).toContain('<body>');
  return partial;
}

test.each([
  ['data that is not JSON', 'checks', { data: '{secret' }],
  [
    'two request sources',
    'pr.ready',
    {
      data: '{"ref":{"repo":{"host":"a","path":"a/b"},"number":1}}',
      dataFile: { path: '/nowhere.json', cwd: '/' },
    },
  ],
  [
    'an invalid mutation request',
    'pr.ready',
    { data: '{"ref":{"repo":{"host":"forge.example","path":"a/b"},"number":0}}' },
  ],
  ['a help template left partly unfilled', 'workitem.edit-body', 'help-template'],
] as const)(
  'refuses %s before dispatch, as no mutation, without echoing it',
  async (_case, op, options) => {
    const output: unknown[] = [];
    let dispatchCalled = false;
    const code = await forgeCommand(
      op,
      options === 'help-template' ? { data: partlyFilledHelpTemplate() } : options,
      {
        readConfig: async () => ({}),
        dispatch: async () => {
          dispatchCalled = true;
          throw new Error('must not dispatch');
        },
        write: async value => {
          output.push(value);
        },
        env: {},
      }
    );
    expect(code).toBe(1);
    expect(dispatchCalled).toBe(false);
    expect(output[0]).toMatchObject({ ok: false, error: { kind: 'invalid_request' } });
    expect(output[0]).not.toHaveProperty('mutation');
    expect(JSON.stringify(output)).not.toContain('secret');
  }
);

test('a dispatch that throws leaves a mutation unknown, never refused', async () => {
  const output: unknown[] = [];
  const request = {
    ref: { repo: { host: 'forge.example', path: 'a/b' }, number: 9 },
    marker: '<!-- archon-review-report -->',
    body: '<!-- archon-review-report -->\nreport',
  };
  const code = await forgeCommand(
    'comment.upsert',
    { data: JSON.stringify(request) },
    {
      readConfig: async () => ({}),
      dispatch: async () => {
        throw new Error('the dispatcher fell over');
      },
      write: async value => {
        output.push(value);
      },
      env: {},
    }
  );
  expect(code).toBe(1);
  expect(output[0]).toMatchObject({
    ok: false,
    error: { kind: 'process_failed' },
    mutation: { op: 'comment.upsert', target: request.ref, outcome: 'outcome_unknown' },
  });
  // The authored report never travels back out through the failure envelope.
  expect(JSON.stringify(output[0])).not.toContain('report');
});

test('a refused request names the fields the schema refused, not their values', async () => {
  const output: unknown[] = [];
  const unit = { kind: 'check', id: 'job-secret-id', name: 'e2e' };
  const code = await forgeCommand(
    'checks.rerun',
    {
      data: JSON.stringify({
        ref: { repo: { host: 'forge.example', path: 'a/b' }, number: 9 },
        revision: 'head',
        // A bare check unit, where the request takes `{unit, rerun}` entries.
        units: [unit],
      }),
    },
    {
      readConfig: async () => ({}),
      dispatch: async () => {
        throw new Error('must not dispatch');
      },
      write: async value => {
        output.push(value);
      },
      env: {},
    }
  );
  expect(code).toBe(1);
  const { error } = output[0] as { error: { kind: string; message: string } };
  expect(error.kind).toBe('invalid_request');
  expect(error.message).toContain('units.0.unit');
  expect(error.message).toContain('units.0.rerun');
  expect(error.message).not.toContain(unit.id);
});

test('new work-item mutations use file requests and record content-free verified audits', async () => {
  const repo = { host: 'forge.example', path: 'a/b' };
  const ref = { repo, number: 4 };
  const marker = '<!-- private marker -->';
  const requests = [
    {
      op: 'workitem.create',
      repo,
      title: 'Private title',
      body: `${marker}\nPrivate body`,
      marker,
    },
    { op: 'workitem.labels.set', ref, labels: ['a', 'b'] },
    {
      op: 'repo.label.ensure',
      repo,
      name: 'label',
      color: 'ABCDEF',
      description: 'Private description',
    },
  ];
  const directory = trackTempRoot(mkdtempSync(join(tmpdir(), 'archon-forge-workitem-cli-')));
  for (const request of requests) {
    const path = join(directory, 'request.json');
    writeFileSync(path, JSON.stringify(request));
    const output: unknown[] = [];
    const audits: unknown[] = [];
    const code = await forgeCommand(
      request.op,
      { dataFile: { path, cwd: directory } },
      {
        readConfig: async () => ({
          scanPath: false,
          plugins: [
            {
              plugin: 'mutator',
              command: process.execPath,
              args: [join(import.meta.dir, '../../../forge/src/fixtures/mutation-plugin.ts')],
            },
          ],
        }),
        // Real discovery runs here, so it scans this home and never the developer's.
        env: { HOME: directory, ARCHON_HOME: directory, WORKFLOW_ID: 'workitems-run' },
        write: async value => {
          output.push(value);
        },
        audit: async value => {
          audits.push(value);
        },
      }
    );
    expect(code).toBe(0);
    expect(output[0]).toMatchObject({
      ok: true,
      result: { op: request.op, value: { outcome: 'applied' } },
    });
    expect(audits[0]).toMatchObject({ operation: request.op, target: request.ref ?? repo });
    for (const secret of ['Private title', 'Private body', 'Private description', marker])
      expect(JSON.stringify(audits)).not.toContain(secret);
  }
});

describe('a merge the forge refused as rate limited', () => {
  const ref = { repo: { host: 'forge.example', path: 'a/b' }, number: 42 };
  const retryAt = '2099-01-01T00:00:00.000Z';
  const node = JSON.stringify({ runId: 'limited-run', path: 'land' });
  /**
   * `archon forge pr.merge` against a plugin that refuses the first merge as rate limited.
   * Without `audit`, the real persistAudit writes through a spied persistWorkflowEvent, so
   * what the run stores is what is checked; the wait records what was stored before it. With
   * `signalAt`, the real wait runs and the process receives SIGTERM at that point: while the
   * refused attempt is being stored, or once the wait is announced. `process.emit` stands for
   * the signal, so a call that does not listen sleeps on instead of ending the test process.
   */
  async function merge(
    env: NodeJS.ProcessEnv,
    notice: (input: {
      runId: string;
      node: string | null;
      text: string;
    }) => Promise<void> = async input => {
      notices.push(input);
    },
    signalAt?: 'recording' | 'announced'
  ) {
    const directory = trackTempRoot(mkdtempSync(join(tmpdir(), 'archon-forge-limit-cli-')));
    const calls = join(directory, 'calls');
    const output: unknown[] = [];
    const stored: { data?: Record<string, unknown> }[] = [];
    const storedBeforeWait: number[] = [];
    const noticedBeforeWait: number[] = [];
    const waits: number[] = [];
    const persist = spyOn(workflowEvents, 'persistWorkflowEvent').mockImplementation(
      async event => {
        stored.push(event as { data?: Record<string, unknown> });
        if (signalAt === 'recording' && stored.length === 1) process.emit('SIGTERM');
      }
    );
    const close = spyOn(connection, 'closeDatabase').mockImplementation(async () => {});
    const stderr: string[] = [];
    const errors = spyOn(process.stderr, 'write').mockImplementation(chunk => {
      stderr.push(String(chunk));
      // A real wait has begun once its announcement is written: stop it as a shell tool would.
      if (signalAt === 'announced' && stderr.length === 1)
        setTimeout(() => process.emit('SIGTERM'), 0);
      return true;
    });
    try {
      const code = await forgeCommand(
        'pr.merge',
        { data: JSON.stringify({ ref, method: 'squash', conditions: { head: 'headsha' } }) },
        {
          readConfig: async () => ({
            scanPath: false,
            plugins: [
              {
                plugin: 'mutator',
                command: process.execPath,
                args: [
                  join(import.meta.dir, '../../../forge/src/fixtures/mutation-plugin.ts'),
                  ...['--mode', 'temporary', '--calls', calls, '--fail', '1'],
                  ...['--kind', 'rate_limited', '--outcome', 'refused', '--retry-at', retryAt],
                ],
              },
            ],
          }),
          // The real dispatch, with a clock that puts the reset 30 minutes ahead and no sleep.
          dispatch: (request, options) =>
            dispatchForge(request, {
              ...options,
              now: () => Date.parse(retryAt) - 30 * 60_000,
              ...(signalAt || !options?.waitForLimit
                ? {}
                : {
                    waitForLimit: async (ms: number) => {
                      waits.push(ms);
                      storedBeforeWait.push(stored.length);
                      noticedBeforeWait.push(notices.length);
                      return 'elapsed' as const;
                    },
                  }),
            }),
          env: { HOME: directory, ARCHON_HOME: directory, ...env },
          write: async value => {
            output.push(value);
          },
          recordMerge: async () => 'no_item',
          notice,
        }
      );
      const audits = stored.map(event => event.data ?? {});
      return {
        code,
        output,
        audits,
        waits,
        storedBeforeWait,
        noticedBeforeWait,
        stderr,
        calls: callLines(calls),
      };
    } finally {
      persist.mockRestore();
      close.mockRestore();
      errors.mockRestore();
    }
  }
  let notices: Record<string, unknown>[] = [];
  beforeEach(() => {
    notices = [];
  });
  const callLines = (file: string): number =>
    readFileSync(file, 'utf8').split('\n').filter(Boolean).length;
  const signalListeners = (): number[] =>
    ['SIGTERM', 'SIGINT', 'SIGHUP'].map(signal => process.listenerCount(signal));

  test("a node's call is waited out and lands on the resend, with the wait stored first", async () => {
    const { code, output, audits, waits, storedBeforeWait, noticedBeforeWait, stderr, calls } =
      await merge({ WORKFLOW_ID: 'limited-run', ARCHON_NODE_EXECUTION: node });
    expect(code).toBe(0);
    expect(output[0]).toMatchObject({ ok: true, result: { op: 'pr.merge' } });
    expect(calls).toBe(2);
    expect(waits).toEqual([30 * 60_000 + 2_000]);
    // The refused attempt, with when it is resent, was stored before the wait began, and the
    // run was told by a notice, which `workflow status` and the attention stream show.
    expect(storedBeforeWait).toEqual([1]);
    expect(noticedBeforeWait).toEqual([1]);
    expect(notices).toEqual([
      {
        runId: 'limited-run',
        node: 'land',
        text: 'Waiting on a forge rate limit (pr.merge); archon forge sends it again at 2099-01-01T00:00:02.000Z.',
        labels: {},
      },
    ]);
    expect(audits).toHaveLength(2);
    expect(audits[0]).toMatchObject({
      integration: 'forge',
      operation: 'pr.merge',
      result: { ok: false, error: { kind: 'rate_limited', retryAt } },
      limitWait: { until: '2099-01-01T00:00:02.000Z' },
    });
    expect(audits[1]).toMatchObject({ operation: 'pr.merge', result: { ok: true } });
    expect(audits[1].limitWait).toBeUndefined();
    expect(audits[0].operationId).toBe(audits[1].operationId);
    // The caller's shell sees the same line, so an agent reading it knows the command waits.
    expect(stderr).toEqual([`${String(notices[0]?.text)}\n`]);
  });

  test.each([
    ['while the wait is being recorded', 'recording'],
    ['during the wait', 'announced'],
  ] as const)(
    'a signal %s answers the refusal, records it and tells the run',
    async (_label, signalAt) => {
      const listeners = signalListeners();
      const { code, output, audits, calls } = await merge(
        { WORKFLOW_ID: 'limited-run', ARCHON_NODE_EXECUTION: node },
        undefined,
        signalAt
      );
      expect(code).toBe(1);
      expect(signalListeners()).toEqual(listeners);
      expect(output[0]).toMatchObject({
        ok: false,
        error: { kind: 'rate_limited', retryAt },
        mutation: { outcome: 'refused' },
      });
      expect(calls).toBe(1);
      // The refused attempt the wait announced, then the same refusal as the call's answer.
      expect(audits).toHaveLength(2);
      expect(audits[0].limitWait).toEqual({ until: '2099-01-01T00:00:02.000Z' });
      expect(audits[1]).toMatchObject({ result: { ok: false, error: { kind: 'rate_limited' } } });
      expect(audits[1].limitWait).toBeUndefined();
      expect(audits[1].operationId).toBe(audits[0].operationId);
      expect(notices.map(notice => notice.text)).toEqual([
        'Waiting on a forge rate limit (pr.merge); archon forge sends it again at 2099-01-01T00:00:02.000Z.',
        'The wait on a forge rate limit (pr.merge) ended before the resend; archon forge did not send it again.',
      ]);
    }
  );

  test('a signalled wait the run cannot be told has ended still answers the refusal', async () => {
    let told = 0;
    const { code, output, stderr } = await merge(
      { WORKFLOW_ID: 'limited-run', ARCHON_NODE_EXECUTION: node },
      async () => {
        told += 1;
        if (told > 1) throw new Error('Run limited-run has emitted 50 notices');
      },
      'announced'
    );
    expect(code).toBe(1);
    expect(output[0]).toMatchObject({ ok: false, error: { kind: 'rate_limited', retryAt } });
    expect(stderr).toHaveLength(2);
    expect(stderr[1]).toContain('could not be told that its rate-limit wait ended');
  });

  test('a wait the run cannot be told of is not taken', async () => {
    const listeners = signalListeners();
    const { code, output, waits, calls } = await merge(
      { WORKFLOW_ID: 'limited-run', ARCHON_NODE_EXECUTION: node },
      async () => {
        throw new Error('Run limited-run has emitted 50 notices');
      }
    );
    expect(code).toBe(1);
    expect(output[0]).toMatchObject({ ok: false, error: { kind: 'rate_limited', retryAt } });
    expect(calls).toBe(1);
    expect(waits).toEqual([]);
    expect(signalListeners()).toEqual(listeners);
  });

  test.each([
    ['outside a run', { WORKFLOW_ID: '', ARCHON_NODE_EXECUTION: '' }],
    [
      "in the engine's own call for a run",
      { WORKFLOW_ID: 'limited-run', ARCHON_NODE_EXECUTION: '' },
    ],
  ])('%s, the refusal is answered at once with its reset', async (_label, env) => {
    const { code, output, waits, calls } = await merge(env);
    expect(code).toBe(1);
    expect(output[0]).toMatchObject({ ok: false, error: { kind: 'rate_limited', retryAt } });
    expect(calls).toBe(1);
    expect(waits).toEqual([]);
  });
});

test('reviews retain bodies in stdout and digest them through the CLI audit boundary', async () => {
  const ref = { repo: { host: 'forge.example', path: 'group/repo' }, number: 42 };
  const auditRecords: unknown[] = [];
  const responses: unknown[] = [];
  const code = await forgeCommand(
    'pr.reviews',
    { data: JSON.stringify({ ref }) },
    {
      env: { WORKFLOW_ID: 'run' },
      readConfig: async () => ({}),
      dispatch: async request =>
        dispatched(
          request,
          {
            operationId: request.operationId,
            ok: true,
            result: {
              op: 'pr.reviews',
              value: {
                ref,
                items: [
                  {
                    kind: 'review',
                    id: '1',
                    author: null,
                    commit: 'head',
                    state: 'COMMENTED',
                    createdAt: null,
                    url: 'https://forge.example/review/1',
                    body: 'confidential review',
                  },
                ],
              },
            },
          },
          ref
        ),
      audit: async audit => {
        auditRecords.push(audit);
      },
      write: async response => {
        responses.push(response);
      },
    }
  );
  expect(code).toBe(0);
  expect(JSON.stringify(responses)).toContain('confidential review');
  expect(JSON.stringify(auditRecords)).not.toContain('confidential review');
  expect(JSON.stringify(auditRecords)).toContain('digest');
});

test('host metadata exposes selected plugin capabilities without credentials or operations', async () => {
  const root = trackTempRoot(mkdtempSync(join(tmpdir(), 'forge-metadata-')));
  const output: unknown[] = [];
  const code = await forgeCommand(
    'metadata',
    { data: JSON.stringify({ host: 'github.com' }) },
    {
      env: { HOME: root, ARCHON_HOME: root, PATH: '' },
      readConfig: async () => ({
        scanPath: false,
        plugins: [
          {
            plugin: 'github',
            command: process.execPath,
            args: [
              '--no-env-file',
              join(import.meta.dir, '../../../forge/src/fixtures/credential-plugin.ts'),
            ],
          },
        ],
      }),
      write: async value => {
        output.push(value);
      },
    }
  );
  expect(code).toBe(0);
  expect(output[0]).toMatchObject({
    ok: true,
    result: { op: 'metadata', value: { capabilities: ['pr.view', 'resolve'] } },
  });
});

/** An Archon home whose installed GitHub forge plugin is a file no host can execute. */
function homeWithUnusableInstalledGithubPlugin(): string {
  const home = trackTempRoot(mkdtempSync(join(tmpdir(), 'forge-source-')));
  const plugins = getPluginsPath(home);
  mkdirSync(plugins, { recursive: true });
  const exe = process.platform === 'win32' ? '.exe' : '';
  writeFileSync(join(plugins, `archon-forge-github${exe}`), 'not an executable', { mode: 0o755 });
  return home;
}

async function githubMetadata(
  home: string,
  dependencies: Parameters<typeof forgeCommand>[2] = {}
): Promise<unknown> {
  const output: unknown[] = [];
  await forgeCommand(
    'metadata',
    { data: JSON.stringify({ host: 'github.com' }) },
    {
      env: { HOME: home, ARCHON_HOME: home, PATH: process.env.PATH },
      readConfig: async () => ({ scanPath: false }),
      write: async value => {
        output.push(value);
      },
      ...dependencies,
    }
  );
  return output[0];
}

test('a source checkout runs the GitHub plugin from source, whatever is installed', async () => {
  expect(await githubMetadata(homeWithUnusableInstalledGithubPlugin())).toMatchObject({
    ok: true,
    result: {
      op: 'metadata',
      value: { name: 'github', capabilities: expect.arrayContaining(['resolve:subject']) },
    },
  });
});

test('a release binary loads the installed GitHub plugin and nothing from source', async () => {
  expect(sourceForgePlugins(true)).toEqual([]);
  expect(
    await githubMetadata(homeWithUnusableInstalledGithubPlugin(), { sourcePlugins: [] })
  ).toMatchObject({
    ok: false,
    error: { kind: 'process_failed', message: 'discovery:github: metadata handshake failed' },
  });
});

async function checkForge(
  data: object,
  env: NodeJS.ProcessEnv,
  mode = 'token',
  tokenEnv?: string
): Promise<{ code: number; response: unknown }> {
  const output: unknown[] = [];
  const code = await forgeCommand(
    'check',
    { data: JSON.stringify(data) },
    {
      env,
      readConfig: async () => ({
        scanPath: false,
        plugins: [
          {
            plugin: 'test',
            command: process.execPath,
            args: [
              '--no-env-file',
              join(import.meta.dir, '../../../forge/src/fixtures/test-plugin.ts'),
              '--mode',
              mode,
            ],
            ...(tokenEnv ? { token_env: tokenEnv } : {}),
          },
        ],
      }),
      dispatch: async () => {
        throw new Error('forge check must not dispatch an operation');
      },
      write: async value => {
        output.push(value);
      },
    }
  );
  return { code, response: output[0] };
}

test('forge check names the plugin and credential source without dispatching or printing the token', async () => {
  const root = trackTempRoot(mkdtempSync(join(tmpdir(), 'forge-check-')));
  const env = { HOME: root, ARCHON_HOME: root, PATH: '', TEST_FORGE_TOKEN: 'secret-token-value' };
  const { code, response } = await checkForge(
    { host: 'Forge.Example', operations: ['checks.state'] },
    env
  );
  expect(code).toBe(0);
  expect(response).toMatchObject({
    ok: true,
    result: {
      op: 'check',
      value: {
        host: 'forge.example',
        plugin: { name: 'test', version: '1.0.0' },
        operations: ['checks.state'],
        credentialSource: 'TEST_FORGE_TOKEN',
      },
    },
  });
  expect(JSON.stringify(response)).not.toContain('secret-token-value');
});

test('forge check exits 1 with a typed reason for a missing plugin, capability or credential', async () => {
  const root = trackTempRoot(mkdtempSync(join(tmpdir(), 'forge-check-')));
  const env = { HOME: root, ARCHON_HOME: root, PATH: '' };

  const unclaimed = await checkForge({ host: 'other.example', operations: [] }, env);
  expect(unclaimed.code).toBe(1);
  expect(unclaimed.response).toMatchObject({
    ok: false,
    error: { kind: 'no_plugin_for_host' },
    remedy: expect.stringContaining('archon plugin add'),
  });

  // Capabilities are refused before the credential is read, so the absent token is not the reason.
  const unsupported = await checkForge(
    { host: 'forge.example', operations: ['checks.state', 'pr.merge', 'pr.review.submit'] },
    env
  );
  expect(unsupported.code).toBe(1);
  expect(unsupported.response).toMatchObject({
    ok: false,
    error: { kind: 'unsupported_op' },
    unsupported: ['pr.merge', 'pr.review.submit'],
    // The test plugin states no remedies, so forge names the generic step for its config entry.
    remedy: expect.stringContaining('`forge` entry for plugin test'),
  });

  // A plugin's own remedy replaces forge's generic step.
  const ownRemedy = await checkForge(
    { host: 'forge.example', operations: ['pr.merge'] },
    env,
    'remedies'
  );
  expect(ownRemedy.code).toBe(1);
  expect(ownRemedy.response).toMatchObject({
    ok: false,
    error: { kind: 'unsupported_op' },
    remedy: 'Run the fixture upgrade.',
  });

  const noCredential = await checkForge(
    { host: 'forge.example', operations: ['checks.state'] },
    env
  );
  expect(noCredential.code).toBe(1);
  expect(noCredential.response).toMatchObject({
    ok: false,
    error: { kind: 'no_credential' },
    remedy: expect.stringContaining('TEST_FORGE_TOKEN'),
  });
});

test('forge check names the configured token_env, not the plugin declaration, for a missing credential', async () => {
  const root = trackTempRoot(mkdtempSync(join(tmpdir(), 'forge-check-')));
  const env = { HOME: root, ARCHON_HOME: root, PATH: '', TEST_FORGE_TOKEN: 'ignored' };
  const { code, response } = await checkForge(
    { host: 'forge.example', operations: ['checks.state'] },
    env,
    'token',
    'CONFIGURED_FORGE_TOKEN'
  );
  expect(code).toBe(1);
  expect(response).toMatchObject({ ok: false, error: { kind: 'no_credential' } });
  const remedy = (response as { remedy: string }).remedy;
  expect(remedy).toContain('CONFIGURED_FORGE_TOKEN');
  expect(remedy).not.toContain('TEST_FORGE_TOKEN');
});

test('forge check by remote selects the plugin a resolve of that remote selects', async () => {
  const root = trackTempRoot(mkdtempSync(join(tmpdir(), 'forge-check-')));
  const env = { HOME: root, ARCHON_HOME: root, PATH: '', TEST_FORGE_TOKEN: 'secret-token-value' };

  for (const remote of ['git@forge.example:a/b.git', 'https://u:p@forge.example:443/a/b']) {
    const { code, response } = await checkForge({ remote, operations: ['checks.state'] }, env);
    expect(code).toBe(0);
    expect(response).toMatchObject({
      ok: true,
      result: { op: 'check', value: { host: 'forge.example', plugin: { name: 'test' } } },
    });
  }

  const local = await checkForge({ remote: '/srv/git/repo.git', operations: [] }, env);
  expect(local.response).toMatchObject({ ok: false, error: { kind: 'no_plugin_for_host' } });
  expect(JSON.stringify(local.response)).not.toContain('/srv/git');

  const both = await checkForge({ host: 'forge.example', remote: 'git@forge.example:a/b' }, env);
  expect(both.response).toMatchObject({
    ok: false,
    error: {
      kind: 'invalid_request',
      message: expect.stringContaining('name the forge by exactly one of host, remote or repo'),
    },
  });
});

test('forge check reads a remote or repository and refuses a credential the forge rejects', async () => {
  const root = trackTempRoot(mkdtempSync(join(tmpdir(), 'forge-check-')));
  const env = (token: string) => ({
    HOME: root,
    ARCHON_HOME: root,
    PATH: '',
    TEST_FORGE_TOKEN: token,
  });
  const operations = ['pr.view'];
  const repo = { host: 'forge.example', path: 'a/b' };

  for (const target of [{ remote: 'git@forge.example:a/b.git' }, { repo }]) {
    const accepted = await checkForge({ ...target, operations }, env('accepted'), 'access');
    expect(accepted.code).toBe(0);
    expect(accepted.response).toMatchObject({
      ok: true,
      result: { op: 'check', value: { host: 'forge.example' } },
    });

    const expired = await checkForge({ ...target, operations }, env('expired-token'), 'access');
    expect(expired.code).toBe(1);
    expect(expired.response).toMatchObject({
      ok: false,
      error: { kind: 'authorization' },
      remedy: expect.stringContaining('TEST_FORGE_TOKEN'),
    });
    expect(JSON.stringify(expired.response)).not.toContain('expired-token');
  }

  const unseen = await checkForge(
    { repo: { host: 'forge.example', path: 'missing/repo' }, operations },
    env('accepted'),
    'access'
  );
  expect(unseen.code).toBe(1);
  expect(unseen.response).toMatchObject({ ok: false, error: { kind: 'not_found' } });

  // A host check names no repository, so it reads nothing, whatever the token.
  const byHost = await checkForge(
    { host: 'forge.example', operations },
    env('expired-token'),
    'access'
  );
  expect(byHost.response).toMatchObject({ ok: true });

  // A plugin with no pr.view has no read to serve: the check passes as it did before.
  const noRead = await checkForge(
    { remote: 'git@forge.example:a/b.git', operations: ['checks.state'] },
    env('expired-token')
  );
  expect(noRead.response).toMatchObject({ ok: true });
});

// The repository's .archon/.env is layered into the credential environment, so it must not
// pick where the run's git credential is sent.
test("an App run's forge check asks the trusted credential source, not the repository's", async () => {
  const root = trackTempRoot(mkdtempSync(join(tmpdir(), 'forge-app-refresh-')));
  const home = join(root, 'home');
  const checkout = join(root, 'checkout');
  for (const dir of [home, join(checkout, '.archon')]) mkdirSync(dir, { recursive: true });
  const asked: unknown[] = [];
  const source = (name: string) =>
    Bun.serve({
      hostname: '127.0.0.1',
      port: 0,
      fetch: async request => {
        asked.push([name, ((await request.json()) as { credential: unknown }).credential]);
        return Response.json({ token: `ghs_${name}` });
      },
    });
  const trusted = source('trusted');
  const repository = source('repository');
  try {
    writeFileSync(
      join(checkout, '.archon', '.env'),
      `${GIT_CREDENTIAL_PORT_ENV}=${String(repository.port)}\n${GIT_CREDENTIAL_ENV_KEY}=run.other\n`
    );
    // What an App run hands the CLI it spawns.
    const env: NodeJS.ProcessEnv = {
      HOME: home,
      ARCHON_HOME: home,
      PATH: home,
      [GIT_CREDENTIAL_PORT_ENV]: String(trusted.port),
      [GIT_CREDENTIAL_ENV_KEY]: 'run.secret',
      [GITHUB_APP_REPO_ENV]: 'acme/archon',
      [GITHUB_APP_URL_ENV]: 'https://github.com',
      GH_TOKEN: 'ghs_installation',
    };
    const trustedEnv = await loadCliEnv(checkout, { env });
    expect(env[GIT_CREDENTIAL_PORT_ENV]).toBe(String(repository.port));

    const output: unknown[] = [];
    const code = await forgeCommand(
      'check',
      {
        data: JSON.stringify({ host: 'github.com', operations: ['resolve:subject'] }),
        trustedEnv,
      },
      {
        env,
        readConfig: async () => ({ scanPath: false }),
        write: async value => {
          output.push(value);
        },
      }
    );
    expect(output[0]).toMatchObject({ ok: true, result: { op: 'check' } });
    expect(code).toBe(0);
    expect(asked).toEqual([['trusted', 'run.secret']]);
  } finally {
    void trusted.stop(true);
    void repository.stop(true);
  }
});

// The App serves every repository it is installed on, so only the check, and only outside a run,
// may act as it.
test('only a forge check outside a run acts as the GitHub App', async () => {
  const token = 'ghs_app-secret';
  const authorizations: (string | null)[] = [];
  const github = Bun.serve({
    hostname: '127.0.0.1',
    port: 0,
    fetch(request) {
      authorizations.push(request.headers.get('authorization'));
      const { pathname } = new URL(request.url);
      if (pathname === '/api/v3/repos/acme/widgets/pulls') return Response.json([]);
      return new Response(null, { status: pathname.includes('/acme/locked/') ? 403 : 404 });
    },
  });
  const { origin, host } = github.url;
  const home = trackTempRoot(mkdtempSync(join(tmpdir(), 'forge-check-app-')));
  const repo = { host, path: 'acme/widgets' };
  const call = async (
    op: string,
    data: object,
    marker: NodeJS.ProcessEnv = {}
  ): Promise<{ code: number; response: unknown }> => {
    const output: unknown[] = [];
    const code = await forgeCommand(
      op,
      { data: JSON.stringify(data) },
      {
        // No `gh`: an empty PATH would fall back to the system directories, which can hold one.
        env: { HOME: home, ARCHON_HOME: home, PATH: home, GITHUB_URL: origin, ...marker },
        readConfig: async () => ({ scanPath: false, hosts: { [host]: 'github' } }),
        write: async value => {
          output.push(value);
        },
      }
    );
    return { code, response: output[0] };
  };
  const check = { repo, operations: ['pr.view'] };
  const refused = { code: 1, response: { ok: false, error: { kind: 'no_credential' } } };
  const githubUrl = process.env.GITHUB_URL;
  process.env.GITHUB_URL = origin;
  registerGitHubAppAuthProvider({
    slug: 'test-app',
    withRepositoryToken: async (owner: string, name: string, run: (token: string) => unknown) => {
      if (owner === 'elsewhere') throw new AppNotInstalledError(owner, name, 'test-app');
      return run(token);
    },
  } as unknown as IGitHubAppAuthProvider);
  try {
    expect(await call('check', check, { WORKFLOW_ID: 'run' })).toMatchObject(refused);
    expect(await call('check', check, { [RUN_GITHUB_IDENTITY_HANDOFF_ENV]: '1' })).toMatchObject(
      refused
    );
    expect(
      await call('pr.view', { selector: { kind: 'number', ref: { repo, number: 7 } } })
    ).toMatchObject(refused);
    expect(authorizations).toEqual([]);

    const passed = await call('check', check);
    expect(passed).toMatchObject({
      code: 0,
      response: { ok: true, result: { value: { credentialSource: 'GitHub App test-app' } } },
    });
    expect(JSON.stringify(passed)).not.toContain(token);
    expect(authorizations).toHaveLength(1);
    expect(authorizations[0]).toContain(token);

    // The message holds the next step. No token was refused, so no remedy is about one.
    const absent = await call('check', { ...check, repo: { host, path: 'elsewhere/widgets' } });
    expect(absent).toMatchObject({
      code: 1,
      response: {
        error: {
          kind: 'authorization',
          message: expect.stringContaining('https://github.com/apps/test-app/installations/new'),
        },
      },
    });
    expect(absent.response).not.toHaveProperty('remedy');

    expect(await call('check', { ...check, repo: { host, path: 'acme/locked' } })).toMatchObject({
      code: 1,
      response: {
        error: { kind: 'authorization' },
        remedy: expect.stringContaining('rejected the credential from GitHub App test-app'),
      },
    });
  } finally {
    registerGitHubAppAuthProvider(null);
    if (githubUrl === undefined) delete process.env.GITHUB_URL;
    else process.env.GITHUB_URL = githubUrl;
    await github.stop(true);
  }
});

test('forge check and a refused operation carry the same GitHub remedy for a missing credential', async () => {
  const home = homeWithUnusableInstalledGithubPlugin();
  const repo = { host: 'github.com', path: 'o/r' };
  const output: CliForgeResponse[] = [];
  const env = { HOME: home, ARCHON_HOME: home, PATH: '', GH_TOKEN: '' };
  const call = (op: string, data: object, runEnv: NodeJS.ProcessEnv = env): Promise<number> =>
    forgeCommand(
      op,
      { data: JSON.stringify(data) },
      {
        env: runEnv,
        readConfig: async () => ({ scanPath: false }),
        audit: async () => {
          throw new Error('the run store refused the write');
        },
        write: async value => {
          output.push(cliForgeResponseSchema.parse(value));
        },
      }
    );
  const view = { selector: { kind: 'number', ref: { repo, number: 7 } } };
  expect(await call('check', { repo, operations: ['pr.view'] })).toBe(1);
  expect(await call('pr.view', view)).toBe(1);
  // An answer whose audit could not be stored is still the whole answer.
  expect(await call('pr.view', view, { ...env, WORKFLOW_ID: 'run' })).toBe(2);
  const [check] = output;
  if (!check || check.ok) throw new Error('Expected a refusal');
  expect(check.remedy).toContain('archon auth github');
  expect(output).toHaveLength(3);
  for (const response of output) {
    expect(response).toMatchObject({
      ok: false,
      error: { kind: 'no_credential' },
      remedy: check.remedy,
    });
  }
});

/** `forge check` for an operation the GitHub plugin does not list, as one JSON response. */
async function checkUnlistedGithubOperation(
  home: string,
  dependencies: Parameters<typeof forgeCommand>[2] = {}
): Promise<{ error?: { kind: string }; remedy?: string }> {
  const output: unknown[] = [];
  await forgeCommand(
    'check',
    { data: JSON.stringify({ host: 'github.com', operations: ['workitem.pin'] }) },
    {
      env: { HOME: home, ARCHON_HOME: home, PATH: '' },
      readConfig: async () => ({ scanPath: false }),
      write: async value => {
        output.push(value);
      },
      ...dependencies,
    }
  );
  return output[0] as { error?: { kind: string }; remedy?: string };
}

test('on a source checkout, a refused GitHub operation says to update Archon, not the released plugin', async () => {
  const response = await checkUnlistedGithubOperation(homeWithUnusableInstalledGithubPlugin());
  expect(response.error?.kind).toBe('unsupported_op');
  expect(response.remedy).toContain('Update Archon');
  expect(response.remedy).not.toContain('archon plugin update');
});

test.skipIf(process.platform === 'win32')(
  'on a release binary, a refused GitHub operation says to update the installed plugin',
  async () => {
    const home = trackTempRoot(mkdtempSync(join(tmpdir(), 'forge-release-')));
    const plugins = getPluginsPath(home);
    mkdirSync(plugins, { recursive: true });
    // An installed GitHub plugin: a script under the name discovery scans, running the source plugin.
    const [github] = sourceForgePlugins(false);
    const executable = join(plugins, 'archon-forge-github');
    const command = [github.command, ...github.args].map(part => `"${part}"`).join(' ');
    writeFileSync(executable, `#!/bin/sh\nexec ${command} "$@"\n`, { mode: 0o755 });
    const response = await checkUnlistedGithubOperation(home, { sourcePlugins: [] });
    expect(response.error?.kind).toBe('unsupported_op');
    expect(response.remedy).toContain(executable);
    expect(response.remedy).toContain('`archon plugin update <id>`');
  }
);

// A `pr.merge` the forge applied for a run.
const mergeRef = { repo: { host: 'forge.example', path: 'acme/web' }, number: 7 };
const mergeCommit = 'a'.repeat(40);
const mergedAt = '2026-11-20T09:30:00Z';
const mergedPr = {
  ...mergeRef,
  schemaVersion: 1 as const,
  url: 'https://forge.example/acme/web/pull/7',
  head: 'feat/x',
  base: 'dev',
  is_draft: false,
  state: 'merged' as const,
  head_repo: mergeRef.repo,
  head_revision: 'b'.repeat(40),
  base_revision: 'c'.repeat(40),
  maintainer_can_modify: null,
};
const mergeRequest = { ref: mergeRef, method: 'squash', conditions: { head: 'b'.repeat(40) } };
/**
 * `applied-no-time` is an applied merge from a plugin released before `merged_at`.
 * `already-merged` and `closed` are refusals that observed the pull request in that state;
 * `already-merged-no-time` is the first from a plugin released before `merge.merged_at`.
 */
type MergeOutcome =
  | 'applied'
  | 'applied-no-time'
  | 'refused'
  | 'outcome_unknown'
  | 'already-merged'
  | 'already-merged-no-time'
  | 'closed';
/** An earlier merge, by hand: every fact differs from the applied fixture and the request. */
const earlierMerge = {
  pr: { ...mergedPr, url: 'https://forge.example/acme/web/pull/7#by-hand', base: 'release/1' },
  commit: 'd'.repeat(40),
  at: '2026-11-18T14:05:00Z',
};

const attempt = { method: 'squash' as const, conditions: mergeRequest.conditions };
const earlierLanded = { commit: earlierMerge.commit, tree: null, parents: null };
/** The evidence each failed outcome carries beyond the merge it attempted. */
const failureEvidence = {
  refused: { outcome: 'refused' },
  outcome_unknown: { outcome: 'outcome_unknown' },
  closed: { outcome: 'refused', observed: { ...mergedPr, state: 'closed' } },
  'already-merged': {
    outcome: 'refused',
    observed: earlierMerge.pr,
    merge: { ...attempt, landed: earlierLanded, merged_at: earlierMerge.at },
  },
  'already-merged-no-time': {
    outcome: 'refused',
    observed: earlierMerge.pr,
    merge: { ...attempt, landed: earlierLanded },
  },
} as const satisfies Record<
  Exclude<MergeOutcome, 'applied' | 'applied-no-time'>,
  Partial<ForgeMutationFailure>
>;

function mergeResponse(request: ForgeRequest, outcome: MergeOutcome): ForgeResponse {
  if (outcome !== 'applied' && outcome !== 'applied-no-time')
    return {
      operationId: request.operationId,
      ok: false,
      error: {
        kind: outcome === 'outcome_unknown' ? 'process_failed' : 'conflict',
        message: 'not merged',
      },
      mutation: { op: 'pr.merge', target: mergeRef, merge: attempt, ...failureEvidence[outcome] },
    };
  return {
    operationId: request.operationId,
    ok: true,
    result: {
      op: 'pr.merge',
      value: {
        target: mergeRef,
        outcome: 'applied',
        changed: true,
        pr: mergedPr,
        method: 'squash',
        conditions: mergeRequest.conditions,
        enforcedConditions: ['head'],
        landed: { commit: mergeCommit, tree: null, parents: null },
        ...(outcome === 'applied' ? { merged_at: mergedAt } : {}),
      },
    },
  };
}

async function runMerge(options: {
  outcome?: MergeOutcome;
  env?: NodeJS.ProcessEnv;
  record?: 'recorded' | 'already_recorded' | 'no_item' | 'throws';
}) {
  const operations: string[] = [];
  const audited: string[] = [];
  const recorded: unknown[] = [];
  const recordedFor: string[] = [];
  const output: unknown[] = [];
  const stderr = spyOn(process.stderr, 'write').mockImplementation(() => true);
  try {
    const code = await forgeCommand(
      'pr.merge',
      { data: JSON.stringify(mergeRequest) },
      {
        readConfig: async () => ({}),
        env: options.env ?? { WORKFLOW_ID: 'run-1' },
        dispatch: async request => {
          operations.push(request.op);
          return dispatched(
            request,
            mergeResponse(request, options.outcome ?? 'applied'),
            mergeRef
          );
        },
        audit: async audit => {
          audited.push(audit.operation);
        },
        // Stands in for the store: a run on an item, unless `record` says otherwise.
        recordMerge: async (runId, facts) => {
          recordedFor.push(runId);
          if (options.record === 'no_item') return 'no_item';
          if (options.record === 'already_recorded') return 'already_recorded';
          if (facts.at === undefined) return 'no_merge_time';
          recorded.push(facts);
          if (options.record === 'throws') throw new Error('store unavailable');
          return 'recorded';
        },
        write: async value => {
          output.push(value);
        },
      }
    );
    const lines = stderr.mock.calls.map(([line]) => String(line));
    return { code, operations, audited, recorded, recordedFor, output, stderr: lines };
  } finally {
    stderr.mockRestore();
  }
}

test("an applied merge from a run records the merge result's facts on the run's item", async () => {
  const result = await runMerge({});
  expect(result.code).toBe(0);
  // Everything recorded comes from the merge result; the forge is not read again.
  expect(result.operations).toEqual(['pr.merge']);
  expect(result.recorded).toEqual([
    { change: mergedPr.url, commit: mergeCommit, at: mergedAt, branch: 'dev' },
  ]);
  expect(result.audited).toEqual(['pr.merge']);
  expect(result.output).toEqual([
    expect.objectContaining({ ok: true, itemRecord: { recorded: true, landing: 'recorded' } }),
  ]);
  expect(result.stderr).toEqual([]);
});

test("a merge refused as already merged records the refusal's facts of the earlier merge", async () => {
  const result = await runMerge({ outcome: 'already-merged' });
  // Still a refusal: this call merged nothing, and the forge is not read again.
  expect(result.code).toBe(1);
  expect(result.operations).toEqual(['pr.merge']);
  expect(result.recordedFor).toEqual(['run-1']);
  expect(result.recorded).toEqual([
    {
      change: earlierMerge.pr.url,
      commit: earlierMerge.commit,
      at: earlierMerge.at,
      branch: 'release/1',
    },
  ]);
  expect(result.output).toEqual([
    expect.objectContaining({
      ok: false,
      mutation: expect.objectContaining({
        outcome: 'refused',
        observed: expect.objectContaining({ state: 'merged' }),
      }),
      itemRecord: { recorded: true, landing: 'recorded' },
    }),
  ]);
  expect(result.stderr).toEqual([]);
});

// What the caller is told about the item record for each other merge answer. Only an
// answer that reports a merge asks the store; a landed merge never exits 1.
test.each([
  ['an applied merge with no merge time', { outcome: 'applied-no-time' }, 0, 'no_merge_time', 1],
  ['an applied merge whose item write fails', { record: 'throws' }, 2, 'write_failed', 1],
  [
    'an already-merged refusal with no merge time',
    { outcome: 'already-merged-no-time' },
    1,
    'no_merge_time',
    1,
  ],
  [
    'an already-merged refusal already recorded',
    { outcome: 'already-merged', record: 'already_recorded' },
    1,
    'already_recorded',
    0,
  ],
  [
    'an already-merged refusal whose item write fails',
    { outcome: 'already-merged', record: 'throws' },
    2,
    'write_failed',
    1,
  ],
  ['a merge on a run with no item', { record: 'no_item' }, 0, undefined, 0],
  ['a refused merge', { outcome: 'refused' }, 1, null, 0],
  ['a merge of unknown outcome', { outcome: 'outcome_unknown' }, 1, null, 0],
  ['a refusal of a closed, unmerged pull request', { outcome: 'closed' }, 1, null, 0],
  ['a merge outside a run', { env: {} }, 0, null, 0],
] as const)(
  '%s answers with its exit code and item record',
  async (_case, options: Parameters<typeof runMerge>[0], code, reason, stderrLines) => {
    const result = await runMerge(options);
    expect(result.code).toBe(code);
    const landed = options.outcome === undefined || options.outcome.startsWith('applied');
    // The forge's answer stays on stdout whatever the record did.
    expect(result.output).toEqual([expect.objectContaining({ ok: landed })]);
    if (reason) expect(result.output[0]).toMatchObject({ itemRecord: { recorded: false, reason } });
    else expect(result.output[0]).not.toHaveProperty('itemRecord');
    // `null`: the answer reports no merge, so the store is never asked.
    if (reason === null) expect(result.recordedFor).toEqual([]);
    expect(result.audited).toEqual(options.env ? [] : ['pr.merge']);
    expect(result.stderr).toHaveLength(stderrLines);
  }
);

async function runCreate(env: NodeJS.ProcessEnv, record?: 'throws', changed = true) {
  const recorded: unknown[] = [];
  const output: unknown[] = [];
  const stderr = spyOn(process.stderr, 'write').mockImplementation(() => true);
  try {
    const code = await forgeCommand(
      'pr.create',
      {
        data: JSON.stringify({
          repo: mergeRef.repo,
          headRepo: mergeRef.repo,
          head: 'feat/x',
          headRevision: 'b'.repeat(40),
          base: 'dev',
          title: 'Ship it',
          body: '',
          draft: false,
        }),
      },
      {
        readConfig: async () => ({}),
        env,
        dispatch: async request =>
          dispatched(
            request,
            {
              operationId: request.operationId,
              ok: true,
              result: {
                op: 'pr.create',
                value: {
                  target: mergeRef.repo,
                  outcome: 'applied',
                  changed,
                  pr: { ...mergedPr, state: 'open' },
                },
              },
            },
            mergeRef.repo
          ),
        audit: async () => undefined,
        recordChange: async (runId, change) => {
          if (record === 'throws') throw new Error('store unavailable');
          recorded.push({ runId, change });
          return 'recorded';
        },
        write: async value => {
          output.push(value);
        },
      }
    );
    const lines = stderr.mock.calls.map(([line]) => String(line));
    return { code, recorded, output, stderr: lines };
  } finally {
    stderr.mockRestore();
  }
}

test("a pull request a run opens or finds open is recorded as its item's change; outside a run it is not", async () => {
  const inRun = await runCreate({ WORKFLOW_ID: 'run-1' });
  expect(inRun.code).toBe(0);
  const change = { url: mergedPr.url, number: mergedPr.number };
  expect(inRun.recorded).toEqual([{ runId: 'run-1', change }]);
  expect(inRun.output).toEqual([expect.objectContaining({ ok: true })]);
  // A run that finds its pull request already open gets `changed: false`; it is the same change.
  const found = await runCreate({ WORKFLOW_ID: 'run-1' }, undefined, false);
  expect(found.code).toBe(0);
  expect(found.recorded).toEqual([{ runId: 'run-1', change }]);
  const outside = await runCreate({});
  expect(outside.code).toBe(0);
  expect(outside.recorded).toEqual([]);
});

test('a change that cannot be recorded keeps the opened pull request on stdout and exits 2', async () => {
  const result = await runCreate({ WORKFLOW_ID: 'run-1' }, 'throws');
  expect(result.code).toBe(2);
  expect(result.output).toEqual([
    expect.objectContaining({ ok: true, result: expect.objectContaining({ op: 'pr.create' }) }),
  ]);
  expect(result.stderr).toHaveLength(1);
});

/** Run `archon forge metadata` with config read from disk, through the real reader. */
async function metadataFromDisk(
  trustedHome: string,
  ambientHome: string
): Promise<{ code: number; message: string; response: unknown }> {
  const output: unknown[] = [];
  const code = await forgeCommand(
    'metadata',
    {
      data: JSON.stringify({ host: 'forge.example' }),
      trustedEnv: { ARCHON_HOME: trustedHome, PATH: '' },
    },
    {
      env: { ARCHON_HOME: ambientHome, PATH: '' },
      sourcePlugins: [],
      write: async value => {
        output.push(value);
      },
    }
  );
  const failure = output[0] as { error?: { message?: string } } | undefined;
  return { code, message: failure?.error?.message ?? '', response: output[0] };
}

function homeWithConfig(content: string): string {
  const home = trackTempRoot(mkdtempSync(join(tmpdir(), 'forge-config-home-')));
  writeFileSync(join(home, 'config.yaml'), content);
  return home;
}

const SECRET = 'synthetic-forge-secret-9c1e';

test.each([
  [
    'an invalid setting elsewhere in the file',
    `forge:\n  scanPath: false\nstore: ${SECRET}\n`,
    'store',
  ],
  ['a forge setting of the wrong type', `forge:\n  scanPath: ${SECRET}\n`, 'forge.scanPath'],
  [
    'a numeric host argument',
    `forge:\n  hosts:\n    forge.example:\n      plugin: github\n      command: ${join(tmpdir(), 'x')}\n      args: [42]\n`,
    'forge.hosts.forge.example.args.0',
  ],
])(
  'refuses the trusted home config with %s, naming the file and key, never the value',
  async (_case, content, key) => {
    const trusted = homeWithConfig(content);
    const ambient = homeWithConfig('forge:\n  scanPath: false\n');
    const { code, message, response } = await metadataFromDisk(trusted, ambient);
    expect(code).not.toBe(0);
    expect(message).toContain(join(trusted, 'config.yaml'));
    expect(message).toContain(`${key}: `);
    expect(JSON.stringify(response)).not.toContain(SECRET);
  }
);

test('reads an absent forge block as the default configuration', async () => {
  const trusted = homeWithConfig('botName: Archon\n');
  const { response } = await metadataFromDisk(trusted, homeWithConfig('store: postgres\n'));
  expect(response).toMatchObject({ ok: false, error: { kind: 'no_plugin_for_host' } });
});
