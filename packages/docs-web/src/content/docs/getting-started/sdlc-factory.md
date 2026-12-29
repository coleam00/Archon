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

Archon bundles the `sdlc-reference` pack: five stages, from a labelled issue to a merged pull request, that work end to end and are written to be read. Start with [its README](https://github.com/coleam00/Archon/tree/dev/.archon/workflows/sdlc-reference).

## The old sdlc pack

Archon bundled a queue-based `sdlc` pack up to 0.21. An install that still runs it can keep it by installing its frozen copy:

```bash
archon plugin add Wirasm/archon-sdlc-pack
```

Its [README](https://github.com/Wirasm/archon-sdlc-pack) says how to move an install from the bundled pack to the copy.
