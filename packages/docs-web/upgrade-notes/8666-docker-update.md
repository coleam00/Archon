## `archon update` on Docker is two calls (issue 8666)

**What changes.** On Docker, `archon update` no longer refuses. Run it before and after you
replace the image: the first call holds new starts, waits for live runs and makes a backup, the
second checks the new image and lifts the hold. See [Docker](/getting-started/updating/#docker).

**What breaks.** The output of `archon update --json` on Docker. It is now the report that the
other installs give, with `stage`, `backup` and `next`. `instead` is gone.

**What to do.**

- Update into this release [by hand](/getting-started/updating/#by-hand), once more. The two calls
  work from this release on.
- If your compose file is older, check that it has a volume on `/home/appuser`, as
  [the current one](https://github.com/coleam00/Archon/blob/main/deploy/docker-compose.yml) does.
  The backup goes there. Without it the first call refuses; `--backup-dir` can name another
  mounted folder.
- If you build the image with a Dockerfile of your own that is not based on ours, the two calls
  refuse, because that image does not name its build. Keep updating it by hand.
