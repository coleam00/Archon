# SDLC reference pack constitution

How this pack is written. The workflow language is governed by [`workflow-language-constitution.md`](../../workflow-language-constitution.md) and project-wide judgment by [`AGENTS.md`](../../../AGENTS.md).

## It teaches first

The pack exists so operators can read it and build their own. Every file earns its place by making the five stages work. A feature is shown once, where the job needs it, and never added to show it off. When a change makes the pack too long to read in one sitting, it belongs in the [software factory](https://github.com/dynamous-community/archon-software-factory) instead.

## YAML coordinates, code computes, agents judge

- **YAML** says what the engine must see: the stages, their order, their outcomes and what follows each one.
- **Agents** do the work that needs judgment, which is most of it. A new step starts as an agent with a small typed output.
- **Code** does a step only when it has one right answer and getting it wrong is costly. Here that is the merge: a script reads the facts, and a script merges. The rule itself is a pure function with a test, apart from the reads and writes around it.

Where the engine lacks something the pack needs, that is an engine issue to file, not a script to write.

## Every stage ends

A stage never pauses or sleeps. It ends with an outcome. A decision that is not its own is an ask on the item, and something it waits for is a wait on the item. Every way back has a limit.

## Nodes talk in typed values

Values pass through `output_format`, outcomes, inputs and answers, never through prose another node parses. A report too large for an output is a file the output names by its path.

## Prompts are plain

Short paragraphs, plain words, one name for each thing. A prompt says what good looks like and trusts the agent to get there. No history, no tracker references, no provider or model names, and nothing specific to one repository: a project's opinions go in its policy files. A rule two prompts need is one policy file both read.

## Tests

`gate.test.ts` holds the rules that guard the merge, including what a wrong model answer must not do. The fixture shows a dry run of a path that needs no agent. The wiring is checked by `archon validate workflows`, `archon pack bindings` and `archon trigger check`, and an agent's judgment by real issues. Nothing tests a prompt's wording or the shape of the YAML.
