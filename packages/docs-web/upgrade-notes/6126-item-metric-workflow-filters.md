## Workflow filters in item metrics name the pack's own workflows (issue 6126)

**What breaks.** In a pack's `.shared/item-metrics.json`, a `workflow` filter now
matches only runs of that pack, by the workflow's `name:`. These no longer match, so
figures you already read can change:

- a filter with a full `owner/plugin:<entrypoint>` name;
- a filter that names another pack's workflow, or one outside any pack;
- runs recorded before Archon stored the pack's workflow name.

Groups by `first_run.workflow` and `last_run.workflow` follow the same rule: such
runs are in the group `(none)`, `null` in JSON.

**What to do.** Write the workflow's `name:` in the filter. Declare a metric about
another pack's workflow in that pack.

See [Figures about items](/guides/metrics/#figures-about-items).
