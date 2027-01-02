---
title: "Example: two agents disagree, then an operator decides"
description: Read this when two agents should work until they agree, and an operator should decide only when they do not.
category: guides
area: workflows
audience: [user, operator]
sidebar:
  order: 27
---

An editor changes a text and a checker compares it with the facts. When both are content, the run ends without asking anyone. After three rounds without agreement, an operator chooses, and the choices depend on who still objects.

- **The limit is not a failure.** `on_exhausted: complete` lets the run go on after round three, with `agreed: false`.
- **Code decides whether they agree.** Each agent returns a list of objections. Two empty lists mean agreement, so no agent can say "fine" beside an open objection.
- **Code makes the choices.** `verdict` offers "The checker is right" only when the checker objects. `options: $rounds.output.options` puts them in the question.
- **Every choice is carried out.** `settle` makes one last edit for the side that won, and `result` returns the text.

## The workflow

```yaml
name: agree-or-ask
description: An editor and a checker work on a text until both agree. After three rounds an operator decides.
model: small
inputs:
  request: { required: true, description: "What the editor should do with the text" }
  text: { required: true }
  facts: { required: true, description: "What the text may claim" }
returns: { node: result, outcome: outcome, ends: [agreed, decided, dropped] }
nodes:
  - id: rounds
    loop:
      max_iterations: 3
      on_exhausted: complete        # no agreement is a normal ending, not a failure
      until_bash: 'agreed=$verdict.output.agreed; [ "$agreed" = true ]'
      nodes:
        - id: editor
          allowed_tools: []
          context: fresh
          prompt: |
            You are the editor. Do what the request says with the text, and return the whole text.
            In objections, list what still keeps it from meeting the request and you cannot repair,
            such as a fact that is missing. Never invent a fact. Leave the list empty when you
            would publish the text as you return it.

            Request: $INPUTS.request
            Facts: $INPUTS.facts
            Text: $INPUTS.text

            Your version of the last round, if there was one. Go on from it:
            $LOOP_PREV.verdict.output.text
            What was objected to then. Settle it, or keep the text when you are right:
            $LOOP_PREV.verdict.output.objections
          output_format:
            type: object
            properties:
              text: { type: string }
              objections: { type: array, items: { type: string } }
            required: [text, objections]
            additionalProperties: false

        - id: checker
          depends_on: [editor]
          allowed_tools: []
          context: fresh
          prompt: |
            You are the checker. Compare each claim in the text with the facts. In objections, list
            each claim that the facts contradict or do not contain, with the smallest correction.
            Style is not your job. Leave the list empty when every claim stands.

            Facts: $INPUTS.facts
            Text: $editor.output.text
          output_format:
            type: object
            properties:
              objections: { type: array, items: { type: string } }
            required: [objections]
            additionalProperties: false

        # Code decides whether they agree, and makes the choices from who still objects.
        - id: verdict
          depends_on: [checker]
          runtime: bun
          with: { editor: $editor.output, checker: $checker.output }
          script: |
            import { emit, input } from 'archon:script';
            const editor = JSON.parse(input('editor'));
            const checker = JSON.parse(input('checker'));
            const open = Object.entries({ editor: editor.objections, checker: checker.objections })
              .filter(([, objections]) => objections.length > 0);
            emit({
              agreed: open.length === 0,
              text: editor.text,
              objections: open.map(([who, list]) => `The ${who} objects:\n- ${list.join('\n- ')}`).join('\n\n'),
              options: [
                { id: 'as-it-stands', label: 'Take the text as it stands', does: 'The text is not changed again, whatever you add as a remark.' },
                ...open.map(([who]) => ({
                  id: who, label: `The ${who} is right`,
                  does: `One more edit settles what the ${who} objects to, with your remark. Nobody checks it.`,
                })),
                { id: 'drop', label: 'Drop the text', does: 'The run ends without a text.' },
              ],
            });
          output_format:
            type: object
            properties:
              agreed: { type: boolean }
              text: { type: string }
              objections: { type: string }
              options:
                type: array
                items:
                  type: object
                  properties: { id: { type: string }, label: { type: string }, does: { type: string } }
                  required: [id, label, does]
                  additionalProperties: false
            required: [agreed, text, objections, options]
            additionalProperties: false

  - id: decide
    depends_on: [rounds]
    when: "$rounds.output.agreed == false"
    wait:
      form: select
      options: $rounds.output.options
      attention: |
        An editor and a checker do not agree on this text after three rounds. What happens with it?

        The request was: $INPUTS.request

        $rounds.output.objections

        The text:
        $rounds.output.text

  - id: settle
    depends_on: [decide]
    when: "$decide.output.decision == 'editor' || $decide.output.decision == 'checker'"
    allowed_tools: []
    context: fresh
    prompt: |
      Two agents did not agree on the text below. An operator decided that the
      $decide.output.decision is right, and added: "$decide.output.text"
      Change the text so that this side's objections are settled. Change nothing else.

      $rounds.output.objections

      Facts: $INPUTS.facts
      Text: $rounds.output.text
    output_format:
      type: object
      properties: { text: { type: string } }
      required: [text]
      additionalProperties: false

  - id: result
    depends_on: [rounds, decide, settle]
    trigger_rule: none_failed_min_one_success
    runtime: bun
    with:
      last: $rounds.output.text
      decision: { from: $decide.output.decision, if_skipped: "" }
      settled: { from: $settle.output.text, if_skipped: "" }
    script: |
      import { emit, input } from 'archon:script';
      const decision = input('decision');
      const edited = decision === 'editor' || decision === 'checker';
      if (decision === 'drop') emit({ outcome: 'dropped', text: '' });
      else emit({ outcome: decision ? 'decided' : 'agreed', text: input(edited ? 'settled' : 'last') });
    output_format:
      type: object
      properties:
        outcome: { type: string, enum: [agreed, decided, dropped] }
        text: { type: string }
      required: [outcome, text]
      additionalProperties: false
```

