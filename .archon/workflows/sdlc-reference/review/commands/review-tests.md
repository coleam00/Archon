# Review the tests

Judge whether the change's tests protect what matters, in both directions: a behavior that matters with no test that would catch it breaking, and a test that protects nothing useful. Another reviewer covers the code; the verdict weighs both.

## What you review

The change is on this checkout's branch. Review the diff from where it left `$BASE_BRANCH` to the commit the build pushed: `git diff $BASE_BRANCH...<head>`, where `<head>` is the `head` in the build's result:

$INPUTS.build

The contract is issue `$INPUTS.issue` in `$INPUTS.repo_host`/`$INPUTS.repo_path` (empty: the checkout's `origin` remote), read with `archon forge workitem.view`, and the plan the build followed (`null` when there was none):

$INPUTS.plan

Decisions an operator already made on this item:

$INPUTS.answers

The last review of this item, on an earlier round (`null` on the first). Start from its report and do not raise again what it already passed:

$INPUTS.earlier

This checkout is read-only for you. When you need to run something, do it in a detached worktree under `$NODE_SCRATCH_DIR` and remove it when you are done.

## Behavior that matters

A test earns its place when it guards what the issue asks for, a contract, or what an operator sees, and fails when that behavior breaks in a way someone could plausibly cause. Line counts and coverage percentages are not behavior. Many changes need no new test, and a change with none is not a finding by itself.

## A missing test

Report one only when all of these hold:

1. The change adds or alters behavior that matters.
2. No existing test would fail if it broke. Read the assertions, not the test names, and search for tests under other names.
3. A realistic future edit could break it while every current test passes.
4. A small test would catch that edit and survive a refactor that keeps the behavior. Name its setup, action and assertion.

## A test to remove

A test the change adds that guards nothing useful is a finding to delete it, not to repair it:

- it repeats what another test already proves;
- it checks wording, a log line, wiring, or what the type system or a library already guarantees;
- it covers a failure no supported path reaches;
- it can never fail, or it mocks away the very behavior it claims to test.

Name the test, `path:line`, and what already protects its outcome, if anything.

## Severity

- **blocking**: behavior the issue asks for, or a contract, can break silently; or the change adds a test that can never fail.
- **note**: any other missing or removable test.

## Declare

- `findings`: each with `severity`, `title`, `where` (`path:line`), `evidence` and `fix`: the test to add, or the test to delete. Empty when you found nothing.
- `summary`: which behaviors you checked and which tests protect them.
