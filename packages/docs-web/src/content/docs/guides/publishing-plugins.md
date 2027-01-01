---
title: Publish a workflow pack
description: Read this when others should install your workflow pack, or you release a new version of one.
category: guides
area: workflows
audience: [user, developer]
status: current
sidebar:
  order: 25
---

A pack is published from your own GitHub repository. There is no registry, account or review. Others install it with `archon plugin add owner/repo`. [Workflow packs](/guides/workflow-packs/) covers what goes in one.

## Publish a first pack

A pack with one workflow needs two files:

```text
hello-pack/
├── archon-plugin.json
└── hello/
    └── hello.yaml
```

```json
{
  "schemaVersion": 1,
  "kind": "workflow-pack",
  "owner": "<you>",
  "name": "hello-pack",
  "description": "Says hello",
  "entrypoints": { "hello": "hello/hello.yaml" }
}
```

```yaml
name: hello
description: Says hello
nodes:
  - id: greet
    bash: echo hello
```

`owner` is your GitHub name. Check the pack and run it from its own folder, without installing it:

```bash
cd hello-pack
git init && git add . && git commit -m "Say hello"
archon plugin check .
archon validate workflows --workflow-source .
archon project add --path . --name hello-pack
archon workflow try --workflow hello --project hello-pack --source .
```

`--workflow-source .` checks this pack alone. Without the flag, the command uses the nearest `archon-plugin.json` at or above the folder you are in, so it gives the same answer from any folder of the pack. It also warns about manifest keys Archon does not know, which is how you find a typo.

Then install it from the folder, to see it as others will get it, under its installed name:

```bash
archon plugin add .
archon workflow run --workflow <you>/hello-pack:hello --project hello-pack
```

The installed pack stays as it is while you edit the folder. `archon plugin update <you>/hello-pack` installs your changes, committed or not. Files Git ignores are left out, as they are from the published pack, so a workflow that needs a generated file finds it only when Git does not ignore it. Outside a repository, the folder's own `.gitignore` files decide.

Add a `README.md` that says what the pack needs and what it does. Then publish it, remove the copy you installed from the folder, and install the pack yourself as anyone else would:

```bash
gh repo create hello-pack --public --source . --push
gh repo edit --add-topic archon-plugin
archon plugin check <you>/hello-pack
archon plugin remove <you>/hello-pack
archon plugin add <you>/hello-pack
archon workflow run --workflow <you>/hello-pack:hello --project hello-pack
```

The topic `archon-plugin` puts it on [archon.diy/plugins](https://archon.diy/plugins/) and in `archon plugin search` within a day. A pack can be installed without the topic. When the pack's version range refuses the latest Archon release, the site marks it **Can't be installed** and says why. The mark goes at the next daily build after you fix it.

## The manifest

`archon-plugin.json` is at the root of the pack. That can be a subfolder of the repository, so one repository can hold several packs; the id is then `owner/repo/path`.

| Key | Meaning |
|---|---|
| `schemaVersion`, `kind` | `1` and `"workflow-pack"` |
| `name` | Lower-case words joined by hyphens. Workflows run as `<owner>/<name>:<entrypoint>` |
| `description` | One line for the plugin list |
| `entrypoints` | The workflows others can run, as name and file: `<folder>/<file>.yaml`, or one group folder deeper. Use the workflow's own `name:` as the name, or the pack's rules cannot start it. **Every other workflow is internal**: only this pack can include it |
| `compatibility.archon` | The Archon versions it works with, such as `">=0.21.0"`. Checked at install |
| `owner` | Your GitHub owner. Required to install the pack from a folder, where it gives the `<owner>` of its names. With it, a run from the pack's own folder reads the same project settings file as the installed pack |
| `skill` | `{ "name": ..., "path": ... }`: a folder with a `SKILL.md` that teaches an agent to use the pack. Users add it with `archon skill add --pack <id>` |
| `document` | A Markdown file that explains the pack. `how-it-works.md` at the root is found without it |

Do not list dependencies, credentials or install scripts: nothing reads them. Say in the README which logins and tools the pack needs.

The document can sort the pack's stages into groups for the console, in its frontmatter:

```yaml
groups:
  - name: Make
    blurb: Plan, then build
    stages: [plan, build]
  - name: Check
    stages: [review]
```

Once there is a group, every stage that work flows through must be in exactly one. Validation checks that.

## Before you share it

- **Leave the version range open at the top.** `">=0.21.0"` keeps working after the next Archon release. `">=0.21.0 <0.22.0"` refuses every install from the day 0.22.0 is out.
- Run `archon plugin check <owner/repo>` on what you published, and again after each release.
- Install it on a machine that is not yours, or at least in a project that is not the pack.
- Do not count on npm packages. An installed Archon cannot install them for a pack's scripts.
- Leave secrets out. A `.env` file in a pack is never used by a run.

## Release a new version

Without a tag, an install takes the newest commit of the default branch, so whatever you merge there is what people get. A tag lets them pin one:

```bash
git tag v1.0.0 && git push origin v1.0.0
archon plugin add <you>/hello-pack@v1.0.0
```

A team can keep its pack in a private repository. It installs for everyone whose git can read that repository. For anyone else, `archon plugin add` says how to sign in.

Nobody is updated by you. Each user runs `archon plugin update <id>`, and a run in progress keeps the version it started with. If you added or changed rules, tell users to run `archon pack bindings <you>.hello-pack --repo <host>/<owner>/<repo> --apply` again. The pack's name has a dot there, not a slash.

To retire a pack, put one line in its `.pack/pack.yaml`. Each new run and `archon workflow list` then show it:

```yaml
deprecated: Use acme/review-kit instead. Install it with archon plugin add acme/review-kit.
```

## Other kinds of plugin

A plugin can also be a program that connects Archon to a forge, an agent provider or a chat platform. Those have their own guides:

- [Write a forge plugin](https://archon.diy/contributing/writing-a-forge-plugin/)
- [Build a community provider](https://archon.diy/contributing/adding-a-community-provider/)
- [Write a chat plugin](https://archon.diy/contributing/writing-a-chat-plugin/)