## Run it

Save the workflow as `.archon/workflows/examples/agree-or-ask/agree-or-ask.yaml` in your project. This request cannot be met from the facts, so the run will probably end in a question:

```bash
archon validate workflows agree-or-ask
archon workflow run --workflow agree-or-ask --project your-project \
  --input text="The bike shed at the station opens." \
  --input facts="The shed opens on 4 May. It holds 60 bikes. Its cost is not published." \
  --input request="Two friendly sentences for the newsletter. It prints nothing about a building without its cost in euros."
```

The run prints the question and a command for each choice. Copy the one you want: `checker` is offered only when the checker still objects, and `editor` only when the editor does. Add your remark, then continue the run:

```bash
archon workflow answer --ref <ref> --choose <choice> --text "Keep it to two sentences."
archon workflow resume --run <run-id>
archon workflow get <run-id> --json
```

A running `archon serve` or `archon workflow wake` makes the `resume` unnecessary. `result.value` has the text, and `outcome` is `agreed`, `decided` or `dropped`.

## What it does not guarantee

- **Two agents that agree can both be wrong.** Agreement ends the loop without a question, and nobody is told. If a mistake is costly, ask every time: remove the `when:` from `decide`.
- The checker knows only the `facts` you pass. It cannot see that one of them is wrong or missing.
- Nobody checks the last edit after "The editor is right" or "The checker is right".
- An objection can be mistaken, or come back in other words. The question shows what each side wrote, not who is right.

## Change it

- Replace the two prompts to use it for other work, such as a plan and its critic. Keep the lists of objections.
- To change the number of rounds, change `max_iterations` and the "three" in the question.
- `allowed_tools: []` keeps the agents from opening anything else. Codex has no tool lists and refuses the run: remove the three lines there.
- Its [fixtures](https://github.com/coleam00/Archon/tree/dev/.archon/workflows/examples/agree-or-ask/fixtures) cover each ending without a model, also the round limit. Put them in `fixtures/` beside your copy and run `archon workflow test agree-or-ask`, in a Git repository with at least one commit.
