# SDLC reference pack constitution

How this pack is written. The workflow language is governed by
[`workflow-language-constitution.md`](../../workflow-language-constitution.md) and
project-wide judgment by [`AGENTS.md`](../../../AGENTS.md).

## It teaches first

The pack exists so operators can read it and build their own. Every file must earn its
place by teaching something or by making the five stages work. A feature the pack does
not need to work is not added to show it off. When a change makes the pack harder to read
in one sitting, it belongs in the
[software factory](https://github.com/dynamous-community/archon-software-factory)
instead.

## YAML coordinates, agents judge

A stage is an agent node with a prompt and a small typed output. The engine owns
everything between stages: the item, the hand-off, asks and answers, the checkout a stage
continues in, round limits and the merge record. The pack keeps no record of its own and
has no scripts. Where the engine lacks something the pack needs, that is an engine issue
to file, not a script to write.

## Every stage ends

A stage never pauses for an operator. It ends with an outcome, and a decision that is not
its own is an ask on the item. Every way back to the builder has a limit.

## Nodes talk in typed values

Stages pass values through `output_format`, outcomes, `result_of` inputs and answers,
never through prose another node parses. A report too large for an output is a file the
output names by its path.

## Prompts are plain

Short paragraphs, plain words, one name for each thing. A prompt says what good looks
like and trusts the agent to get there. No history, no tracker references, no provider or
model names, and nothing specific to one repository: a project's opinions go in its
policy files.

## No pack tests

`archon validate workflows`, `archon pack bindings` and `archon trigger check` check the
wiring. Agent judgment is checked on real issues.
