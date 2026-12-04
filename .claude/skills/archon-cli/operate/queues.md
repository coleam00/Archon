---
name: archon-cli-queues
description: Drive the bundled sdlc-reference pack: its five stages, running a stage by hand on an issue's item, following the item, answering what a stage asks, round limits, and installing the bindings that chain the stages. Read when running or tending the reference pack.
---

# Driving the SDLC reference pack

Archon bundles one workflow pack, `sdlc-reference`. It turns a labelled issue into a
merged pull request, but it is a reference implementation for operators learning to
build their own packs, not the recommended factory. For a factory to run as it is, use
`dynamous-community/archon-software-factory`, which ships its own skill:

```bash
archon plugin add dynamous-community/archon-software-factory
archon skill add ~ --pack dynamous-community/archon-software-factory
```

The queue-based `sdlc` pack that shipped up to 0.18.0 lives at
`Wirasm/archon-sdlc-pack` (`archon plugin add Wirasm/archon-sdlc-pack@v0.18.0`).

The pack's README owns setup and operation:
`https://github.com/coleam00/Archon/tree/dev/.archon/workflows/sdlc-reference`.

## The stages

Each stage is one workflow that works on the issue's item, `issue-<number>`, and ends
with an outcome. When a decision belongs to an operator, it ends with an ask on the item.

| Workflow | One run | Ends with |
|---|---|---|
| `archon-triage` | Checks the issue against the code and decides what it needs next. May ask its author questions or close a duplicate. | `plan`, `build`; `questions`, `blocked`, `close` (the item is done for now); `ask`; `not_triaged` |
| `archon-plan` | Chooses the approach and the steps, and how to prove them. | `planned`; `ask` |
| `archon-build` | Builds, pushes and opens a draft pull request. Fixes it when it comes back, in the same session. | `built`; `replan`; `ask` |
| `archon-review` | Code and test reviewers in parallel, then one verdict posted on the pull request. | `approve`; `return`; `ask` |
| `archon-land` | Checks the pull request, its checks and threads, then merges it, sends it back, or asks. | `merged`; `return`; `ask` |

With the bindings installed, a label `archon-triage` on an issue starts triage, and each
outcome starts the next stage. `archon pack graph sdlc-reference` draws the chain.

## Running a stage by hand

Every stage runs by hand on an item. Launch from a clone of the repository the pack
works on:

```bash
archon workflow run archon-triage --item issue-<n> --input issue=<n>
```

Without bindings, start each next stage the same way. A stage that continues the change
(review, land, and build after it came back) runs on its branch: add
`--branch <head-branch>`.

## Following an item

```bash
archon workflow runs --item issue-<n>          # every run, its outcome, open asks
archon workflow runs --item issue-<n> --json   # the same, with each run's result
```

Each stage's result names its report by path (`triage.md`, `plan.md`, `build.md`,
`land.md`).

## Answering what a stage asks

An ask is on the item, with no paused run behind it:

```bash
archon workflow attention
archon workflow answer --ref ask:<id> --choose <option>
```

With the bindings installed, the answer starts the next stage, so you don't relaunch:

- An ask from triage, plan or build starts that same stage again, with every answer on
  the item as decisions made.
- An ask from review offers `send-back` (the builder continues with your answer, and the
  change is reviewed again), `take-as-is` (land takes the change with its open findings)
  and `stop` (nothing more runs; finish or close the change by hand).
- An ask from land offers `land` (approves the pull request at the commit the ask
  names; land runs again and merges it if nothing changed), `send-back` and `stop`.

The default land policy asks before every merge, so expect a land ask on every item
unless the project's `.archon/sdlc/policy/land.md` says what may merge without asking.

Answer as `managing-runs.md` ("Answering a decision well") describes. When the
recommendation fits the user's standing direction, answer it yourself; when it is
unclear or risky, bring it to the user with the ask's own summary.

## Round limits

A change goes back to its builder at most three times from review and three times from
land, counted again after a new plan. A plan sent back by the build is planned again at
most twice. Past a limit the engine starts nothing and `archon workflow attention` lists
the item, so an operator decides.

## Installing the bindings

Follow the README's "Run it" section. Ask the user before anything that writes to the
tracker or the repository, starts a run, or registers a binding.

```bash
archon plugin add coleam00/Archon/plugins/forge-github   # for github.com
archon pack bindings sdlc-reference --repo github.com/<owner>/<name>
archon trigger add <file>       # each run-ended and asks-settled file it printed
archon trigger check
```

`pack bindings` prints where the label binding goes. An install that receives no
webhooks reads labels by polling; `archon workflow wake schedule install` keeps it
running.

The one setting is `ci` (`forge` or `none`) in `.archon/packs/sdlc-reference.yaml`.
Policy text at `.archon/sdlc/policy/<name>.md` (`triage.md`, `land.md`, `asks.md`) adds
to the pack's defaults; where they conflict, the project's wins.
