---
title: Publish a plugin
description: Publish Archon workflow packs, forge plugins, provider plugins, and chat plugins on GitHub and list them on archon.diy.
---

GitHub is the registry. Publish in your own public repository, then add the `archon-plugin` repository topic to appear in the [plugin index](/plugins/). No Archon pull request, Archon account, or publication service is required. Listing is optional: `archon plugin add owner/repo[/path][@tag]` works independently of the index.

## Publish your first workflow pack

A pack with one workflow needs two files. Each workflow has a folder of its own:

```text
hello-pack/
├── archon-plugin.json
└── hello/
    └── hello.yaml
```

`archon-plugin.json`:

```json
{
  "schemaVersion": 1,
  "kind": "workflow-pack",
  "name": "hello-pack",
  "description": "Says hello",
  "entrypoints": { "hello": "hello/hello.yaml" }
}
```

`hello/hello.yaml`:

```yaml
name: hello
description: Says hello
nodes:
  - id: greet
    bash: echo hello
```

In `hello-pack/`, make it a Git repository, check it and run it:

```bash
git init
git add .
git commit -m "Say hello"
archon plugin check .
archon validate workflows --workflow-source .
archon project add --path . --name hello-pack
archon workflow try --workflow hello --project hello-pack --source .
```

Pass `--workflow-source .`: without it, `validate` also checks Archon's own workflows and
your project's.

