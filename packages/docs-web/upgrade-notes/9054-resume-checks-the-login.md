## A resume checks the login before it starts (issue 9054)

**What breaks.** The server and `archon workflow wake` refuse to resume a run when its AI login is
missing or its AI configuration cannot be used. They used to accept the resume, and the run then
failed. `archon workflow resume` already refused. The run now stays as it was, and every refusal has
the new code `ai_not_ready`. A paused run that a wake pass refused is in `archon workflow attention`
as `unreadable`, with the reason `ai_not_ready`.

On the CLI, three failures of `archon workflow resume` that ended with exit code 1 and "acceptance
was not confirmed" are now refusals with a code and exit code 2: a missing login (`ai_not_ready`),
and a deleted conversation or a workflow source that cannot be read (`not_continuable_here`).

`archon workflow resume` also no longer looks up a project by directory. A run that records no
project resumes without project variables, project credentials and worktrees for its sub-runs, as
it already did on the server.

**What to do.** Log in again or fix the configuration. A due wait then continues at a later wake;
resume a failed run yourself. A script that reads the exit code of `archon workflow resume` must
take 2 as a refusal for these cases.
