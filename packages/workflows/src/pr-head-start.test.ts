import { describe, expect, test } from 'bun:test';
import type { CliForgeResponse } from '@archon/forge';
import { PrHeadUnavailableError, resolvePrHead } from './pr-head-start';
import type { ForgeCliAnswer } from './run-forge-access';

const pr = { repo: { host: 'github.com', path: 'acme/widgets' }, number: 7 };
const context = { cliCommand: ['archon'], env: {}, cwd: '/srv/widgets' };
const commit = 'a'.repeat(40);

/** A forge call that answers `answer`, recording what it was asked. */
function answering(answer: ForgeCliAnswer) {
  const calls: unknown[] = [];
  const call = async (subcommand: string, request: object) => {
    calls.push({ subcommand, request });
    return answer;
  };
  return { calls, call };
}
const response = (value: CliForgeResponse): ForgeCliAnswer => ({ response: value });

async function refusal(answer: ForgeCliAnswer): Promise<PrHeadUnavailableError> {
  const failure = await resolvePrHead(context, pr, answering(answer).call).catch(
    (error: unknown) => error
  );
  if (!(failure instanceof PrHeadUnavailableError))
    throw new Error(`expected a refusal: ${failure}`);
  return failure;
}

describe('resolvePrHead', () => {
  test('asks pr.head for the pull request and records the head and ref it answers', async () => {
    const { calls, call } = answering(
      response({
        operationId: 'op',
        ok: true,
        result: { op: 'pr.head', value: { pr, revision: commit, ref: 'refs/pull/7/head' } },
      })
    );

    expect(await resolvePrHead(context, pr, call)).toEqual({ pr, commit, ref: 'refs/pull/7/head' });
    expect(calls).toEqual([{ subcommand: 'pr.head', request: { ref: pr } }]);
  });

  test('a plugin without pr.head refuses with the forge reason, naming the operation', async () => {
    const failure = await refusal(
      response({
        operationId: 'op',
        ok: false,
        error: { kind: 'unsupported_op', message: 'pr.head is not supported' },
        remedy: 'archon plugin update forge-example',
      })
    );

    expect(failure.failure).toEqual({
      reason: 'unsupported_op',
      message: 'pr.head is not supported',
      unsupported: ['pr.head'],
      remedy: 'archon plugin update forge-example',
    });
  });

  test('a pull request the forge does not have refuses as not found', async () => {
    const failure = await refusal(
      response({
        operationId: 'op',
        ok: false,
        error: { kind: 'not_found', message: 'no pull request 7' },
      })
    );

    expect(failure.failure).toMatchObject({ reason: 'not_found' });
  });

  test('a call that never answers, or no forge path, refuses rather than start elsewhere', async () => {
    expect((await refusal({ unanswered: 'archon forge pr.head exited 1' })).failure).toMatchObject({
      reason: 'check_failed',
    });
    const noPath = { reason: 'no_forge_path' as const, message: 'no ARCHON_CLI_COMMAND' };
    const failure = await resolvePrHead(noPath, pr, answering({ unanswered: 'unused' }).call).catch(
      (error: unknown) => error
    );
    expect(failure).toBeInstanceOf(PrHeadUnavailableError);
    expect((failure as PrHeadUnavailableError).failure).toEqual(noPath);
  });

  test('a head that is not a full commit id refuses', async () => {
    const failure = await refusal(
      response({
        operationId: 'op',
        ok: true,
        result: { op: 'pr.head', value: { pr, revision: 'abc', ref: 'refs/pull/7/head' } },
      })
    );

    expect(failure.failure).toMatchObject({ reason: 'check_failed' });
  });
});
