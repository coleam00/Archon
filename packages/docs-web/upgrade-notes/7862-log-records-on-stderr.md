## Commands no longer write log records to stderr (issue 7862)

**What breaks.** A command that answers and ends, whether it fails or warns, prints plain lines
on stderr and no JSON log records. A script that read those records finds none. What keeps
running still writes them: `serve`, a command with `--watch`, and the jobs and processes that
Archon starts in the background, in their log files. `workflow signal` and `workflow wake` write
them only from the moment they execute a run themselves.

**What to do.** In a script that reads the records, set `LOG_LEVEL=warn`. Do the same in a cron
job of your own that runs `archon trigger fire --config` or `archon workflow wake`, when you want
them in its log.

If you set `LOG_LEVEL` for the server in `~/.archon/.env`, every command now writes its records
too, at that level: commands used to lower `info` and `debug` to `warn`. Take it out of that file.
The server logs at `info` without it. For another level, start it with
`LOG_LEVEL=<level> archon serve`: the server keeps that to itself.
