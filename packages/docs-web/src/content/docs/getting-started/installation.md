---
title: Installation
description: Read this when you install Archon or one of its providers, on macOS, Linux, Windows, Docker or from source.
category: getting-started
audience: [user, operator]
sidebar:
  order: 3
---

Archon is one executable, `archon`. The agents it runs are separate: a **provider** connects Archon to an agent, and you install that agent's own CLI yourself. Release binaries come without providers.

## macOS and Linux

```bash
curl -fsSL https://archon.diy/install | bash -s -- --providers claude,codex
```

- `--providers` takes any of `claude`, `codex` and `pi`, separated by commas. The variable `ARCHON_PROVIDERS` does the same. Without a choice the installer asks. Without a terminal to ask on, it installs none and prints the command.
- It installs to `/usr/local/bin` when it can write there. Otherwise it uses `~/.local/bin` or `~/bin`, if that folder is on your `PATH`, and then `sudo`. With no terminal for the password it stops and prints what to run.
- To choose the folder, put the variable before `bash`, not before `curl`: `curl -fsSL https://archon.diy/install | INSTALL_DIR="$HOME/.local/bin" bash`.
- x64 binaries need a CPU with AVX2. Without it, [install from source](#from-source).

With Homebrew, add the providers afterwards:

```bash
brew install coleam00/archon/archon
archon provider add claude codex
```

## Windows

```powershell
& ([scriptblock]::Create((irm https://archon.diy/install.ps1))) -Providers claude
```

This installs a native `archon.exe` in `%USERPROFILE%\.archon\bin`. Bash nodes need Git Bash; set `ARCHON_BASH_PATH` if it is not in a usual place. While a run is active, Archon keeps the machine from sleeping.

In WSL2, use the Linux installer inside WSL. Keep projects in the WSL file system, not under `/mnt/c`, which is much slower.

## Docker

The image runs the server and contains Claude Code, Codex, Pi and the GitHub plugin. Set it up with [Docker](/deployment/docker/). There is no `archon` on the container's `PATH`. Run commands as:

```bash
docker compose exec -u appuser app bun run cli doctor
```

Wherever these pages say `archon <command>`, use `bun run cli <command>` in the container.

## From source

You need [Bun](https://bun.sh), at the version in `engines.bun` of the root `package.json`, and Git.

```bash
git clone https://github.com/coleam00/Archon
cd Archon && bun install
(cd packages/cli && bun link)     # puts archon on your PATH
```

A source install runs its providers and the GitHub plugin from the checkout. Skip `provider add`.

## Providers

```bash
archon provider add claude codex pi
```

- **A provider must match the version of Archon.** `archon update` takes care of it. After you update a binary by hand, run `provider add` again for each one. Until then a run that needs the provider is refused and prints that command.
- **It does not install the agent.** See [Claude and Codex](/getting-started/agents/) or [Pi](/getting-started/pi/).
- With more than one provider there is no default until you set one: `archon ai default claude`.

## Check it

```bash
archon version
archon doctor
```

`doctor` exits 1 when a check fails and names the fix. `archon setup` is an interactive wizard for a person at a terminal. An agent uses the separate commands on these pages instead. `archon setup --force` replaces the whole `.env` file; what it did not ask about survives only in the backup it makes.

## Start Archon from another program

A GUI or service often lacks your shell's `PATH`. Each time an installed binary runs, it records its path in `~/.archon/install.json`:

```json
{ "binary": "/usr/local/bin/archon", "version": "0.21.0" }
```

Use a path your user configured first. Treat this file as a hint: check that `binary` is absolute and executable, then start it directly. A source checkout never writes the file.

To move to a newer version, see [updating](/getting-started/updating/).
