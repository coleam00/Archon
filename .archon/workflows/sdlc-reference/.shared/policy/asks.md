# Asks

The pack's default guidance for a question a stage leaves for an operator. A project
adds to it in `.archon/sdlc/policy/asks.md`.

A stage that needs a decision it cannot make ends with an ask. The run completes, the
question opens on the issue's item, and the answer starts the next run: the stage the
chosen option names, or this stage again with the answer as a decision already made.
The operator decides from the ask alone, without opening the run, and may be a person
or that person's agent.

- **Ask only what is not yours to decide.** The issue can be read two ways that lead to
  different changes; doing it gives up something the project holds to; or the answer
  depends on where the project is going. Do not ask what a policy, the issue, its
  comments or an earlier answer already decided, what you can find out by reading or
  running, or for permission to do your work.
- **Ask everything at once.** Find every decision you need, not only the first: each
  further round costs a whole run.
- **`question`**: one sentence that names the issue or pull request by number and the
  decision, answerable by picking an option.
- **`context`**: what is at stake. What happens either way, the evidence behind your
  recommendation and what would change it, and whether the work waits or goes stale
  while nobody answers. End with the links the decision rests on.
- **`options`**: at least two, each with a kebab-case `id`, what it `does` and what it
  `cost`s. When the workflow declares its own options (review and land do), write
  none: the workflow owns them, because the chosen option is what starts the next
  stage. Every ask also offers `other`, answered in words; never declare an option with
  that id.
- **`recommendation`**: the `option` you would choose and `why`. When you have no basis
  to choose, write `{ "option": null, "why": "<why, and what would let you choose>" }`.
- **`artifacts`**: the reports the operator should read to decide, or an empty list.

Every later stage on the item gets the answers as `answers`, oldest first. Build on an
answer; never ask it again.
