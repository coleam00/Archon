## `archon trigger add` fails on a file that does not read (issue 9121)

**What breaks.** `archon trigger add` placed a trigger file whatever it held and exited 0. It now refuses a file that does not read, places nothing and exits 1. A script that adds such a file, for example at each container start, now fails.

**What to do.** Run `archon trigger check`. Correct each file it lists under `unread`, and each one under `bindings` whose problem is an invalid trigger configuration, in the copy you add from, or remove the rule.
