# Land policy

The pack's default land policy. A project adds to it in `.archon/sdlc/policy/land.md`:
the land stage reads this file first and the project's after it, and where they
conflict, the project's line wins.

The land stage's gate is not policy. A script checks it, and nothing here can loosen it: the
pull request is open and targets the base branch, it merges cleanly, the latest review
approved its head (or an operator took it as it is there), no CI run waits for approval, and
its checks prove that head. Only the last can be settled without proof: an operator answers
`land` to an ask that names the checks. That holds for that commit and those checks. This policy decides what
happens once the gate holds.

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
