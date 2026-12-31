## Scripts that search the run list over HTTP (issue 8924)

**What breaks.** `search` on `GET /api/dashboard/runs` looked in the workflow name and the
message. It now also finds a run by its project name, its item's key or title, and the start of
its run id, so the same search can return more runs.

**What to do.** If a script needs only matches in the name or the message, check
`workflow_name` and `user_message` of each run it gets.
