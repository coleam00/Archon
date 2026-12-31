<p align="center">
  <img src="assets/logo.png" alt="Archon" width="160" />
</p>

<h1 align="center">Archon</h1>

<p align="center">
  The simplest way to build the software that builds your software.<br/>
  YAML workflows that can do anything.
</p>

<p align="center">
  <a href="https://trendshift.io/repositories/13964" target="_blank"><img src="https://trendshift.io/api/badge/repositories/13964" alt="coleam00%2FArchon | Trendshift" style="width: 250px; height: 55px;" width="250" height="55"/></a>
</p>

<p align="center">
  <a href="LICENSE"><img src="https://img.shields.io/badge/License-MIT-blue.svg" alt="License: MIT" /></a>
  <a href="https://github.com/coleam00/Archon/actions/workflows/test.yml"><img src="https://github.com/coleam00/Archon/actions/workflows/test.yml/badge.svg" alt="CI" /></a>
  <a href="https://archon.diy/docs/"><img src="https://img.shields.io/badge/docs-archon.diy-blue" alt="Docs" /></a>
</p>

---

Archon is a factory builder. You describe how work should get done as YAML workflows, and Archon runs them with AI agents, scripts and your decisions in the places that need them. Software is the first factory: the [software factory](https://github.com/dynamous-community/archon-software-factory) pack takes an issue to a merged pull request. The same engine runs any process you can describe.

Take yourself out of the loop and sit on top of it. Runs do the work, queues keep it moving, and a run comes to you only when it needs a decision you own.

## Why Archon

Ask a coding agent to fix a bug and the result depends on the run. It may skip the plan, forget the tests or ignore your PR template. You end up supervising every step.

Archon turns your process into a workflow you own. The workflow fixes the steps, the checks and the gates. The agent supplies the judgment inside each step. That gives you:

- **The same process every time.** Plan, implement, review, validate, open the PR, in the order you wrote down.
- **Operator on the loop, not in it.** Queues take work forward on their own. When a run reaches a decision it can't make, it pauses as one attention item: what it is, why it matters, a recommendation and the choices. You answer and it carries on.
- **Governance built in.** Approval waits, a full event log and transcript for every run, and the cost of every run, all stored in your own database.
- **Your agents, your subscriptions.** Archon is not another coding agent. It runs Claude Code, Codex and Pi through their own CLIs and SDKs, with the accounts and project guidance you already have.
- **Self-hosted.** One install on your machine or server. SQLite by default, PostgreSQL if you want it. Keep it private: we don't recommend a server that is open to the internet, because a run can do anything its user can. Reach it over a private network such as Tailscale.

## What it looks like

A workflow is a graph of nodes. Agents judge, code computes, and you decide where it matters:

```yaml
# .archon/workflows/build-feature.yaml
name: build-feature
description: Plan, implement until the tests pass, ask for approval, open the PR.
nodes:
  - id: plan
    prompt: "Read the request and the code. Write an implementation plan."

  - id: implement
    depends_on: [plan]
    loop:
      prompt: "Implement the next step of the plan."
      until_bash: "bun run test" # your test command; code decides when it is done
      max_iterations: 10
      fresh_context: true

  - id: approve
    depends_on: [implement]
    wait: # the run pauses and asks you
      attention: "Review the change. Approve, or reject to stop."
      form: approval

  - id: stop
    depends_on: [approve]
    when: "$approve.output.decision == 'reject'"
    cancel: "Rejected at review."

  - id: pr
    depends_on: [approve]
    when: "$approve.output.decision == 'approve'"
    prompt: "Push the branch and open a pull request."
```

```mermaid
flowchart LR
  plan["plan<br/>(agent)"] --> implement["implement<br/>(agent, loops until the tests pass)"]
  implement --> approve{"approve<br/>(waits for you)"}
  approve -- reject --> stop["stop"]
  approve -- approve --> pr["pr<br/>(agent)"]
```

Save it in your repository's `.archon/workflows/`, swap `bun run test` for your own test command, and run it in your registered project:

```bash
archon workflow run --workflow build-feature --project my-app --message "Add dark mode to the settings page"
```

Repository runs get their own git worktree by default, so several can work on one repository at once.

## A software factory: issue in, merged PR out

The software factory is a workflow pack that turns issues into merged pull requests. It triages an issue, plans it, builds it, checks it and lands it, and asks you only when a decision is yours. It lives in its own repository, [archon-software-factory](https://github.com/dynamous-community/archon-software-factory):

```bash
archon plugin add dynamous-community/archon-software-factory
```

Archon builds Archon: of the 524 pull requests merged into this repository between 1 and 19 October 2026, Archon runs built 363.

Archon also bundles a small reference pack, [`sdlc-reference`](.archon/workflows/sdlc-reference/README.md): five stages (triage, plan, build, review, land) that work end to end and are written to be read. Read it to learn how to build a pack of your own; for a factory to run, use the one above. The older queue-based `sdlc` pack that Archon bundled up to 0.21 is at [Wirasm/archon-sdlc-pack](https://github.com/Wirasm/archon-sdlc-pack).

## Build any factory

Workflows are not tied to code. A node can be an agent prompt, a bash command, a script, a loop, a wait for an answer or a child workflow, so any process with steps, checks and decisions fits: content production, research, operations, support. Write it as YAML, keep its commands and scripts beside it, and share it as a pack.

## A reliable core, extensible at the seams

The core stays small: the workflow engine, isolation, durable state, the attention queue and an audit trail. Everything that talks to the outside world plugs in through a published contract, and you can build your own plugin for any of them:

| Plugin kind   | What it adds                    | Maintained here                                                                                     |
| ------------- | ------------------------------- | --------------------------------------------------------------------------------------------------- |
| Workflow pack | Workflows, commands and scripts | [Software factory](https://github.com/dynamous-community/archon-software-factory), `sdlc-reference` |
| Provider      | An agent runtime                | Claude Code, Codex, Pi                                                                              |
| Forge         | A code host                     | GitHub                                                                                              |
| Chat          | A conversation surface          | Slack                                                                                               |

GitHub is the registry: publish in your own repository and install with `archon plugin add owner/repo`. See [Publish a workflow pack](https://archon.diy/guides/publishing-plugins/) and the [plugin index](https://archon.diy/plugins/).

## Quickstart

1. Install [Claude Code](https://claude.ai/code) and sign in, or install Codex.
2. Install Archon. The installer asks which providers to add:

   ```bash
   curl -fsSL https://archon.diy/install | bash        # macOS / Linux
   irm https://archon.diy/install.ps1 | iex             # Windows (PowerShell)
   brew install coleam00/archon/archon                 # Homebrew, then: archon setup
   ```

3. Register a git repository as a project, and run a workflow in it, such as the `build-feature` example above. The run's output streams until it ends; Ctrl-C stops watching and leaves it running:

   ```bash
   cd my-app
   archon project add --path . --name my-app
   archon workflow list
   archon workflow run --workflow build-feature --project my-app --message "Add dark mode to the settings page"
   ```

4. Watch runs and answer their questions in the web console with `archon serve`, or from the terminal with `archon workflow attention`.

To let your coding agent drive Archon for you, run `archon skill add` in your project, then ask it to "use archon to fix issue #42".

Other installs (from source, Docker, servers), provider setup and the Claude Code binary path are in the [installation guide](https://archon.diy/getting-started/installation/). The [quick start](https://archon.diy/getting-started/quick-start/) shows how to write a brief a run can deliver against.

## Connect a platform

The CLI and web console work out of the box. Connect a chat platform or forge to start and follow runs from there:

| Platform        | Guide                                               |
| --------------- | --------------------------------------------------- |
| Slack           | [Slack guide](https://archon.diy/adapters/slack/)   |
| GitHub webhooks | [GitHub guide](https://archon.diy/adapters/github/) |

Other chat platforms and forges can be added as community plugins; see how to write a [chat plugin](https://archon.diy/contributing/writing-a-chat-plugin/) or a [forge plugin](https://archon.diy/contributing/writing-a-forge-plugin/).

## Documentation

Full documentation is at **[archon.diy/docs](https://archon.diy/docs/)**.

| Topic                                                                                                        | Description                                                                                      |
| ------------------------------------------------------------------------------------------------------------ | ------------------------------------------------------------------------------------------------ |
| [Quickstart](https://archon.diy/getting-started/quick-start/)                                                | Install and first run                                                                            |
| [Workflow language](https://archon.diy/reference/workflow-language/)                                         | Write your own YAML workflows                                                                    |
| [Operate runs](https://archon.diy/getting-started/operate/)                                                  | Watch runs, answer the ones that need you, read results                                          |
| [CLI reference](https://archon.diy/reference/cli/)                                                           | Call `archon` from a script: exit codes, JSON, names. `archon <command> --help` has each command |
| [Configuration](https://archon.diy/reference/configuration/)                                                 | Config options, model tiers and aliases, env vars                                                |
| [Claude and Codex](https://archon.diy/getting-started/agents/), [Pi](https://archon.diy/getting-started/pi/) | Install, log in and configure an agent                                                           |
| [Docker](https://archon.diy/deployment/docker/)                                                              | Run Archon in a container or on a server                                                         |
| [Architecture](.archon/architecture.md)                                                                      | Packages and boundaries                                                                          |
| [Troubleshooting](https://archon.diy/reference/troubleshooting/)                                             | Common issues and fixes                                                                          |

**For AI tools:** point your LLM at [`/llms.txt`](https://archon.diy/llms.txt) for an index of the docs, [`/llms-full.txt`](https://archon.diy/llms-full.txt) for all of them in one file, or [`/llms-small.txt`](https://archon.diy/llms-small.txt) for a condensed version.

## Previous version

Looking for the original Python-based Archon (task management and RAG)? It is preserved on the [`archive/v1-task-management-rag`](https://github.com/coleam00/Archon/tree/archive/v1-task-management-rag) branch.

## Telemetry

Archon sends a few anonymous events so maintainers can see which workflows get real usage, on what platforms, and whether runs succeed, and prioritize accordingly. **Never your code, prompts, messages or credentials.** Events: `archon_started` (at most once a day each for the CLI and the server, with the store it uses: `files`, `sqlite` or `postgresql`; `archon serve` reports as the server, and a detached run's worker process is counted by the command that started it), `archon_active` (daily heartbeat while a server is running, so long-running installs stay counted), `chat_turn_handled` (each direct AI chat turn: platform, provider, model, duration, and usage totals; never message content), `workflow_invoked` (each workflow start, and again for each resumed segment), `workflow_completed` / `workflow_failed` / `workflow_cancelled` (sent once when a run's final status is saved, whichever path ended it), `codebase_registered` (a pure count when a project is registered; no name, path, or URL), and `plugin_installed` (a plugin or provider you add or update, by its public GitHub id).

**What's collected** (categorical, except the public plugin id):

- **Workflow name**: the real name for _bundled_ (Archon-authored) workflows; `"custom"` for your own workflows, so private names never leave your machine. The discovery source (`bundled`/`global`/`project`) is sent alongside.
- **Run shape & outcome**: platform (`cli`/`web`/`slack`/…), provider and model ids, node count, how many nodes of each type, graph depth and widest fan-out, how many distinct commands are referenced, the total inline prompt size as a bucket (`none`/`lt_1k`/`1k_5k`/`5k_20k`/`gte_20k` characters), which node types and features are used (loop/approval/script/bash, structured output, persisted sessions, MCP, skills, fresh-context loops), whether the run is interactive, isolated in a worktree, a resume, or a child of another run, the outcome, duration (from the run's first start to its end, including approval and wait time), a categorical exit or cancel reason, and a fixed-enum failure class recorded where the first failed node failed (`fatal`/`transient`/`unknown` for provider errors; `timeout`, `exec_failed`, `output_contract`, `max_iterations`, `child_failed`, `cancelled`, `config` for engine-detected causes; never raw error text) plus that node's type.
- **Run reference**: `run_ref`, a one-way hash of the install UUID and the run id, so a run's start, resumes and outcome can be joined. The run id itself is never sent.
- **Bundled ancestry**: when one of your workflows is a copy of a bundled workflow, the bundled workflow's name and whether the copy is `identical` or `modified` (`derived_from`, `derived_similarity`). Only the bundled name is sent; nothing about your copy's name, node ids or prompts.
- **Plugin installs**: `plugin_installed`, one per plugin that `archon plugin add` or `archon plugin update` installs, and one per provider that `archon provider add` or `archon setup` installs for the first time, with the plugin's GitHub id (`owner/repo[/path]`), its kind and whether it was an add or an update. This is the one identifier Archon sends, and it is already public: a workflow pack that needed your git sign-in to read, as one in a private repository does, is not reported, and neither is one from a folder on your machine. It starts with the publisher's GitHub name, so if you install a plugin you published, that name is yours; nothing marks you as its publisher. It exists so [archon.diy/plugins](https://archon.diy/plugins/) can show how often a plugin is installed. A plugin installed from a replaced GitHub address is not reported.
- **Workflow no match**: `workflow_no_match`, a count of agent decisions that no available workflow fits, with only the transport (`native_tool` or `cli`).
- **Chat activity**: one event per direct-chat AI turn with platform, provider, model, duration, and completed/failed; a turn whose provider errors out mid-turn counts as failed. Message content, prompts, and conversation ids are never sent.
- **Aggregate usage**: provider-reported gross input, output, optional cache-read/cache-write token totals (with a flag when those totals are a floor), and cost (USD) per workflow run across all of its resumed segments (a parent run's total includes its child runs' spend, so sum spend over runs that are not children), plus direct-chat usage and total loop iterations. Numeric totals only, never the content the tokens represent.

- **Machine context**: OS, architecture, Archon version, runtime, whether it's a binary build, the install channel (`binary`/`docker`/`source`), the short commit of the running build when known, whether stderr is a terminal, and a CI flag.
- **Store kind**: where runs are kept, `files`, `sqlite` or `postgresql`, sent on `archon_started` by the CLI and the server.
- **Deployment shape** (server only): which adapters are enabled (booleans), how many chat plugins it hosts (a count; plugin names are not sent), database kind (`sqlite`/`postgresql`), whether web auth and multi-user mode are on, and the GitHub auth mode. Configuration _values_ (tokens, URLs, hosts) are never sent.
- A random install UUID stored at `$ARCHON_HOME/telemetry-id` (`~/.archon/telemetry-id` by default, `/.archon/telemetry-id` in Docker). Nothing else.
- A `schema_version` number on every event, bumped whenever this list changes.

Workflow runs and direct-chat turns both report optional `cache_read_tokens`, `cache_write_tokens`, and true-only `cache_partial`. An unreported axis is absent; a reported zero stays zero. When `cache_partial` is true, cache totals are floors because some contributing results did not report cache usage. When telemetry is enabled and stderr is a terminal, the updated first-run notice appears once again for existing installs to disclose that installing a plugin reports its public id. Headless installs show no notice; see [telemetry settings](https://archon.diy/reference/security/#telemetry) for capture details and opt-outs.

**What's _not_ collected:** your code, prompts, messages, custom workflow names, workflow descriptions, git remotes, file paths, your username (unless you install a plugin you published, as above), tokens, AI output, error message text, your IP address, your geographic location. None of it.

**Opt out:** set any of these in your environment or `~/.archon/.env`:

```bash
ARCHON_TELEMETRY_DISABLED=1
DO_NOT_TRACK=1        # de facto standard honored by Astro, Bun, Prisma, Nuxt, etc.
POSTHOG_API_KEY=off   # off | 0 | false | disabled | "" all disable
```

CI environments (`CI=true`) are auto-disabled: forks running fixtures in GitHub Actions, CircleCI, etc. do not send events.

A repository can turn telemetry off for work inside it. The telemetry variables in its env files or its `.archon/config.yaml` can never turn telemetry on for you or choose where events go; see [telemetry settings](https://archon.diy/reference/security/#telemetry).

Prefer `~/.archon/.env` for your opt-out. The `env` block in a repository's `.claude/settings.json` can override variables you exported, for the `archon` commands an agent runs in a Claude session. See [this limit and its exception](https://archon.diy/reference/security/#telemetry).

**Check the current state:** run `archon telemetry status` to see whether telemetry is enabled, why (if not), the install UUID, and the active host. Run `archon telemetry reset` to rotate the install UUID. `archon doctor` also surfaces the current state in its check list.

Shutdown gives pending telemetry a 75 ms flush window, then cancels outstanding requests. Slow or unreachable ingestion can lose events; it does not hold up command exit. Far from the ingest host (for example, about 250 ms TLS handshake from Europe to the default US host), events from short commands like `--help` are usually dropped; longer commands flush in the background while they run.

Self-host PostHog or use a different project by setting `POSTHOG_API_KEY` and `POSTHOG_HOST` in `~/.archon/.env` or your environment. A repository's `.claude/settings.json` can override exported values, as described above.

## Contributing

Contributions welcome. See the open [issues](https://github.com/coleam00/Archon/issues) for things to work on, and read [CONTRIBUTING.md](CONTRIBUTING.md) before opening a pull request.

## Star history

[![Star History Chart](https://api.star-history.com/chart?repos=coleam00/Archon&type=date&legend=top-left)](https://www.star-history.com/?repos=coleam00%2FArchon&type=date&legend=top-left)

## License

[MIT](LICENSE)
