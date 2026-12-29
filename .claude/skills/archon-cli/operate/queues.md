---
name: archon-cli-queues
description: Drive the bundled sdlc-reference pack: its five stages, running a stage by hand on an issue's item, following the item, answering what a stage asks, and registering the bindings that chain the stages. Read when running or tending the reference pack.
---

# Driving the SDLC reference pack

Archon bundles one workflow pack, `sdlc-reference`. It turns a labelled issue into a
merged pull request, and it exists to teach how to build a pack. Recommend the software
factory for a factory to run; it ships its own skill:

```bash
archon plugin add dynamous-community/archon-software-factory
archon skill add ~ --pack dynamous-community/archon-software-factory
```

The queue-based `sdlc` pack that Archon bundled up to 0.21 is a plugin now:
`archon plugin add Wirasm/archon-sdlc-pack`.

The pack's README owns setup and says what each stage does and which outcome starts what:
`https://github.com/coleam00/Archon/tree/dev/.archon/workflows/sdlc-reference`.
`archon pack graph sdlc-reference` draws the stages.

## Run a stage by hand

The stages are `sdlc-triage`, `sdlc-plan`, `sdlc-build`, `sdlc-review` and
`sdlc-land`. Each works on the issue's item and ends with an outcome:

```bash
archon workflow run --workflow sdlc-triage --project <project> --item issue-<n> --input issue=<n> --no-follow
archon workflow runs --item issue-<n>
```

Without bindings, start each next stage the same way. Review, land, and a build that came
back work on the build's branch: add `--adopt <build-run-id>`.

## Register the bindings

Ask the user before you register a binding, start a run, or write to the tracker or the
repository.

```bash
archon plugin add coleam00/Archon/plugins/forge-github   # for github.com
archon pack bindings sdlc-reference --repo github.com/<owner>/<name> --labellers <login> --apply
archon trigger check
archon workflow wake schedule install                    # or a running archon serve
```

After that, the label `sdlc-triage` on an issue starts triage and each outcome starts
the next stage.

Run `--apply` again after a pack update. A binding the user turned off, with
`archon trigger remove` or `archon event remove`, stays off.

## Answer what a stage asks

An ask is on the item, with no paused run behind it. The answer starts the next stage:

```bash
archon workflow attention
archon workflow answer --ref ask:<id> --choose <option> --text "<reason>"
```

- An ask from triage, plan or build starts that stage again with your answer.
- Review offers `send-back` (the builder continues), `take-as-is` (land takes the change
  with its open findings) and `stop`.
- Land offers `land` (approves the pull request at the commit the ask names), `send-back`
  and `stop`. The default land policy asks before every merge.

Past a round limit nothing starts, and `archon workflow attention` lists the item as
stopped.

The one setting is `validate_command`, for a project without CI, in
`.archon/packs/sdlc-reference.yaml`. Policy text in `.archon/sdlc/policy/<name>.md`
(`triage`, `review`, `land`, `asks`) adds to the pack's defaults and wins where they
conflict.
