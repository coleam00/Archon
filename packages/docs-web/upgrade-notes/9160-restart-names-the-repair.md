## Restart by item says what already does the failed work again (issue 9160)

**What breaks.** `archon workflow restart --project <project> --item <key>`, and `runRestart` over
HTTP, MCP and chat, refused with the code `no_run` while another run or a waiting start did an
item's failed work again. The code is now `under_repair`. It has no `runs`. Its `repairs` name each
run or start that does the work, with the failed run it is for. The exit code is still 2 and the
HTTP status still 409.

**What to do.** In a script that matches `no_run` from a restart, handle `under_repair` too: follow
the run or start that `repairs` names, and do not restart the failed run by its id.
