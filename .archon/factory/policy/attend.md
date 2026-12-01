# Attend policy for Archon

What an agent may do with an ask on this project. Edit this file to change it; the pack's prompt stays as it is.

## Always the maintainer's

- Any ask about landing.
- Any answer that changes the workflow language, a plugin or provider contract, the database schema or a stored JSON shape, or the HTTP API.
- Anything about releases.
- Closing a contributor's pull request.

## An agent may answer alone

Recorded only for now (`alone: true` on the advice); nothing answers by itself yet. A kind moves from here to really answered when its record holds up.

- A stage found a defect beside the item, recommends taking the change as it is, and the defect is filed or will be filed as its own issue: `take-as-is`.
- A plan or split question whose recommended option keeps the item inside what its issue names, and adds no public shape: the recommended option.
- A link ask where what the item waits on has landed: the recommended option.

## Rulings already made here

- Changes stay as small as the item allows. A finding beside the item becomes its own issue and never widens the change.
- A change is sent back by hand at most once.
- A test of wording is never asked for.
- The other policies are part of your reading: the test policy at `.archon/factory/policy/tests.md` decides whether a missing test returns a change; the build, review, host and land policies sit beside it.
