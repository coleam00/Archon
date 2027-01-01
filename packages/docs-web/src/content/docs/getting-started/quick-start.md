---
title: Quick start
description: Read this when Archon is new here and you want to install it and finish a first run.
category: getting-started
audience: [user]
sidebar:
  order: 2
---

This page takes you from nothing to a finished run in a git repository. The first run only reads: it changes no file and needs no GitHub access.

## 1. Install an agent and Archon

Install at least one agent and sign in:

- **Claude Code:** `curl -fsSL https://claude.ai/install.sh | bash`, then `claude /login`.
- **Codex:** `curl -fsSL https://chatgpt.com/codex/install.sh | sh`, or on Windows `powershell -ExecutionPolicy ByPass -c "irm https://chatgpt.com/codex/install.ps1 | iex"`. Then `codex login`.

Then install Archon and the provider that connects it to that agent:

```bash
curl -fsSL https://archon.diy/install | bash -s -- --providers claude   # or codex, or claude,codex
archon doctor
```

`archon doctor` checks the setup and names what is missing. With two or more providers, choose the default: `archon ai default claude`. For Windows, Homebrew, Docker or source, see [installation](/getting-started/installation/).

## 2. Register the project and write a workflow

```bash
cd your-repo
archon project add --path . --name my-app
mkdir -p .archon/workflows
```

Save this as `.archon/workflows/explain.yaml`. It needs no commit:

```yaml
name: explain
description: Answer a question about this code without changing it.
mutates_checkout: false
nodes:
  - id: answer
    prompt: |
      Answer this question about the repository: $ARGUMENTS
      Read the code before you answer, name the files that prove it, and change nothing.
```

```bash
archon validate workflows explain
```

## 3. Run it

```bash
archon workflow run --workflow explain --project my-app --message "How are errors handled here?"
```

The agent runs commands as your user and does not ask first; read [security](/reference/security/) before you give it more. The command follows the run and ends with it. Ctrl-C stops only the following, and prints how to end the run. An agent with a short shell timeout adds `--no-follow --json`, reads `runId`, and calls `archon workflow wait <run-id>`.

## 4. Read the result

```bash
archon workflow runs              # recent runs of this project
archon workflow get <run-id>      # status, nodes, cost and result
archon workflow attention         # what needs your decision
```

`archon serve` shows the same in a browser.

## The input is the contract

A run is measured against the message or issue you give it. Archon governs how the work happens. It cannot supply what you wanted, and a vague brief gives a confident answer to a question you did not ask. Before a run that changes code, write down:

- **Problem:** what is wrong today.
- **Why it is worth solving,** and **why now.**
- **Desired outcome:** what is different afterwards.
- **Invariants:** what must stay true.
- **Acceptance:** how you will know it is done.

How to solve it is optional and comes last. If you hold a constraint, such as "no new dependency", say it: the run cannot honor a preference you did not state.

## Next

- [Write your own workflow](/getting-started/first-workflow/).
- [Watch runs and answer them](/getting-started/operate/).
- Teach your own coding agent to use Archon: `archon skill add` puts its skill into this repository. `archon docs` gives it these pages offline, for the version you have.
- To take GitHub issues to merged pull requests, install the [Archon software factory](https://github.com/dynamous-community/archon-software-factory), or read the bundled `sdlc-reference` pack, which shows how such a pack is built. Both need the GitHub plugin: `archon plugin add coleam00/Archon/plugins/forge-github`.
