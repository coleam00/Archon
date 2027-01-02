## Background processes of an agent on Windows (issue 7039)

**What breaks.** On Windows, a server or watcher that an agent starts in the
background now ends when the agent's turn ends. Before, it could keep running,
so a later node could use it. A run that the agent starts with
`archon workflow run` still goes on.

**What to do.** Start the process in the node that uses it, or start it yourself
outside Archon before the run.
