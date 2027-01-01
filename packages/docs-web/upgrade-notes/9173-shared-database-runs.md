## Machines that share a database leave each other's runs alone (issue 9173)

This concerns installs where several machines use one PostgreSQL database.

**What breaks.** A run goes on only in the Archon home that started it. A wake pass on another
machine used to take such a run too, and could fail it with "its stored workflow source is gone".
Now it skips the run, and `archon workflow resume` there refuses with the code `other_home` and names
the machine.

A run that an older version started does not record its home. When its workflow files are missing, it
is no longer failed: it stays paused, and `archon workflow attention` lists it with the reason
`source_home_unknown`. This also holds when only one machine uses the PostgreSQL database.

**What to do.** Update every machine on the database. One with an older version can still fail
another machine's run. For a run listed with `source_home_unknown`, run
`archon workflow resume --run <run-id>` on the machine that started it, or
`archon workflow abandon --run <run-id>` if its files are gone.

A container that has no volume for `ARCHON_HOME` gets a new home each time it is created. It cannot
continue the runs of the one before it, whose files went with it: abandon them, and give the home a
volume.
