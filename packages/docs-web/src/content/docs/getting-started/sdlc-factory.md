---
title: Software factory
description: Which software factory to install, the reference pack Archon bundles to learn from, and where the old sdlc pack lives.
category: getting-started
audience: [user]
sidebar:
  order: 4
---

A software factory is a workflow pack that takes an issue to a merged pull request in stages, with an operator deciding where the stages cannot.

## Install the factory

The recommended factory is [archon-software-factory](https://github.com/dynamous-community/archon-software-factory). It is developed daily by Rasmus Widing. Install it as a plugin:

```bash
archon plugin add dynamous-community/archon-software-factory
```

Its README covers setup and operation.

## Learn from the reference pack

Archon bundles the `sdlc-reference` pack: five stages (triage, plan, build, review, land) that turn a labelled issue into a merged pull request. It works end to end, but it exists to show how a pack is built. Copy it and adapt it when you want your own factory. See [SDLC reference pack](/reference/sdlc-workflows/).

## The old queue-based pack

The queue-based `sdlc` pack that shipped with Archon up to 0.18.0 now lives at [Wirasm/archon-sdlc-pack](https://github.com/Wirasm/archon-sdlc-pack). If your setup or instructions still name the `sdlc` pack, install it from there:

```bash
archon plugin add Wirasm/archon-sdlc-pack@v0.18.0
```

## Write an issue a factory can build

Whichever pack you run, the issue body is the contract every stage is measured against. State the problem, why it is worth solving, why now, the desired outcome, the invariants, and acceptance; see [The input is the contract](/getting-started/quick-start/#the-input-is-the-contract).
