import { describe, expect, test } from 'bun:test';
import { IsolationFailure } from '@archon/isolation';
import { NoDefaultProviderError, type ProviderRegistry } from '@archon/provider-contract';
import { refusalFixLines } from '@archon/workflows/attention-text';
import { PrHeadUnavailableError } from '@archon/workflows/pr-head-start';
import { descriptor as processFixture } from '../providers/fixtures/process-provider-data';
import { processProviderRegistration } from '../providers/process-registration';
import { BindingStartsNothingError } from './binding-workflow';
import { preparationRefusal } from './preparation-refusal';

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
  expect(preparationRefusal(new NoDefaultProviderError(none), 'launch_preparation')).toEqual({
    refusal: 'no_provider_installed',
  });
  const installed = processProviderRegistration(processFixture, [process.execPath, 'fixture.ts']);
  const one: ProviderRegistry = { get: () => undefined, list: () => [installed] };
  expect(preparationRefusal(new NoDefaultProviderError(one), 'launch_preparation')).toEqual({
    refusal: 'no_default_provider',
  });
  expect(refusalFixLines({ reason: 'no_provider_installed' })).toEqual([
    'install one: archon provider add <claude|codex|pi>',
  ]);
});

test('an occupied worktree path preserves the private error and tags a path-free publicCause', () => {
  const message =
    'Cannot create worktree at /srv/secret/wt: something already occupies this path (a directory, file or link). ' +
    'It is not a worktree Archon created, so Archon leaves it intact; remove or move it, then retry.';
  expect(
    preparationRefusal(new IsolationFailure('path_exists', message), 'launch_preparation')
  ).toEqual({
    refusal: 'launch_preparation_failed',
    problem: message,
    publicCause: 'path_exists',
  });
});
