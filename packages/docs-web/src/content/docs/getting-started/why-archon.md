---
title: What Archon is
description: Read this when you need the model behind everything else, from workflow, node and run to item, start and attention.
category: getting-started
audience: [user]
sidebar:
  order: 1
---

Archon runs work you describe in YAML files, with AI agents, scripts and your decisions where the work needs them. You run it on your own machine or server, with the agents and subscriptions you have. Any process you can write down will do, not only coding.

## The problem it solves

A coding agent may skip the plan or the tests. Archon puts the process in a file you own. The file fixes the steps, the checks and the stops; the agent supplies judgment inside each step. YAML coordinates, code computes, agents judge.

## The words

- A **workflow** is a YAML file, usually in a repository's `.archon/workflows/`. It lists **nodes** and which node waits for which. Others run side by side.
- A **node** does one thing: ask an agent (`prompt:`, `command:`), run code (`bash:`, `script:`), repeat (`loop:`), wait for you, a time or an event (`wait:`), or start another workflow (`workflow:`).
- A **run** is one execution of a workflow. It has an id, a log, files, a cost and a result. Its **outcome** is the workflow's verdict on the work.
- A **project** is a repository or folder you registered. A run in a repository works in a git worktree of its own, so your checkout stays as it is.
- An **item** is what several runs are about, such as one issue. Each workflow that works on it is a **stage**.
- A **start** is one piece of work that is owed. It is admitted, waits, or is refused with a reason.
- A **rule** says "when X happens, start Y on Z": on a timer, on a label, or when another run ends. Commands and files call it a *trigger* or a *binding*. A **hold** keeps starts back.
- **Attention** is the list of everything that needs you: a question from a run, a stopped item, a refused start.
- A **pack** is a set of workflows that belong together, installed from GitHub or from a folder on this machine.
- An **operator** is whoever runs Archon: you, or an agent acting for you.
- A **forge** is where the code lives, such as GitHub. Archon reaches it through a plugin.

## How a day looks

Rules start runs, or you do. You read `archon workflow attention`, answer, and the runs go on. Something must be awake to continue them: `archon serve`, or the wake job (`archon workflow wake schedule install`).

## What it is not

- **Not a coding agent.** It runs Claude Code, Codex and Pi, with your logins and guidance.
- **Not a knowledge base.** The older Archon, up to v6, was one.
- **Not a sandbox.** Agents run as your user, without permission prompts, and a worktree only separates files. Read [security](/reference/security/) before others can reach the install.

Next: [a first run](/getting-started/quick-start/).
