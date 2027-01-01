## Commands no longer write log records to stderr (issue 7862)

**What breaks.** A command that answers and ends, whether it fails or warns, prints plain lines
on stderr and no JSON log records. A script that read those records finds none. What keeps
running still writes them: `serve`, `workflow attention --watch`, `workflow wake`, the process
that executes a run, and the jobs Archon schedules.

**What to do.** In a script that reads the records, set `LOG_LEVEL=warn`. Do the same in a cron
job of your own that runs `archon trigger fire --config`, when you want them in its log.

If you set `LOG_LEVEL` for the server in `~/.archon/.env`, every command now writes its records
too, at that level: commands used to lower `info` and `debug` to `warn`. To keep it to the
server, take it out of that file and set it where you start the server.
