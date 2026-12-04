# Triage policy

The pack's default triage policy. A project adds to it in
`.archon/sdlc/policy/triage.md`: triage reads this file first and the project's after
it, and where they conflict, the project's line wins.

- **Scope.** Judge whether an issue is in scope against the project's direction
  document. When the project has none, say so rather than invent its scope.
- **Ready means a run can start.** A strong issue states the problem, why it matters,
  the outcome wanted, what must not break, and how to tell it is done. A missing one is
  not by itself a reason to refuse. Scale the bar to the work:
  - A small bug needs the problem, the expected behavior and a way to recognise the
    fix, such as a reproduction, a failing test or a log.
  - A larger change needs a clear outcome. The planner shapes the rest and asks what it
    cannot decide.
- **Plan what is clear but under-shaped.** When the outcome is clear and the approach
  is open, route `plan` and say in the handoff what is missing. Size and vagueness are
  reasons to plan.
- **Build what is small and specified.** The issue names the behavior to change and
  how to recognise the result, the code shows where it lives, and no design choice is
  left.
- **Ask the author when no route can start.** At most five questions, each specific
  enough to answer. Never rewrite the author's text.
- **Closing without a person.** Triage may close two kinds of issue: a duplicate of an
  issue that is still open, and an issue a merged change already delivered. The close
  comment links that issue or change.
- **Everything else goes to a maintainer.** An issue that looks closable for any other
  reason (out of scope, obsolete, a duplicate of a closed issue) is an ask, with the
  reason it looks closable and a recommendation.
