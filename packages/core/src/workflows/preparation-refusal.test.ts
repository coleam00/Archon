import { describe, expect, test } from 'bun:test';
import { IsolationFailure } from '@archon/isolation';
import { PrHeadUnavailableError } from '@archon/workflows/pr-head-start';
import { storedBindingRefusalSchema } from '@archon/workflows/schemas/binding-refusal';
import { BindingStartsNothingError } from './binding-workflow';
import { PROBLEM_MAX_LENGTH, preparationRefusal } from './preparation-refusal';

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

  test('a problem within the bound is stored as given', () => {
    const text = `${'a'.repeat(PROBLEM_MAX_LENGTH - 1)}.`;
    expect(problemOf(new Error(text))).toBe(text);
  });

  test('a longer problem is cut to the bound, says so, and still reads as a refusal', () => {
    const problem = problemOf(new Error('e'.repeat(5000))) ?? '';
    expect(problem.startsWith('e'.repeat(PROBLEM_MAX_LENGTH))).toBe(true);
    expect(problem.slice(PROBLEM_MAX_LENGTH)).toBe(' … (cut to the first 2000 of 5000 characters)');
    expect(
      storedBindingRefusalSchema.parse({ reason: 'launch_preparation_failed', problem }).problem
    ).toBe(problem);
  });

  test('a secret the cut would split is masked before the cut', () => {
    const remote = 'https://someone:ghp_straddlingsecret@example.com/repo.git';
    const text = `${'x'.repeat(PROBLEM_MAX_LENGTH - 30)}${remote}${'y'.repeat(100)}`;
    const problem = problemOf(new Error(text)) ?? '';
    expect(problem).toContain('cut to the first 2000');
    expect(problem).not.toContain('ghp_');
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
