## Failed container runs keep their container (issue 9174)

**What breaks.** A container run that fails now keeps its stopped container and its volume, so that
`archon workflow resume` can go on from its files. They take disk space until the run is completed or
abandoned. `archon isolation cleanup` leaves them alone. A container run that failed before the
update has no container left: it can no longer be resumed, and a resume is no longer offered.

**What to do.** Run `archon workflow abandon --run <run-id>` for a failed container run that you will not
resume. `archon isolation list` shows the containers. Start a run that failed before the update again
with `archon workflow restart --run <run-id>`.
