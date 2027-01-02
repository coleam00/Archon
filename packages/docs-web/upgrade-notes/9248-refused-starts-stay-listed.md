## A refused start stays in attention while other work runs on its item (issue 9248)

**What breaks.**

- You can see more entries. A later run on the item took a refused start off `workflow
  attention`, and so did the item's merge. Now only a later run of the same workflow, or
  the next start of the same rule on the item, replaces it. A refused restart closes with the
  failure it was to repair, as the failure does when a later step completes. An end that a workflow's outcome
  recorded does not hide it either; `archon item end` does.
- In JSON, a `refused_start` item has `start.withdrawable: true` when `archon start withdraw`
  takes the start. It is in place of `start.laterRun`, which named a later run on the item.

Starts refused before the update keep the old rule, so none of them comes back.

**What to do.** Retry each refused start that is still wanted, with
`archon start retry --start <start-id>`, and withdraw the others, with
`archon start withdraw --start <start-id>`. See
[what replaces a refused start](/guides/starts/#what-replaces-a-refused-start).
