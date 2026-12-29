---
title: SDLC reference pack
description: The bundled sdlc-reference pack, five stages from a labelled issue to a merged pull request, written to teach how to build a pack.
category: reference
audience: [user]
sidebar:
  order: 4
---

Archon bundles one workflow pack, `sdlc-reference`. It turns a labelled issue into a merged pull request in five stages, one workflow each. It works end to end, and it is written to be read: use it to learn how to build a pack of your own.

It is not the factory we recommend running. For that, install the [software factory](/getting-started/sdlc-factory/).

| Workflow | What it does | Outcomes |
|---|---|---|
| `archon-triage` | Checks the issue against the code and decides what it needs next | `plan`, `build`, `questions`, `blocked`, `close`, `ask`, `not_triaged` |
| `archon-plan` | Chooses the approach and writes the steps | `planned`, `ask` |
| `archon-build` | Builds the change and opens a draft pull request; fixes it when it comes back | `built`, `replan`, `ask` |
| `archon-review` | Reviews the code and the tests in parallel, then posts one verdict | `approve`, `return`, `replan`, `ask` |
| `archon-land` | Reads the facts in a script, judges the rest with an agent, and merges in a script | `merged`, `waiting`, `return`, `ask` |

Each stage works on the issue's [item](/reference/cli/#workflow-items), `issue-<n>`. The pack's [bindings](/reference/workflow-language/#pack-bindings) start the next stage when a run ends with an outcome, when an operator answers an ask, or when the checks a change waits for finish. `archon pack graph sdlc-reference` draws them.

The [pack README](https://github.com/coleam00/Archon/tree/dev/.archon/workflows/sdlc-reference) says how to run it, reads one stage closely, lists where each engine feature is shown, and has a small second pack to start your own from.
