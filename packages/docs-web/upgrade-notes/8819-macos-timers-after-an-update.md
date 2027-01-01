## Timers on macOS can miss one run after an update (issue 8819)

**What happens.** On macOS with a release binary, launchd may refuse the first start of a timer
after the update replaced the executable. The start after that works. A daily home backup
schedule then misses a day. The merged cleanup timer and trigger timers can miss one run too.
The wake job starts again by itself within seconds.

**What changes.** `archon home backup-schedule status` and
`archon isolation cleanup schedule status` now say when launchd refused the last start, and
print the command that starts the job again. With `--json`, and in
`archon trigger schedule status`, it is the field `startFailure`.

**What to do.** To not miss a backup, run this twice, a few seconds apart, after the update:

```bash
launchctl kickstart gui/$(id -u)/<label>
```

The label is the file name of the `path` that `archon home backup-schedule status --json`
prints, without `.plist`. Starting a trigger timer runs its workflow.
