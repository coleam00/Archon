## An agent whose output does not fit its format runs once more (issue 9126)

**What breaks.** An agent node, or a round of a `loop`, whose output does not fit its
`output_format` used to fail the run at once. Now it starts again once, also with a `retry:` that
has no `on_error`. What such a node does outside the run, such as posting a comment, can then
happen twice. Files it changed stay in the folder, and the next try is told so.

**What to do.** For a node whose work outside the run must not be repeated, set
`retry: { max_attempts: 2, on_error: transient }`. Other failures are then retried as before, and
an output that does not fit fails the node at once. You can remove
`retry: { max_attempts: 1, on_error: schema_unmet }` where it was only there for this. See
[when a node fails](/guides/failure-and-resume/#retry-a-node).
