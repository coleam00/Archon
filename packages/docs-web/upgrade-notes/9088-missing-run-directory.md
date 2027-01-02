## A wake pass reports a run whose directory is missing as `checkout_missing` (issue 9088)

**What breaks.** When a wake pass cannot continue a run because its directory does not exist on that
machine, `archon workflow wake --json` reports the run with the kind `checkout_missing` and a
`message`. It was `unavailable` with a `reason`. The pass now has `ok: true` and exits 0; it used to
exit 1. Later passes still try the run again.

A paused run like that is now in `archon workflow attention` as `unreadable`, with the reason
`checkout_missing`, and `archon workflow wait` returns instead of waiting on.

A failed run with a scheduled resume is different: its missing directory is not in attention. Only
the passes that try the run report it, as `checkout_missing`.

**What to do.** A script that looked for the old outcome or the exit code reads
`archon workflow attention --json` for paused runs. For failed runs with a scheduled resume, it looks
for `checkout_missing` in the output of `archon workflow wake --json`. A pass between two tries does
not name the run, which does not mean that the directory is back. To clear an entry, put the directory back and let a
later wake continue the run, or abandon the run and restart it.
