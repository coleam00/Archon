## Chat has no `/remove-project` command (issue 8932)

**What breaks.** `/remove-project` in a chat removes nothing. It answers as an unknown
command and names what to use instead.

**What to do.** Ask the assistant to remove the project, or run
`archon project remove --project <id|name|key>`. Who may remove a project has not
changed: the operator and admins.
