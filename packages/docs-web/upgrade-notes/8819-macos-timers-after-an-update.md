## Install each macOS timer again, once (issues 8819 and 9048)

**What happens.** On macOS with a release binary, launchd may refuse the first start of a timer
after an update replaced the executable. A daily home backup schedule then misses a day. The
merged cleanup timer and trigger timers can miss one run too.

**What changes.** A timer that this release installs takes its next run after an update. A timer
from an earlier release keeps the problem until you install it again.
`archon home backup-schedule status` and `archon isolation cleanup schedule status` now say when
launchd refused the last start, and print the command that starts the job again. With `--json`,
and in `archon trigger schedule status`, it is the field `lastStart` with the state `refused`.

**What to do.** On macOS, once after this update, remove each timer you have and install it again
with the same settings. Later updates need no step.

- Run the commands in a shell with the `PATH` and `ARCHON_HOME` that the timer must use.
- Do not do it while the timer's job runs: `remove` stops the job.
- Installing the backup or cleanup timer runs it at once. A trigger timer with
  `"runAtLoad": true` also starts its workflow at once.

The home backup schedule. `status` shows the folder, the number to keep and the interval. Add
`--inside-home` if `status --json` shows `"insideHome":true`:

```bash
archon home backup-schedule status --json
archon home backup-schedule remove
archon home backup-schedule install --to <folder> --keep <number> --interval <seconds>
```

The merged cleanup timer:

```bash
archon isolation cleanup schedule status
archon isolation cleanup schedule remove
archon isolation cleanup schedule install --interval <seconds>
```

Each trigger timer. Its settings are in its file:

```bash
archon trigger schedule status --config <file>
archon trigger schedule remove --config <file>
archon trigger schedule install --config <file>
```

The wake job needs no step: it starts again by itself within seconds.

**What breaks.** On macOS, `install` with unchanged settings is refused for one of these timers from
an earlier release. Run `remove` first. A script that repeats `install` needs this once.
