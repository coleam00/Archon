---
title: Software factory
description: Which software factory to install, the reference pack Archon bundles to learn from, and where the old sdlc pack went.
category: getting-started
audience: [user]
sidebar:
  order: 4
---

A software factory is a workflow pack that takes an issue to a merged pull request in stages, and asks an operator where a stage cannot decide.

## Install the factory

Use the [Archon software factory](https://github.com/dynamous-community/archon-software-factory). Its README covers setup and operation:

```bash
archon plugin add dynamous-community/archon-software-factory
```

## Learn to build your own

Archon bundles the `sdlc-reference` pack: five stages that work end to end and are written to be read. See [SDLC reference pack](/reference/sdlc-workflows/).

## The old sdlc pack

Archon bundled a queue-based `sdlc` pack up to 0.21. An install that still runs it can keep it by installing its frozen copy:

```bash
archon plugin add Wirasm/archon-sdlc-pack
```

Its [README](https://github.com/Wirasm/archon-sdlc-pack) says how to move an install from the bundled pack to the copy.

## Write an issue a factory can build

Whichever pack you run, the issue is the contract every stage is measured against. State the problem, why it is worth solving, why now, the desired outcome, the invariants, and acceptance; see [The input is the contract](/getting-started/quick-start/#the-input-is-the-contract).
