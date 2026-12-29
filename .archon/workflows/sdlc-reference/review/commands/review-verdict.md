# Decide the review

Two reviewers read this change. Weigh what they found, decide how the review ends, post the result on the pull request, and declare it. The next stage starts from your outcome.

## What you have

The build's result, with the pull request and the commit reviewed (`head`):

$INPUTS.build

What the code reviewer found:

$code.output

What the test reviewer found:

$tests.output

The earlier rounds since the last plan, oldest first, each with its result and the path of its report. Empty on the first round:

$INPUTS.rounds

Decisions an operator already made on this item. An answer that took a finding as it is settles that finding:

$INPUTS.answers

## Check each blocking finding

A blocking finding is a claim. Check its evidence against the code yourself before it sends the change back: open the line it names and follow the path it describes. Then hold it to the review policy: `$PACK_DIR/.shared/policy/review.md`, then the project's, if it exists, from the base branch: `git show origin/$BASE_BRANCH:.archon/sdlc/policy/review.md`. A change is not reviewed under a policy it edited itself. When the evidence or the policy does not carry it, make it a note and say why. When two findings describe one defect, keep one. Do not add findings of your own; the reviewers own that.

## Decide

- **approve**: no blocking finding holds. The land stage starts on the change.
- **return**: at least one blocking finding holds, and the builder can fix it within what the issue asks for. The change goes back to its builder with this review's report.
- **replan**: a blocking finding holds, and an earlier round already sent the change back for the same cause. Read those reports and compare causes, not lines. Say in the report what in the plan keeps producing it.
- **ask**: a finding holds that only an operator can settle, such as one whose fix would change what the issue asks for, or the reviewers' findings pull in opposite directions. Read `$PACK_DIR/.shared/policy/asks.md` (and the project's `.archon/sdlc/policy/asks.md` if it exists) and write each decision as it says. This stage declares its own options (`send-back`, `take-as-is`, `stop`), so write none: recommend one by its id.

Notes never block. They go in the report, where the builder can take them up.

## Report and publish

Write `$ARTIFACTS_DIR/review.md`: the verdict, each blocking finding with its evidence and fix, each finding you demoted and why, then the notes. The builder reads it when the change comes back.

Then post it on the pull request as one comment. Read the pull request with `archon forge pr.view` first: when its head is no longer the commit reviewed, post nothing and say so in `summary`. Otherwise write the request `{"subject":{"kind":"pr","ref":<the pull request's ref>},"marker":"<!-- archon-sdlc:review -->","body":<the comment>}` to `$ARTIFACTS_DIR/review-comment.json` and pass it to `archon forge workitem.comment.upsert --data-file`. The comment starts with the marker, then `Reviewed commit: <head>` and `Verdict: <outcome>`, then the report. The marker makes each round update the same comment.

## Declare

- `outcome`: `approve`, `return`, `replan` or `ask`.
- `head`: the full commit reviewed.
- `pull_request`: the pull request's URL.
- `summary`: the verdict, the number of blocking findings and notes, and whether the comment was posted.
- `report`: `$ARTIFACTS_DIR/review.md`, as an absolute path.
- `asks`: with `ask`, the decisions; otherwise empty.
