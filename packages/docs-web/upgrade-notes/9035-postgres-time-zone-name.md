## A PostgreSQL time zone that is not a name (issue 9035)

**What breaks.** Archon no longer starts on PostgreSQL when the time zone of its session is a bare offset such as `+02:00`, a POSIX string such as `<+02>-02`, or `localtime`. Archon now reads the times of messages, conversations and projects in that zone, and it needs the zone's name to do that. An install with a named zone, such as `Etc/UTC` or `Europe/Helsinki`, needs nothing.

**What to do.** Connect as the role in `DATABASE_URL` and run `SHOW timezone;`. If it shows no name, run `ALTER ROLE <role> SET timezone = '<name>';` with the zone whose clock the setting follows today, so that the stored times keep their meaning. Mind the sign: PostgreSQL's `+02:00` is two hours west of Greenwich, which is `Etc/GMT+2`. `<+02>-02` is two hours east, which is `Etc/GMT-2`.
