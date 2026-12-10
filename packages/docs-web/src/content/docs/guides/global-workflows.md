---
title: Global Workflows, Commands, and Scripts
description: Define user-level workflows, commands, and scripts that apply to every project on your machine.
category: guides
area: workflows
audience: [user]
status: current
sidebar:
  order: 9
---

Workflows placed in `~/.archon/workflows/`, commands in `~/.archon/commands/`, and scripts in `~/.archon/scripts/` are loaded globally -- they appear in every project and can be invoked from any repository. Repo-specific files take precedence over home-scoped files with the same name.

## Paths

```
~/.archon/workflows/
~/.archon/commands/
~/.archon/scripts/
```

Or, if you have set `ARCHON_HOME`:

```
$ARCHON_HOME/workflows/
$ARCHON_HOME/commands/
$ARCHON_HOME/scripts/
```

Create the directories if they do not exist:

```bash
mkdir -p ~/.archon/workflows ~/.archon/commands ~/.archon/scripts
```

> **Note on location.** These are direct children of `~/.archon/` -- same level as `workspaces/`, `archon.db`, and `config.yaml`. Earlier Archon versions stored global workflows at `~/.archon/.archon/workflows/`; see [Migrating from the old path](#migrating-from-the-old-path) below.

## Supported layouts

Projects, home scopes and packs all allow one grouping folder. A packaged workflow is a workflow folder holding one YAML file directly, at the pack root or inside a group folder the pack declares in its `.pack/pack.yaml`. A project groups implicitly, since its workflows folder holds nothing but workflows; a pack declares its groups, since its root also holds whatever else its repository carries, such as tests and docs.

```text
~/.archon/workflows/
├── my-review.yaml              # ✅ top-level file
├── triage/                     # ✅ 1-level subfolder (grouping)
│   └── weekly-cleanup.yaml     # ✅ resolvable as `weekly-cleanup`
└── team/                       # ✅ a pack
    ├── .pack/pack.yaml         # groups: [flows, steps]
    ├── personal/
    │   └── personal.yaml       # exactly one direct YAML is required
    ├── flows/                  # ✅ a declared group: no YAML of its own
    │   └── release/
    │       └── release.yaml    # a workflow, one group deep
    └── steps/
        └── build/
            ├── compile-step.yaml   # any file name
            └── scripts/compile.ts
```

Grouping only organizes files: `release.yaml` above can `include:` the workflow in `steps/build/` by its YAML `name:`, and each grouped workflow keeps its own `commands/` and `scripts/`, the pack's `.shared/`, and `$PACK_DIR`.

Workflows of one scope are keyed by file name, so a top-level `deploy.yaml`, a grouped `team/deploy.yaml` and a packaged `team/deploy/deploy.yaml` hold the same key in one scope, and only one of them loads. Give each file a unique name. A workflow in a pack's group is keyed by its path instead (`team/flows/deploy/deploy.yaml`), so files in different group folders may share a name; its `name:` must still be unique.

Inside a pack, each folder of a declared group that holds YAML loads as a workflow, whatever its file is named. A folder the pack does not declare is never read deeper, so a pack can keep test data and docs, such as `tests/cases/example.yaml`, beside its workflows. A declared group that is missing or holds YAML of its own is reported as a load error, and YAML in a group's folder that is not a workflow fails to load as one. YAML deeper than one group is not loaded. A dot directory (`.shared`, `.github`) and a `fixtures` folder are never read, at the pack root or in a group. A workflow folder with two or more direct YAML files is reported as invalid rather than ignored silently.

Commands resolve by **filename without extension**. Project, global, and bundled workflows launch and compose by their exact, case-sensitive YAML **`name:`**, regardless of which subfolder the file lives in. Launch [installed pack entrypoints](#installed-workflow-packs) by their qualified **`owner/plugin:entrypoint`** name; references within that pack can use the YAML `name:`. Duplicate basenames within the same scope are a user error -- keep each name unique within `~/.archon/commands/` (or `<repoRoot>/.archon/commands/`), across whatever subfolders you use.

## Load Priority

1. **Bundled defaults** (lowest priority) -- the `archon-*` workflows/commands embedded in the Archon binary.
2. **Global / home-scoped** -- `~/.archon/workflows/`, `~/.archon/commands/`, `~/.archon/scripts/` (override bundled by filename).
3. **Repo-specific** -- `<repoRoot>/.archon/workflows/`, `<repoRoot>/.archon/commands/`, `<repoRoot>/.archon/scripts/` (override global by filename).

Same-named legacy/shared files at a higher scope win. Packaged commands and scripts resolve only within their owning pack and never fall through to another scope.

## Installed workflow packs

A workflow pack published on GitHub installs for every project on this Archon with [`archon plugin add`](/reference/cli/#plugin). Installed packs are a fourth source next to bundled, global and project, outside the precedence above.

A plugin root is a directory containing `archon-plugin.json` and one pack in the packaged layout. A repository can contain one or more plugin roots, at the repository root or in subdirectories. Each root installs independently using `owner/repo[/path]`. This example shows a single plugin root:

```text
review-kit/                     # plugin root: owner/repo or owner/repo/<path>
├── archon-plugin.json
├── .shared/                    # modules and documents the pack's scripts use
│   ├── metric-views.json       # optional overview cards for the console
│   ├── item-metrics.json       # optional per-item figures for archon metrics
│   ├── scripts/preflight.ts    # a script any workflow of the pack can name
│   └── util.ts
├── .github/workflows/ci.yml    # a dot directory: never a workflow folder
├── tests/cases/smoke.yaml      # tests/ is no declared group: not read
├── review/                     # an entrypoint
│   ├── review.yaml
│   ├── commands/scope.md
│   └── scripts/check.ts
└── helper/                     # a support workflow
    ├── helper.yaml
    └── commands/summarize.md
```

The whole plugin directory is installed, so a pack at the repository root can keep its CI configuration, tests and README next to its workflows. Only folders holding exactly one direct YAML file load as workflows, at the plugin root or in a [group the pack declares](#supported-layouts); an entrypoint such as `flows/review/review.yaml` names a grouped one.

```json
{
  "schemaVersion": 1,
  "kind": "workflow-pack",
  "name": "review-kit",
  "description": "Review workflows",
  "compatibility": { "archon": ">=0.11.0" },
  "entrypoints": { "review": "review/review.yaml" }
}
```

- **Identity.** An entrypoint is listed and run as `owner/plugin:entrypoint`: `owner` is the GitHub owner from the install id and `plugin` is the manifest `name`, so the pack above installed from `acme/review-kit` runs as `archon workflow run acme/review-kit:review`. The YAML `name:` is how workflows refer to each other inside the pack: in `include:`, `workflow:` and an input's `result_of`. A bare `result_of` names the pack's own workflow even when a project workflow has the same name; a name the pack does not hold names the project's workflow.
- **Support workflows.** Every workflow that is not an entrypoint is support. An entrypoint uses it with `include:` (by its YAML `name:`), and nothing else can run it: not the CLI, chat, the router, the API, another pack, or a project workflow. Inside a pack, a `workflow:` child run may launch another entrypoint of the pack by its YAML `name:`, but not a support workflow, because a child run is dispatch.
- **Names.** A qualified name matches exactly (case-sensitive) and never by suffix or substring, and a project or global workflow that declares an installed name is not loaded. Inside a pack, a reference to a YAML `name:` shared by multiple files fails discovery; when the files have distinct public identities, use a qualified identity such as `acme/review-kit:review` to select the intended target. Qualified identities take precedence over colliding authored names. Support identities use the YAML `name:`, so two support files with the same name also have the same public identity and fail discovery. Rename one support workflow and update its references; qualification cannot distinguish them.
- **Runs keep their revision.** A run freezes the pack at the commit it started with, and a `workflow:` child takes the packs its parent froze. `archon plugin update` or `remove` affects only runs that start afterwards.
- **Installed or copied.** An installed pack is read-only and changes only through `archon plugin update`. To change one for a single project, `archon plugin copy <id>` writes it to `.archon/workflows/<name>/`, where it is an ordinary project pack: its workflows run under their own `name:`, and `update` no longer touches it.
- **Trying a change before installing.** Pass the pack's own folder as the source, `archon workflow run <name> --workflow-source <pack folder>`, and it runs as that project pack without being copied or installed. See [A pack folder as the source](/reference/cli/#a-pack-folder-as-the-source).

## Practical Examples

### Personal Code Review

A workflow that runs your preferred review checklist on every project:

```yaml
# ~/.archon/workflows/my-review.yaml
name: my-review
description: Personal code review with my standards
model: sonnet

nodes:
  - id: review
    prompt: |
      Review the changes on this branch against main.
      Check for: error handling, test coverage, naming conventions,
      and unnecessary complexity. Be direct and specific.
```

### Custom Linting or Formatting Check

A workflow that runs project-agnostic checks:

```yaml
# ~/.archon/workflows/lint-check.yaml
name: lint-check
description: Check for common code quality issues across any project

nodes:
  - id: check
    prompt: |
      Scan this codebase for:
      1. Functions longer than 50 lines
      2. Deeply nested conditionals (>3 levels)
      3. TODO/FIXME comments without issue references
      Report findings as a prioritized list.
```

### Quick Explain

A simple workflow for understanding unfamiliar codebases:

```yaml
# ~/.archon/workflows/explain.yaml
name: explain
description: Quick explanation of a codebase or module
model: haiku

nodes:
  - id: explain
    prompt: |
      Give a concise explanation of this codebase.
      Focus on: what it does, key entry points, and how the main
      pieces connect. Keep it under 500 words.
      Topic: $ARGUMENTS
```

### Personal Command Helpers

Commands placed in `~/.archon/commands/` are available to every workflow on the machine. Useful for prompts you reuse across projects.

```markdown
<!-- ~/.archon/commands/review-checklist.md -->
Review the uncommitted changes in the current worktree.
Check for:
- Error handling gaps
- Missing tests
- Surprising API shapes
- Unnecessary cleverness
Be terse. Report findings grouped by file.
```

A workflow in any repo can then reference it:

```yaml
nodes:
  - id: review
    command: review-checklist
```

## Syncing with Dotfiles

If you manage your configuration with a dotfiles repository, you can include your global content:

```bash
# In your dotfiles repo
dotfiles/
└── archon/
    ├── workflows/
    │   ├── my-review.yaml
    │   └── explain.yaml
    └── commands/
        └── review-checklist.md
```

Then symlink during dotfiles setup:

```bash
ln -sf ~/dotfiles/archon/workflows ~/.archon/workflows
ln -sf ~/dotfiles/archon/commands  ~/.archon/commands
```

Or copy them as part of your dotfiles install script:

```bash
mkdir -p ~/.archon/workflows ~/.archon/commands
cp ~/dotfiles/archon/workflows/*.yaml ~/.archon/workflows/
cp ~/dotfiles/archon/commands/*.md    ~/.archon/commands/
```

This way your personal workflows and commands travel with you across machines.

## CLI and Web Support

The CLI, server, and Web UI discover home-scoped content automatically -- no flag, no config option.

```bash
# Lists bundled + global + repo-specific workflows
archon workflow list

# Run a global workflow from any repo
archon workflow run my-review
```

In the Web UI workflow builder, add a command node and enter the command name in
the inspector. The builder does not currently provide source-grouped command
browsing.

## Migrating from the old path

Earlier versions of Archon stored global workflows at `~/.archon/.archon/workflows/`
(with an extra nested `.archon/`). Archon no longer reads that location or warns about
it, and does not migrate workflows automatically. Set `ARCHON_HOME` in your shell to
your Archon home (default `~/.archon`). If `$ARCHON_HOME/workflows` does not exist, move
the old directory:

```bash
mv "$ARCHON_HOME/.archon/workflows" "$ARCHON_HOME/workflows"
```

If the destination already exists, merge the files manually, checking for name conflicts.
There was no prior home-scoped commands location, so `~/.archon/commands/` has nothing
to migrate.

## Troubleshooting

### Workflow Not Appearing in List

1. **Check the path** -- The directory must be exactly `~/.archon/workflows/` (a direct child of `~/.archon/`, not the old double-nested `~/.archon/.archon/workflows/`).

   ```bash
   ls ~/.archon/workflows/
   ```

2. **Check file extension** -- Workflow files must end in `.yaml` or `.yml`.

3. **Check YAML validity** -- A syntax error in the YAML will cause the workflow to appear in the errors list rather than the workflow list. Run:

   ```bash
   archon validate workflows my-workflow
   ```

4. **Check for name conflicts** -- If a repo-specific workflow has the same filename, it overrides the global one. The global version will not appear when you are in that repo.

5. **Check ARCHON_HOME** -- If you have set `ARCHON_HOME` to a custom path, global workflows must be at `$ARCHON_HOME/workflows/`, not `~/.archon/workflows/`.
