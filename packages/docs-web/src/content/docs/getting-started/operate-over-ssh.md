---
title: Operate Archon on another machine
description: Read this when Archon runs on another machine and you can reach it over SSH.
category: getting-started
area: cli
audience: [user, operator]
status: current
sidebar:
  order: 8.5
---

To run an `archon` command on another machine, put `ssh <machine>` in front of it. It starts in the home folder there, not in a project, so name the project or use `--all`. This page assumes that the other machine runs macOS or Linux. Check first that it finds Archon:

```bash
ssh <machine> archon version
```

If it does not, [fix its `PATH`](#when-archon-is-not-found) first.

## Order an item

```bash
ssh <machine> archon item order --url <issue-url>
```

The issue's project needs a registered rule [that takes orders](/guides/items-and-stages/#rules-connect-the-stages).

## Keep a watch open

```bash
ssh -o ServerAliveInterval=15 <machine> archon workflow attention --watch --all
```

[Stream the queue](/getting-started/operate/#stream-the-queue) explains its lines. The SSH option ends the command within about a minute when the connection is dead. Without it, a dead connection looks like a quiet queue. When the command ends, start it again: it first prints what is open now.

## Read a question

```bash
ssh <machine> archon workflow attention --ref <ref>
```

The ref is the second part of a line of the watch. The answer commands printed here are for a shell on that machine. Over SSH, answer as below.

## Answer it

```bash
printf '%s' '{"ref":"<ref>","choose":["<option>"],"text":"Keep \"legacy\", it\u0027s $40 a month"}' | ssh <machine> archon workflow answer --json --data-file -
```

SSH joins the arguments and the other shell reads them again, so quotes, `$` and backticks in an argument change the text or run as a command there, while stdin arrives as you sent it.

- Your own shell still reads this line. Write an apostrophe in the text as `\u0027`. A program should write the JSON to the command's stdin itself.
- Leave out `choose` for a question without options.
- Send text to other commands [the same way](/reference/cli/#pass-long-or-quoted-text).
- The reply says [whether the run goes on by itself](/getting-started/operate/#what-happens-after-an-answer).

## When `archon` is not found

A command over SSH often gets a shorter `PATH` than a terminal. Ask the other machine where `archon` is:

```bash
ssh <machine> '$SHELL -lic "command -v archon"'
```

Bash can print two warnings about job control before the path. Then, on that machine, add the folder of `archon` to the file its shell reads for SSH commands:

```bash
export PATH="<folder>:$PATH"
```

- **zsh:** in `~/.zshenv`.
- **bash:** at the top of `~/.bashrc`. Many of these files stop early when no terminal is attached, so a line at the end is not read.

Calling `archon` by its full path is not enough: an install from source also needs `bun` on the `PATH`, and a run you start over SSH inherits this `PATH` and looks for its tools there.

## When to use the connector instead

SSH lets an agent do everything the account can do. For an agent that should not get a shell on that machine, use [the connector at `/mcp`](/guides/mcp-connector/) with a token: it offers Archon's operations and no shell.
