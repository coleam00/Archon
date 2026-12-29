# Review policy

The pack's default review policy. The builder, both reviewers and the verdict read it, so a change is built and judged by one rule. A project adds to it in `.archon/sdlc/policy/review.md`; where they conflict, the project's line wins.

## What sends a change back

A finding is **blocking** when you can name the case and one of these is true:

1. It does harm that cannot be undone, such as lost data or a leaked secret.
2. Another agent will act on it or copy it and go wrong: a false document, a command that does not work, a second place that decides the same rule.
3. It breaks what the issue asks for or what the project's guidance states as a rule.

The case happens in ordinary use. An input nobody sends, or a guard against a failure no supported path reaches, is not one. Models overrate imagined risks.

Everything else is a **note**: worth writing down, never another round.

## Tests

- Tests protect behavior that matters: what the issue asks for, a contract, or what a person sees. Many changes need no new test.
- A test that repeats another, checks wording or wiring, or can never fail protects nothing. The finding is to delete it.

## The same cause again

When a round finds the cause an earlier round already sent back, another round will not fix it. The plan is wrong, and the change goes back to planning.
