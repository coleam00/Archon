---
title: The attention skill as files
description: Get the archon-attention skill that /mcp serves as a folder, and add it to a ChatGPT or Codex plugin, Grok, or Hermes Agent.
category: guides
area: server
audience: [user, operator]
status: current
sidebar:
  order: 8
---

An Archon install's `/mcp` server serves the `archon-attention` skill over MCP
([Work attention from an MCP client](/guides/mcp-connector/)). It teaches the order (list,
then work each open item: get, claim, answer or release on giving up, and only then wait with
the list's cursor), what each kind of attention item is, and the
input of every operation `operate_read` and `operate_write` run. A client that does not load skills over MCP gets only
the tool descriptions. ChatGPT, Codex and Grok take skills from plugin packages or skill
folders, and Hermes Agent from disk, so give them the same skill as files.

## What you get

A folder named `archon-attention/` holding `SKILL.md` and one
`references/operations/<name>.md` per operation `operate_read` or `operate_write` runs. The files are built from the same code that
serves them over `/mcp`, so they match what that Archon version serves. They only help an agent
that is also connected to `/mcp`, and the references follow the operation table: export them
again after you upgrade Archon.

## Get the files

With the CLI, from an install of the same version as the server:

```bash
archon skill export --out <dir>
```

It writes `<dir>/archon-attention/`, replacing that folder whole, so a reference for an
operation that no longer exists does not linger.

From the server, with an [operator token](/reference/api/#operator-tokens), as a `.tar.gz`
that holds the same folder:

```bash
curl -fH "Authorization: Bearer archon_op_…" \
  https://<your-host>/mcp/skills/archon-attention.tar.gz -o archon-attention.tar.gz
tar xzf archon-attention.tar.gz
```

## Add them to a client

### ChatGPT and Codex plugins

An OpenAI plugin names its skills directory in its manifest (`"skills": "./skills/"`). Put
`archon-attention/` in that directory, so the plugin holds `skills/archon-attention/SKILL.md`,
beside the plugin's MCP server entry for `https://<your-host>/mcp`. See OpenAI's
[plugin skills](https://developers.openai.com/plugins/build/skills).

ChatGPT accepts only OAuth or no authentication on a connector, and `/mcp` takes a bearer
token, so ChatGPT cannot connect to Archon yet. Codex connects with the token today
([Codex](/guides/mcp-connector/#codex)).

### Grok

Put `archon-attention/` in an enabled plugin's `skills/` directory, or, for Grok Build on
your own machine, in `~/.grok/skills/`. See xAI's
[skills, plugins and marketplaces](https://docs.grok.com/build/features/skills-plugins-marketplaces).

### Hermes Agent

Put `archon-attention/` in `~/.hermes/skills/`, or in a directory listed under
`skills.external_dirs` in `~/.hermes/config.yaml`. Hermes picks up a new skill without a
restart. See Hermes's [skills system](https://hermesagent.com/docs/user-guide/features/skills).
