## Claude's local settings load by default (issue 2842)

**What changes.** Claude now also loads `.claude/settings.local.json` and
`CLAUDE.local.md`, in chat and in runs. Before, Archon left them out without saying
so. Hooks, environment variables and permission rules in that settings file take
effect, also for a run in a worktree of your own checkout: Claude Code reads the
file of the checkout the worktree was cut from.

**What to do.** Nothing, if you want your own settings to apply. To keep the old
behaviour, set this in `~/.archon/config.yaml`:

```yaml
assistants:
  claude:
    settingSources: [project, user]
```

A `settingSources` you already wrote keeps its meaning. One in a repository's
`.archon/config.yaml` or on a node still wins over this one.

See [Settings](/getting-started/agents/#settings).
