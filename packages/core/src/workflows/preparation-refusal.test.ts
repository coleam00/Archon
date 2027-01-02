import { describe, expect, test } from 'bun:test';
import { ConfiguredBaseBranchNotFoundError, GitFailure, toBranchName } from '@archon/git';
import { IsolationFailure } from '@archon/isolation';
import { NoDefaultProviderError, type ProviderRegistry } from '@archon/provider-contract';
import { refusalFixLines } from '@archon/workflows/attention-text';
import { PrHeadUnavailableError } from '@archon/workflows/pr-head-start';
import { descriptor as processFixture } from '../providers/fixtures/process-provider-data';
import { processProviderRegistration } from '../providers/process-registration';
import { parseConfigMapping } from '../config/config-file';
import { BindingStartsNothingError } from './binding-workflow';
import { DefinitionSourceError } from './definition-source';
import { mayPassOnRetry } from './preparation-fault';
import { preparationRefusal } from './preparation-refusal';
import { StartRefusedError } from './start-refused-error';

const problemOf = (error: unknown): string | undefined => {
  const refusal = preparationRefusal(error, 'launch_preparation');
  return 'problem' in refusal ? refusal.problem : undefined;
};

describe('preparationRefusal', () => {
  test('a binding that starts nothing stores its bare problem, which names no binding', () => {
    expect(problemOf(new BindingStartsNothingError("workflow 'x' is not in this project"))).toBe(
      "workflow 'x' is not in this project"
    );
  });

  test("a pull-request head the forge cannot read refuses the checkout with the forge's cause", () => {
    const error = new PrHeadUnavailableError(
      { repo: { host: 'github.com', path: 'o/r' }, number: 3 },
      { reason: 'not_found', message: 'GitHub API request failed with HTTP 404' }
    );
    expect(preparationRefusal(error, 'launch_preparation')).toEqual({
      refusal: 'checkout_refused',
      problem:
        'Pull request #3 of github.com/o/r: its head cannot be read: GitHub API request failed with HTTP 404 (not_found).',
    });
  });
});

test('a container this host cannot run is refused as container_unavailable, naming why', () => {
  const error = new IsolationFailure(
    'runner_image_missing',
    "No such image: 'archon-runner:latest'. Build the runner image first."
  );
  expect(preparationRefusal(error, 'launch_preparation')).toEqual({
    refusal: 'container_unavailable',
    problem: "No such image: 'archon-runner:latest'. Build the runner image first.",
  });
});

test('a start with no provider installed is refused as an install; one with providers as a default', () => {
  const none: ProviderRegistry = { get: () => undefined, list: () => [] };
  expect(
    preparationRefusal(new NoDefaultProviderError('/home/config.yaml', none), 'launch_preparation')
  ).toEqual({
    refusal: 'no_provider_installed',
  });
  const installed = processProviderRegistration(processFixture, [process.execPath, 'fixture.ts']);
  const one: ProviderRegistry = { get: () => undefined, list: () => [installed] };
  expect(
    preparationRefusal(new NoDefaultProviderError('/home/config.yaml', one), 'launch_preparation')
  ).toEqual({
    refusal: 'no_default_provider',
  });
  expect(refusalFixLines({ reason: 'no_provider_installed' })).toEqual([
    'install one: archon provider add <claude|codex|pi>',
  ]);
});

/** What `call` throws. */
function thrownBy(call: () => unknown): unknown {
  try {
    call();
  } catch (error) {
    return error;
  }
  throw new Error('nothing was thrown');
}

const unreadBase = (cause: Error): Error =>
  new DefinitionSourceError({ problem: 'Cannot read the base', fix: 'retry' }, { cause });

test.each<[string, unknown, boolean]>([
  ['a git command that failed', unreadBase(new GitFailure('unclassified', 'fetch failed')), true],
  ['an error nobody classified', new Error('EBUSY'), true],
  ['a folder that is no repository', new GitFailure('not_repository', 'no .git'), false],
  [
    'a base branch the remote lacks',
    unreadBase(new ConfiguredBaseBranchNotFoundError(toBranchName('dev'), 'origin')),
    false,
  ],
  [
    'definitions refused without a failed read',
    new DefinitionSourceError({ problem: 'conflict', fix: 'settle it' }),
    false,
  ],
  [
    'a project config that is not YAML',
    unreadBase(thrownBy(() => parseConfigMapping('a: [', 'config.yaml', 'repo')) as Error),
    false,
  ],
  ['a start that asks for what cannot be', new StartRefusedError('runs in place'), false],
  ['a refusal with a reason of its own', new BindingStartsNothingError('no workflow'), false],
])('%s: %p may pass on a retry: %p', (_, error, passes) => {
  expect(mayPassOnRetry(error, 'launch_preparation')).toBe(passes);
});