Add a `README.md` that says what it needs and how to use it, and commit it: the plugin's page
links to it. Then publish the pack with the [GitHub CLI](https://cli.github.com/), signed in with
`gh auth login`, and install and run it as anyone else would:

```bash
gh repo create hello-pack --public --source . --push
gh repo edit --add-topic archon-plugin
archon plugin check <you>/hello-pack
archon plugin add <you>/hello-pack
archon workflow run --workflow <you>/hello-pack:hello --project hello-pack
```

It appears on [archon.diy/plugins](/plugins/) at the next daily refresh.

### Before you share it

Run `archon plugin check <owner/repo[/path]>` on what you published, and again after each
release. It works for every kind of plugin and names the first two mistakes below.

- **Leave the newest Archon open.** `"archon": ">=0.20.0"` keeps working after an Archon
  release. A range with an upper limit, such as `>=0.20.0 <0.21.0`, refuses every new
  install from the day 0.21.0 is out, until you publish a wider one.
- **Give an executable plugin a repository of its own.** Without a tag, `archon plugin add`
  takes the latest release of the whole repository. When that release belongs to another
  package, it holds no executable for your plugin and the install fails.
- **Install it from GitHub yourself**, on each platform you say it supports.

## Workflow packs

Place `archon-plugin.json` in your plugin root, either the repository root or a subdirectory. A repository can contain several plugins. Each manifest-bearing directory gets its own listing and install ID, such as `acme/tools/packs/review-kit`.

```json
{
  "schemaVersion": 1,
  "kind": "workflow-pack",
  "name": "review-kit",
  "owner": "acme",
  "description": "Review workflows",
  "compatibility": { "archon": ">=0.11.0" },
  "entrypoints": { "review": "review/review.yaml" },
  "skill": { "name": "review-kit", "path": "skill" }
}
```

Use lowercase words joined by hyphens for `name` and entrypoint names. Each entrypoint path is `<workflow folder>/<file>.yaml` (or `.yml`), relative to the plugin root, or `<group>/<workflow folder>/<file>.yaml` for a workflow folder in a group the pack declares [one group folder deep](/guides/global-workflows/#supported-layouts), such as `flows/review/review.yaml` with `groups: [flows]` in `.pack/pack.yaml`. Other workflows are support workflows and cannot be dispatched directly. See the [pack layout and runtime identity](/guides/global-workflows/#installed-workflow-packs).

`owner` is optional. It is the GitHub owner the pack is published under, so `<owner>/<name>` is the identity it installs as. It matters only when the pack runs from its own folder: a project keeps one settings file for the installed pack, `.archon/packs/<owner>.<name>.yaml`, and a folder run of a pack that declares `owner` reads that same file, so a maintainer trying the pack from its checkout gets the policies the installed pack gets. Without it, a folder run reads `.archon/packs/<name>.yaml`. GitHub owners are case-insensitive, so when the pack is installed under another spelling of the owner, such as `Acme`, the folder run uses the installed spelling and reads the same file. An installed pack is keyed by the owner it was installed from, whatever the field says. A release from 0.15.0 that predates `owner` ignores the field; a release before 0.15.0 refuses the pack.

`skill` is optional. It names a folder in the pack, holding a `SKILL.md` and any reference files, that teaches an operator's agent how to use the pack. Installing the pack refuses it when that folder has no `SKILL.md`, and tells the operator the pack ships a skill; `archon skill add --pack <id>` then copies the folder into a project as `.claude/skills/<name>/` and `.agents/skills/<name>/`. The names `archon-cli`, `archon` and `manage-run` are refused. A release from 0.15.0 that predates `skill` installs the pack and ignores the field; a release before 0.15.0 refuses the pack. See [`skill add --pack`](/reference/cli/#skill-add---pack-id-path).

From Archon 0.15.0, Archon ignores a manifest key it does not know, so a manifest that uses a field from a newer Archon still installs on 0.15.0 or later. Releases before 0.15.0 refuse a manifest with any key they do not know, so a pack that must install on them can use only the fields they read. `archon validate workflows --workflow-source <plugin root>` lists unknown keys as warnings, which catches a misspelled key. An unknown `schemaVersion` is refused. Do not add version, credentials, install scripts, dependencies, or permission grants: none of them is read. `compatibility.archon` is optional; when supplied, installation checks it. Put prerequisites and usage instructions in a `README.md` alongside the manifest. The index links to the README on GitHub; it does not execute plugin code or embed author-supplied HTML.

### Settings a project fills in

What each project decides for itself, such as a budget, is a [pack setting](/reference/workflow-language/#pack-settings). Declare it in `.pack/pack.yaml`, and mark it `required` when no default is right for everyone:

```yaml
# .pack/pack.yaml
inputs:
  max_usd:
    description: the most one run may spend, in dollars
    required: true
```

Every workflow of the pack reads it as `$INPUTS.max_usd`. A project that installed the pack sets it in its own repository:

```yaml
# .archon/packs/acme.review-kit.yaml
settings:
  max_usd: 5
```

A number needs no quotes: it reaches the workflow as you wrote it, so `5` is `5` and `1.10` stays `1.10`. Until the project sets a value, every run of the pack is refused at its start, and `archon validate workflows` says so and exits 1:

```text
ERROR [pack_settings] /path/to/project/.archon/packs/acme.review-kit.yaml: pack 'acme.review-kit' requires setting 'max_usd'; set it under 'settings:' or pass --input.
```

The same holds while you write the pack: `archon validate workflows --workflow-source <plugin root>` reads the settings of the project it runs in, or the one `--cwd` names, so put a value in that project's settings file. A value every run must be given, such as the pull request to review, is not a setting: declare it `required` under the workflow's own `inputs:`.

### The pack's document

A pack may ship one markdown document that explains it to an operator, and name it in the manifest:

```json
"document": "docs/how-it-works.md"
```

The path is relative to the plugin root, stays inside the pack and ends in `.md`. Installation refuses a pack whose manifest names a file it does not hold, and `archon validate workflows --workflow-source <plugin root>` reports a document that is missing or does not read. A manifest that names no document falls back to `how-it-works.md` at the plugin root when the pack has one. The document's frontmatter may group the pack's stages for display, in order:

```yaml
---
groups:
  - name: Make
    blurb: Plan, then build
    kind: build
    stages: [plan, build]
  - name: Check
    stages: [review, verify]
---
```

A stage is named by its workflow's `name:`, as bindings name it. `blurb` (one line, at most 160 characters) and `kind` (a lowercase slug such as `intake` or `check`) are optional; Archon gives `kind` no meaning and serves it for a console to choose a colour by. Once a document declares groups, every stage work flows through belongs to exactly one. `archon validate workflows` fails on a group that names a workflow work does not flow through, a stage in two groups, and a stage in flow that no group holds, judging the flow by the bindings the pack declares; a frontmatter key Archon does not read is a warning. [`archon pack graph`](/reference/cli/#pack-graph) makes the same checks against the bindings an install has, lists each problem and drops only the stale entry. Two more frontmatter keys are optional: `words`, a map from a name a console looks a word up by (such as `round` or `workOrder`) to the pack's own word for it, served as written, and `exit`, the stage items leave the pack's flow by, which must be a stage work flows through (validate fails, and the graph drops it and lists the problem, otherwise). The engine gives the rest of the document no meaning.

To try the pack before you publish or install it, pass its folder as the source: `archon validate workflows --workflow-source <plugin root>`, `archon workflow try --workflow <workflow> --project <project> --source <plugin root>` or `archon pack graph <name> --workflow-source <plugin root>`. Archon reads it as the project pack `<name>`; see [A pack folder as the source](/reference/cli/#a-pack-folder-as-the-source).

## Tags and executable release assets

Git tags are versions. For workflow packs, an untagged install resolves the default branch head and freezes its commit. Publish a tag to let operators choose a version:

```bash
archon plugin add acme/tools/packs/review-kit@v1.0.0
```

To build a forge plugin, start with [Write a forge plugin](/contributing/writing-a-forge-plugin/). A forge plugin declares an executable instead of workflow entrypoints. The worked example is the GitHub forge plugin: its manifest is [`plugins/forge-github`](https://github.com/coleam00/Archon/tree/dev/plugins/forge-github) and its executable is built from [`packages/adapters/src/forge/github/plugin.ts`](https://github.com/coleam00/Archon/blob/dev/packages/adapters/src/forge/github/plugin.ts).

```json
{
  "schemaVersion": 1,
  "kind": "forge",
  "name": "example-forge",
  "description": "Example forge integration",
  "executable": "archon-forge-example"
}
```

Publish a GitHub release with `<executable>-<os>-<arch>` assets (`.exe` on Windows), and `checksums.txt` in `sha256sum` format covering the asset names. Supported platform names are `linux`, `darwin`, and `windows`; architectures are `x64` and `arm64`. Build assets for the platforms you support. An untagged forge install uses the latest GitHub release. A tag without the required platform asset cannot install on that platform. Checksums detect damaged downloads; they do not establish publisher trust.

### Build and release an executable

These steps are the same for forge, chat and provider plugins written for Bun. Replace `archon-forge-example` with the `executable` in your manifest.

Commit and push the source, any `vendor/` packages and the manifest, but not `node_modules/` or `dist/`. `archon plugin add` reads `archon-plugin.json` from the tagged commit, so build and release that same commit.

Compile one executable for each platform you support, in CI. Build the macOS ones on a macOS runner and the others on Linux. This builds the Linux x64 one:

```sh
bun build --compile --no-compile-autoload-dotenv --no-compile-autoload-bunfig \
  --target=bun-linux-x64 src/main.ts --outfile dist/archon-forge-example-linux-x64
```

For another platform, change both the `--target` and the end of the file name: `bun-darwin-arm64` builds `archon-forge-example-darwin-arm64`, and `bun-windows-x64` builds `archon-forge-example-windows-x64.exe`.

The two `--no-compile-autoload` flags stop the executable from reading `.env` and `bunfig.toml` in whatever directory it starts in.

Collect the executables, and a provider's [companion files](#provider-companion-files) under their asset names, in `dist/`, write the checksums and create the release from the commit you built:

```sh
(cd dist && sha256sum archon-* > checksums.txt)
gh release create v0.1.0 --target "$(git rev-parse HEAD)" dist/*
```

## Provider plugins

A provider plugin runs agent sessions in a separate process. Publish the implementation
in your own repository with this manifest at its root or an installable subdirectory:

```json
{
  "schemaVersion": 1,
  "kind": "provider",
  "name": "example-provider",
  "description": "Example agent provider",
  "executable": "archon-provider-example",
  "compatibility": { "archon": ">=0.11.1" }
}
```

The executable suffix is the provider id: `archon-provider-example` must return
`id: "example"` in its descriptor. Publish release assets and `checksums.txt` with
the same naming rules as forge plugins, for example `archon-provider-example-linux-x64`
and `archon-provider-example-windows-x64.exe`. Without `@tag`, install and update
select the latest GitHub release.

```sh
archon plugin add owner/repo
archon plugin list
archon plugin update owner/repo
archon plugin remove owner/repo
```

Install verifies the checksums, starts the staged executable, validates its descriptor,
and records that descriptor in the receipt. An invalid handshake, id collision,
unsupported capability, or undeliverable API-key vendor leaves the previous install
unchanged. Hosts register receipts without starting the executables at boot; each
session checks the live descriptor against the installed one. Restart a running server
after installing, updating, or removing a provider. A new CLI process sees it immediately.
A workflow can then name the descriptor id in `provider:`.

Provider plugins execute code as your operating-system user. On the host they receive
the ambient environment plus Archon's per-request environment, just like an in-process
provider. For container execution the plugin still inherits the host environment so it
can launch the container runtime; the container request environment travels as session
data and becomes the provider's `options.env`. Credential checks use the plugin process
environment.
The process boundary supplies packaging, crash isolation, and cancellation; it is not a
security sandbox. Archon withholds plugin stderr contents from its logs and errors because
they may contain credentials or user messages.

Native tool specifications travel with the session; their handlers run in the host
through `_archon/tool_call`. Calls after settlement or cancellation are rejected. A provider
never refreshes one of the request's `userCredentials` itself: it asks the host for the
current grant through `_archon/current_credential`, and the host refreshes it and saves the
rotation once.
`serveProvider` passes a structured log sink to its `create(log)` factory. Await that
sink with `{ level, msg, bindings }` to send metadata through `_archon/log`.
The host logs `provider.plugin.log` at the supplied severity through `provider.<id>`,
using its own descriptor id. Set `bindings.failureClass` to one of the contract's failure
classes, `bindings.lifecycle` to one of its lifecycle events
(`providerLifecycleEventSchema`), or `bindings.credentialInput` to one of its credential
inputs (`providerCredentialInputSchema`, explained in
[troubleshooting](/reference/troubleshooting/#claude-signs-in-with-the-wrong-account-or-reports-not-logged-in)), on any record the operator should see. With a
lifecycle event, a non-negative integer `bindings.waitedMs` is forwarded too. With a
credential input, the names in `bindings.credentialKeys` that are in the contract's
closed list (`providerCredentialKeySchema`) are forwarded too. The host forwards those values
and nothing else, and drops a record with no enum value. `msg`, plugin module identity, and all
other bindings remain withheld. Never put credentials, tokens, or message text in log
records. Keep stdout exclusively for RPC; configure other logging to stderr before
it writes. Stderr remains withheld.

See [building a community provider](/contributing/adding-a-community-provider/) for
`serveProvider`, descriptors, wire schemas, and conformance tests.

Provider receipts are additive, but older Archon binaries reject their unknown kind.
Remove provider plugins before downgrading to a release without provider-plugin support.

### Provider companion files

A provider executable that reads a file from its own folder at run time, such as a WebAssembly module a dependency loads, declares that file in `companions`:

```json
{
  "schemaVersion": 1,
  "kind": "provider",
  "name": "example-provider",
  "description": "Example agent provider",
  "executable": "archon-provider-example",
  "companions": ["image_codec.wasm"]
}
```

Each companion is a file name with an extension, not a path, and must not start with `archon-`. Publish it once per release, not once per platform, as the asset `<executable>-<file>`, here `archon-provider-example-image_codec.wasm`, and cover it in `checksums.txt`. Install downloads and verifies every companion with the executable, writes each beside it under its own name, and records all of them in the receipt. A missing or mismatched companion installs nothing. Remove deletes them with the executable, and an update to a release that no longer declares one deletes it. Install refuses a companion file that another plugin owns or that was put in the plugins directory by hand.

Companions are in place only once the install completes. Install runs the staged executable's `initialize` handshake before that, so the executable must not need a companion to start; read it when a session uses it.

## Chat plugins

To build a chat plugin, start with [Write a chat plugin](/contributing/writing-a-chat-plugin/). To run one without a release, add it to [`chat.plugins`](/reference/configuration/#run-a-chat-plugin-from-a-command).

Slack is the worked example: its manifest is
[`plugins/chat-slack`](https://github.com/coleam00/Archon/tree/dev/plugins/chat-slack) and its source is
[`packages/chat-slack`](https://github.com/coleam00/Archon/tree/dev/packages/chat-slack).
The [chat contract README](https://github.com/coleam00/Archon/blob/dev/packages/chat-contract/README.md)
describes the protocol.
It uses `@archon/chat-contract` and Slack Bolt, without engine types or database access.
Outside Docker, install it from an Archon release that publishes the Slack asset:

```sh
archon plugin add coleam00/Archon/plugins/chat-slack
```

Set `SLACK_BOT_TOKEN` and `SLACK_APP_TOKEN` in the server environment, then restart
with `archon serve`. The plugin connects through Socket Mode; no webhook ingress is
needed. Configure the Slack app with `/archon` and `/archon-workflow`, `app_mentions:read`,
`chat:write`, `reactions:write`, `commands`, `im:history`, and `users:read`, plus the
history scopes for the conversations you use. Subscribe to `app_mention` and `message.im`. The app token needs
`connections:write`. Missing either token fails startup non-retryably.

The host reads `SLACK_ALLOWED_USER_IDS` and `SLACK_STREAMING_MODE` from the descriptor.
It authorizes inbound traffic and run actions, resolves Archon users, and pushes typed
run events. The plugin renders progress, decisions, reactions and cost footers.
`/archon connect github` points to the Web UI or `archon auth github`; it does not run a
GitHub device flow. The server has no bundled Slack adapter: without this plugin Slack is
off, and outside Docker a set `SLACK_BOT_TOKEN` makes startup log the install command.
Docker images provision their shipped Slack release offline when `SLACK_BOT_TOKEN` is
configured; upgrading needs no manual plugin installation.

The plugin declares `attentionNotices` and `stallNotices`. A route's `destination` is a channel id the bot
has joined, or `channel:thread_ts` to post inside an existing thread. Each pause notice offers
the wait's form as controls: a button per option, a menu and Submit for a multi-select, and
an answer modal for a message wait, which needs Interactivity enabled in the Slack app. A forbidden action is shown only to the member who clicked; a
refused one, such as an answer to a pause that is no longer open, is posted in the
notice's thread. The run's follow-up posts in that thread and, unless the plugin restarted
since the notice, closes its controls.

The package tests run `runChatConformance` against the source process with a stubbed
Slack client. Linux CI also compiles that entry point with test-only Slack and driver
module substitutions and runs the same suite against the binary. The unmodified release
binary is separately smoke-tested for credential-free initialization, non-retryable
missing-token failure and shutdown. Compile binaries in CI, not locally on macOS.

A chat plugin declares an `archon-chat-*` executable:

```json
{
  "schemaVersion": 1,
  "kind": "chat",
  "name": "example-chat",
  "description": "Example chat integration",
  "executable": "archon-chat-example"
}
```

Publish release assets and `checksums.txt` with the same platform naming rules as
forge and provider plugins, for example `archon-chat-example-linux-x64` and
`archon-chat-example-windows-x64.exe`. Do not put `.exe` in the manifest.

```sh
archon plugin add owner/repo@v1.0.0
archon plugin list
archon plugin update owner/repo
archon plugin remove owner/repo
```

Without a tag, install and update use the latest GitHub release. After checksum
verification, Archon starts the staged executable, sends only `initialize`, validates
its `archon-chat/1` descriptor, and stops the process before recording the install.
Initialization has a ten-second deadline and must work without chat credentials or
`chat/start`. The receipt records the descriptor, release tag, commit, and binary digest.
The descriptor's platform id is independent of the manifest name and executable suffix.

The wire uses newline-delimited JSON-RPC 2.0 on stdin/stdout. For an initialize
request such as `{"jsonrpc":"2.0","id":1,"method":"initialize","params":{}}`,
reply with the same request id and a descriptor as `result`:

```json
{
  "jsonrpc": "2.0",
  "id": 1,
  "result": {
    "protocol": "archon-chat/1",
    "id": "example-chat",
    "displayName": "Example chat integration",
    "version": "1.0.0",
    "capabilities": {},
    "policy": {
      "workspaceRetention": "age-based"
    }
  }
}
```

Write the response as one JSON line followed by a newline; the example is expanded
for readability. Keep stdout for protocol messages. The generated
[chat contract schema](https://github.com/coleam00/Archon/blob/dev/packages/chat-contract/schema/chat-contract.schema.json)
defines `ChatPluginDescriptor` and the other wire payloads under `$defs`, including
optional descriptor fields. TypeScript plugins can use
[`serveChat` from `@archon/chat-contract`](https://github.com/coleam00/Archon/tree/dev/packages/chat-contract)
to handle initialization and framing.

A platform id cannot belong to two chat installs. `web`, `cli`, `api`, and `github` are
reserved for host surfaces and the GitHub forge adapter. The ids of removed bundled
adapters (`telegram`, `discord`, `gitlab`, `gitea`) are free for a community plugin to claim.
Collisions name both owners. A rejected initialization or collision leaves existing
files unchanged; handled publication failures restore the previous install when the
filesystem permits rollback. A rollback failure reports local recovery and backup paths,
and a backup that stays locked past the retry window is named for you to remove.
Installation does not promise crash atomicity across receipt and binary files.

Chat plugins run as your operating-system user and inherit the ambient environment.
Plugin stderr and plugin-controlled error details are withheld because they may contain
credentials or user messages. The process boundary is not a security sandbox.

Restart the server after installing, updating, or removing a chat plugin. The server
starts one supervised process per usable chat receipt and verifies its live descriptor
against the receipt. A receipt that is unreadable or does not own its executable starts
no process and registers no platform policy; the server logs its path. Run
`archon plugin update <id>` or `archon plugin remove <id>`, then restart. A matching installed
platform supersedes its bundled adapter, and the server logs that replacement. Without a
matching receipt, bundled adapters continue to work as before. Slack has no bundled adapter:
without the `chat-slack` plugin, Slack stays off. In Docker, configured Slack bot tokens
reinstall the image-provided plugin on restart. To keep Slack removed, clear its tokens
from every effective configuration source as well as removing the plugin.

The host enforces the descriptor's allowlist for messages and run actions before creating
an Archon identity. Run actions require the run's starter or an admin. Run events go only
to the plugin that owns the run's conversation, for runs executing in the server process.
Attention notices go to the chat routes configured in `attentionNotices`, for runs from any
process. There is no webhook ingress for chat plugins.

A plugin that declares the `attentionNotices` capability receives `chat/attention_notice`
for each configured route on its platform. The request carries the route's `destination`
unchanged and a typed notice: an `attention` wait with its form,
its options (each with an optional `does`) and an optional recommendation, or a `terminal` follow-up for a run the route was told about. Return
`{conversationId}` when the plugin can thread the follow-up there; the terminal request then
carries it back. Answer an `attention` notice with the `answer` run action, naming the notice's
`ref` and the chosen option ids. The host refuses an answer to an
occurrence that is no longer open, so a stale button reports the run's current state instead
of answering a later pause.

A plugin that also declares `stallNotices` receives a `stalled` notice for a running run whose
open tool calls report no progress: its `nodeId`, `quietSince` and the `tools` by name. It takes
no answer and gets no follow-up. A plugin without the capability is never sent one.

A run action that records an answer or a decision reports whether the run continued
(`resumed`). When it did not because the resume was refused, the result carries
`refusal: {kind, message}`; show `message` to the operator. The set of `kind` values is open,
so treat a kind the plugin does not know like any other refusal. `waitingForCapacity: true`
means the run kept its place and continues once its resource frees. A `resume` action runs the
same resume as `archon workflow resume`: a resume it refuses, for any reason, answers `refused`
with the refusal's `message`.

Crashes and retryable start failures restart with backoff from one to thirty seconds.
A non-retryable start failure requires a server restart after correcting the configuration.
Outbound requests time out after thirty seconds; two consecutive timeouts restart the
process. Shutdown closes stdin and allows ten seconds for exit before terminating the
recorded process tree. Plugin stderr and remote failure text are withheld from host logs.
Remove chat installs before downgrading to an Archon release without chat receipts.

## Listing and refresh

To link your repository to its page, add this badge to your README, with your plugin's id in the link:

```md
[![Archon plugin](https://img.shields.io/badge/Archon-plugin-a855f7)](https://archon.diy/plugins/owner/repo/)
```

Add `archon-plugin` under your repository's About topics. The site searches public repositories with that topic during each build and refreshes daily. It reads manifests from the default branch at one commit, even when the repository also has tags. The displayed latest tag is the first tag returned by GitHub's tags endpoint; it is not a semantic-version ranking or a guarantee that a release asset exists. The install command without a tag follows the installer rules above. Each listing also shows the repository's GitHub star count and last push date as the search returned them during the build; plugins in one repository share those values, and a build that cannot read them fails. The index lists the most recently pushed plugins first, and readers can sort it by stars or name instead. Once [anonymous telemetry](/reference/configuration/#telemetry) has reported an install, the listing also shows how many Archon installs added the plugin in the past year, and readers can sort by it. An install that repeats the add counts once, and updates do not count. Read it as an unverified estimate that can be low or high: installs with telemetry off, CI among them, are missing, a new Archon home counts as another install, and nobody checks the reports. Readers can also search it and filter it by plugin kind, and [`archon plugin search`](/reference/cli/#plugin) finds the same plugins from the terminal.

Invalid manifests are skipped with their repository, manifest path, and validation reason in the site build log. Archived repositories remain visible with an archived flag.

A plugin that `archon plugin add` would refuse stays listed, marked **Can't be installed**, with the reason on its page and no install command. The build judges an install without a tag on the latest Archon release, by the rules `archon plugin check` uses:

- **A workflow pack** by the Archon versions its manifest on the default branch accepts. Its files are not judged, so run `archon plugin check` for those.
- **A forge, provider or chat plugin** by its latest GitHub release: the files it holds, and the Archon versions accepted by the manifest at that release's tag. A wider range on the default branch counts once you publish a release with it. The page of one that can be installed lists its platforms.

The mark goes at the first build after you fix it.

Listing is discovery, not endorsement or a code review. Maintainers can exclude a repository with a commit to `packages/docs-web/plugin-denylist.json`; entries are `owner/repo`, compared without case, and exclude every plugin in that repository. This affects listing only.

Every listing that is not official carries a "Community · unvetted" tag, and both pages state that a plugin runs code as the installing user.

### Official plugins

Plugins the Archon team publishes or maintains are named in `packages/docs-web/plugin-official.json`. Each entry is a plugin id, the same `owner/repo[/path]` the install command takes. `owner/repo` is compared without case, as GitHub does; the folder must match exactly. A listed plugin carries the Official tag and sits on the "Official Archon plugins" shelf. It is listed whether or not its repository has the `archon-plugin` topic; a repository found only through this file contributes its official plugins and no others. An entry whose repository is private, renamed or gone, or holds no valid manifest there, is left out and named in the site build log. Maintainers add or remove an official plugin with a commit to that file, and the change shows at the next build.

The build uses the read-only Actions `GITHUB_TOKEN` for GitHub API limits. Local site builds can use a token in `GITHUB_TOKEN` or make unauthenticated requests within GitHub's public API limits. No token is required to publish or install a public plugin. GitHub API failures or incomplete search/tree results fail the build rather than replace the catalog with a partial listing.
