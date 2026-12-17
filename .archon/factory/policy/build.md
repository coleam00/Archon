Hold the code of a change to this project's own documents: `.archon/engineering.md` and `.archon/architecture.md`.

Anything that runs Archon itself (the CLI, a server, a test that opens a database) uses a scratch home: set `ARCHON_HOME` to a new empty directory first, and remove it afterwards. Archon migrates a database when it opens one, so running this checkout against the real home changes the operator's live database.

- A new test file must be listed in its package's `testGroups` in `package.json`, or the package runner refuses it and CI's test inventory fails. After adding a test file, run it through the package's own test script and run `bun test scripts/test-inventory.test.ts`.

- A new or changed API route needs its row in the API reference page; `packages/docs-web` has tests that compare the generated API with the reference. Run the docs-web test script when you touch a route.

- A generated file is changed through its generator, never by hand: the API types, the node-execution reference, the capability matrix and the other pages a `generate:*` script in the root `package.json` writes. After touching a generator, its source, or such a file, run the matching `check:*` script and say that it passed. CI refuses a stale generated file.

- Before every push, commit, then run `git fetch origin dev && bun run check:ratchet --base origin/dev`. It takes under a second and fails when a function or file you touched grew past its ceiling. Bring it back by making the code simpler; do not split a function only to pass. It is part of `check:changed`, which you do not run here, so nothing else tells you before CI does.

- The `## Proof` section names, for a line a type enforces, the type and where it is declared: `bun run type-check` on CI refuses the break. For a docs or help line, it names the page or the help text that now says it. For a line only a live hosted client can show (ChatGPT, claude.ai, a Slack, Discord or Telegram workspace, a GitHub webhook delivery), it says `not provable here`, and what a maintainer would do to see it.

- Run focused tests while you build: the test files for what you changed, through `bun run test <path>` from the package. Do not run a whole package's suite, several packages' suites, or `bun run check:changed` on the machine the factory runs on, even where the project's documents suggest it: other runs share it, and CI on the pull request is the full check. Say in your report which tests you ran and that CI is the full check. Ruled 2026-11-25, after builders running whole suites of four packages at once took the machine past its memory.
