## Only its owner can read the SQLite database (issue 8489)

**What breaks.** On macOS and Linux, Archon now takes away the rights of other users on `archon.db` and the two files beside it, at its next start. A backup or monitoring job that runs as another user can no longer read them.

**What to do.** Run such a job as the user Archon runs as, or let it read a copy from `archon home backup`. PostgreSQL is not affected.

**Why.** A project's secrets are stored in this file. If other users had access to the machine while it was open, replace those secrets.
