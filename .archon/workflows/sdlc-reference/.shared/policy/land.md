# Land policy

The pack's default land policy. A project adds to it in `.archon/sdlc/policy/land.md`:
the land stage reads this file first and the project's after it, and where they
conflict, the project's line wins.

The land stage's gate is not policy. A script checks it, and nothing here can loosen it: the
pull request is open and targets the base branch, it merges cleanly, the latest review
approved its head (or an operator took it as it is there), and that head is proved. The
project's own command proves it, or, without one, the pull request's checks, none of them
waiting for a maintainer to approve its run. Only missing proof can be settled without a fix:
an operator answers `land` to an ask that names it. That holds for that commit and what the
ask named. This policy decides what happens once the gate holds.

## Ask before every merge

By default the land stage asks an operator before it merges anything, with what it would
do as its recommendation. An approval holds only at the commit it names: a pull request
that moved since is asked again.

A project that trusts the pack with some merges says which in its own policy. For
example:

```markdown
## Clear: merge without asking

- A bug fix that stays inside the defect it fixes and the tests that prove it.
- Tests, documentation and comments.

## Always ask

- A stored or wire format, a migration, authentication or permissions.
- Large changes: many packages, or a rewrite of a subsystem.
```

## How it merges

- **Squash.** A pull request merges as one squashed commit. A project that keeps its
  commits says `merge` here instead.
