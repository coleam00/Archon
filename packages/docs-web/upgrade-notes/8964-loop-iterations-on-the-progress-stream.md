## Programs that follow loops on the progress stream (issue 8964)

**What breaks.** On `GET /api/stream/__dashboard__`, the start and the end of a loop's
iteration were sent as `dag_node`, as if the loop node itself had started or ended. They are
now `workflow_step`, with the number in `iteration`. `dag_node` tells only what the node did, so
a loop node sends `completed` once, after its last iteration.

**What to do.** If a program counts `dag_node` messages as iterations, read `workflow_step`
and its `iteration` instead. A program that only waits for a node's end needs no change.
