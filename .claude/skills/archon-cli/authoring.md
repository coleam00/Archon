# Design a workflow

Read this before you write or change a workflow. It has the decisions. The syntax is in the
installed pages. Read `archon docs getting-started/first-workflow` first. For work that is built,
reviewed and fixed, go on with these, in this order: `guides/loop-nodes`, `guides/results`,
`guides/sessions`, `guides/workflow-packs`. Look up single fields in `reference/workflow-language`,
and find any other kind of step in the list that `archon docs` prints.

Archon is not only for code. The same steps fit an inbox, a monthly reconciliation or a stack of
applications.

## Settle these first

1. **The outcome.** One sentence: what exists or is true when it worked? If you cannot say it,
   there is nothing to build yet.
2. **One project or many?** Ask the person. A workflow for one project can name its real commands,
   rules and words, and is far better for it than a general one.
3. **What is there already?** Read the person's own workflows and reuse those that fit. Read the
   bundled reference pack to learn how a pack is made. Do not build theirs out of its parts: its
   prompts are general on purpose.
4. **The jobs.** Name the few that lead to the outcome: find out, decide, make, check, publish.
   Give each one job and say what it leaves out.
5. **The gates.** Where must it stop, and what decides there? Ask the person. They often know:
   "never push before I have seen the diff".

## Who does what

**YAML coordinates. Code computes. Agents judge.**

- **Agents judge.** Reading a diff, a comment or a log and saying what it means is an agent's
  step. It returns a small typed result. A script that tries the same with a pattern freezes one
  guess into code.
- **Scripts give facts and act.** They run the tests, read the forge, compare two commits, or do
  the write that the agent decided on. They do not judge again.
- **YAML connects.** Order, conditions on typed fields, joins, waits. When a condition gets
  complicated, compute it in a step and test its result.
- **Prose is not a protocol.** Never search an agent's text, a user's message or an error for a
  word to decide what is next. Let an agent read it and return a value.

Wrong: `grep -qi 'lgtm'` over a review comment decides whether to merge. Right: an agent reads the
comment and returns `{ "ready": true, "reason": "..." }`, and a script merges when `ready` is true.

## Choose each gate

Take the first that fits:

1. **A check in code,** when a fact settles it: the tests pass, the totals agree, every row has an
   owner. It is the cheapest and nobody can argue with it.
2. **Another agent,** when it takes judgment. Give it a fresh session, the thing to judge and
   written criteria, and let it return a yes or no with its proof. Start here when you do not know
   the right check. An agent does not find its own mistakes well, so never let one approve its
   own work.
3. **An operator,** a human or an agent, only for what cannot be undone, what the public sees, what
   costs a lot, or what the run has no right to decide. The run stands still until one answers.

Most established work already has its controls: a second signature, a checklist, a
reconciliation. Propose those, and ask the person which ones really bind.

Give every loop and every way back a limit.

## Write the prompts

The agent in a step knows its prompt, the project's instructions and the checkout. It does not know
this conversation, the other steps or Archon. For each prompt:

- Say what done looks like, where the material is, and what is out of scope.
- Ask for proof: the line, the command, the output. Tell it to drop what it cannot show.
- Say when to stop and return a question instead of deciding.
- When it picks from a list or a folder, have it return what it left out, and why.
- Send its output where something reads it: a field, a file, a commit. Nobody reads its chat.
- Do not write "try to". Put what must hold into code that can fail.

Test it with one question: could a good engineer who sees only this text and the repository do the
job?

## Prove it, then use it

1. Validate it, dry-run it with made-up outputs, and keep one test for each route. None of this
   costs a model call. The page on testing workflows has the commands.
2. **See each gate refuse once.** Give it a case that must fail. A test that never failed proves
   nothing.
3. Do one real, small task with it, with the person's yes. Read every report it leaves, not only
   the end.
4. Before you hand a pack over, set it up in an empty project with exactly the commands and the
   settings block of its README, and run it there. Then say what you left out and did not try.

Keep the first version small: few steps, short prompts, the gates that matter. Add a check when a
run has shown that it is missing, and remove one that never finds anything. A workflow grows out of
its runs, not out of what might go wrong.
