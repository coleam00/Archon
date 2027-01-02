## Install the merged cleanup timer again, once (issue 6088)

**What changes.** `archon workflow wake schedule status`, `archon isolation cleanup schedule status`
and `archon home backup-schedule status` now say how the last run ended: succeeded, failed with the
reason, running, or unknown. With `--json` it is the field `lastRun`. `archon workflow attention`
lists a wake job that keeps failing as `wake_job_failing`.

**What to do.** If you installed the merged cleanup timer, remove it and install it again, on every
system. Until then it goes on cleaning, but its status cannot say that a run succeeded, or why one
failed. `status` shows the interval:

```bash
archon isolation cleanup schedule status
archon isolation cleanup schedule remove
archon isolation cleanup schedule install --interval <seconds>
```

The wake job and the home backup schedule need no step.

**What breaks.** `archon isolation cleanup schedule install` with unchanged settings is refused for a
timer from an earlier release. Run `remove` first. A script that repeats `install` needs this once.
