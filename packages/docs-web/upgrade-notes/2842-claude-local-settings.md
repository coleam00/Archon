## Claude's local settings load by default (issue 2842)

**What changes.** Claude now also loads `.claude/settings.local.json` and
`CLAUDE.local.md`, in chat and in runs. Before, Archon left them out without saying
so. Two things change:

- **Settings.** Hooks, environment variables and permission rules in that settings
  file take effect. In a run, so does its `model`, for a step whose model neither the
  workflow nor Archon's config names. All this also holds for a run in a worktree of
  your own checkout: Claude Code reads the file of the checkout the worktree was cut
  from.
- **MCP servers and plugins, in chat only.** Chat now starts the MCP servers and loads
  the plugins you added at Claude's `local` scope, which is where `claude mcp add` puts
  a server by default. A workflow node still gets only the ones it names.

**What to do.** Nothing, if you want your own settings to apply. To keep the old
behaviour, set this in `~/.archon/config.yaml`:

```yaml
assistants:
  claude:
    settingSources: [project, user]
```

A `settingSources` you already wrote keeps its meaning. One in a repository's
`.archon/config.yaml` or on a node still wins over this one.

**Third-party provider plugins.** A provider plugin built for an older Archon refuses
the login check of a step that names `local` in its own `settingSources`. The run
still starts, with a warning that the login could not be checked. Update the plugin,
or leave `local` out of that step. Steps that do not name `local` are not affected.

See [Settings](/getting-started/agents/#settings).
