A pull request runs the Linux jobs its change can affect. The rest is the full run (`before-merge.yml`): the whole suite on Windows, the macOS job, the Docker image, the built binaries and the scheduled-only tests. The factory starts it on a change that needs it, and the change lands after it passed.

A change needs a full run when it can behave differently on Windows or macOS, in Docker or in the built binary, or when it touches what only the scheduled tests prove: processes, paths, files and locks, the install, triggers, timers, settings, CLI text. Documentation, and code that only the Linux tests reach, need none.

The full run tests the change at its own head, not merged with `dev`. A break that only the combination causes shows after landing, in the push run on `dev` or, for the full Windows suite and the scheduled-only tests, in the daily run there, and is fixed forward.
