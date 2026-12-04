---
title: SDLC reference pack
description: The bundled sdlc-reference pack, a five-stage reference for building your own workflow packs.
category: reference
audience: [user]
sidebar:
  order: 4
---

Archon bundles one workflow pack, `sdlc-reference`. It turns a labelled issue into a merged pull request in five stages, one workflow each. It is a reference implementation: it works end to end, and it is small enough to read in one sitting, but it is not the factory we recommend running as it is. Copy it and adapt it to build your own pack.

- **For a software factory**, install [archon-software-factory](https://github.com/dynamous-community/archon-software-factory): `archon plugin add dynamous-community/archon-software-factory`. See [Software factory](/getting-started/sdlc-factory/).
- **For the queue-based `sdlc` pack** that shipped with Archon up to 0.18.0, install [Wirasm/archon-sdlc-pack](https://github.com/Wirasm/archon-sdlc-pack): `archon plugin add Wirasm/archon-sdlc-pack@v0.18.0`.

## The stages

Each stage works on the issue's [item](/reference/cli/#items), `issue-<n>`, and ends with an outcome. A decision that belongs to an operator becomes an ask on the item, and the run ends.

| Workflow | What it does | Outcomes |
|---|---|---|
| `archon-triage` | Checks the issue against the code and decides what it needs next. May ask its author questions or close a duplicate. | `plan`, `build`, `questions`, `blocked`, `close`, `ask`, `not_triaged` |
| `archon-plan` | Chooses the approach and writes the steps and how to prove them. Finds the cause of a bug first. | `planned`, `ask` |
| `archon-build` | Builds the change, pushes it and opens a draft pull request. Fixes it when it comes back. | `built`, `replan`, `ask` |
| `archon-review` | Reviews the code and the tests in parallel, then posts one verdict on the pull request. | `approve`, `return`, `ask` |
| `archon-land` | Checks the pull request, its checks and its threads, then merges it, sends it back, or asks. | `merged`, `return`, `ask` |

The pack's bindings, installed with [`archon pack bindings sdlc-reference`](/reference/cli/#pack-bindings), start the next stage when a run ends with an outcome or when an operator answers an ask. `archon pack graph sdlc-reference` draws them. [Items, stages and bindings](/guides/items-and-stages/) explains the model with this pack as its example.

## Where the files are

The source is [`.archon/workflows/sdlc-reference/`](https://github.com/coleam00/Archon/tree/dev/.archon/workflows/sdlc-reference) in the Archon repository:

- one folder per stage, each with its workflow YAML and its prompt in `commands/`;
- `.pack/pack.yaml`: the one setting (`ci`), the forge operations the pack needs, and the bindings;
- `.shared/policy/`: the default policy text (`triage.md`, `land.md`, `asks.md`). A project overrides it in `.archon/sdlc/policy/<name>.md`;
- `README.md`: setup, running an issue by hand, installing the bindings, and how to copy the pack;
- `CONSTITUTION.md`: how the pack is written and why.

A project sets `ci` in `.archon/packs/sdlc-reference.yaml`. The default land policy asks an operator before every merge.

For setup and a walkthrough, read the [pack README](https://github.com/coleam00/Archon/tree/dev/.archon/workflows/sdlc-reference).
