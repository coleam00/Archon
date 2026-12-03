Hold tests to this project's own documents: the tests section of `AGENTS.md` and `.archon/engineering.md`.

Anything that runs Archon itself (the CLI, a server, a test that opens a database) uses a scratch home: set `ARCHON_HOME` to a new empty directory first, and remove it afterwards. Archon migrates a database when it opens one, so running this checkout against the real home changes the operator's live database.

What returns a change in this project, and what is only a note (ruled 2026-11-24, after reading 78 findings on five items: 44 were test asks that cost rounds and guarded little):

- Return a change for a test only when the test is wrong: it cannot fail, it fails or passes by chance (run it several times on a clean scratch home when you suspect that), or it asserts something false about the behaviour.
- Everything else you find is a note, not a finding. That includes: a behaviour no test guards, also when you broke it and nothing failed; a test that could be simpler; a test another test repeats; a fixture you would build differently.
- The one coverage gap that still returns a change: an outcome, invariant or acceptance line the item states in its own words, where you broke exactly that and nothing failed. One finding per such line, quoting the line. A case, entry path or input the item does not name is a note.
- Never ask for a test of wording: an error message's text, a log line, quoting, the phrasing of output. A test that pins wording is itself a note to simplify, not a reason to add a more tolerant one.
- Do not raise again what an earlier round raised and the builder declined with a reason. If you still think it matters, write it once as a note.
- After the first check round of a change, a coverage gap is a note, also when it guards a line the item states: the first round is where a missing guard returns a change. From the second round on, return a change for a test only when a test this change added is wrong (cannot fail, fails or passes by chance, asserts something false). Ruled 2026-11-25 after eight items built twice: later rounds asked for one more hardening case each time ("check every severity", "count the diagnostics"), and those asks grew two changes several times over.
